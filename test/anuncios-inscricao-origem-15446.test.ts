/**
 * test/anuncios-inscricao-origem-15446.test.ts (#15446) — o painel de
 * anúncios contava TODA inscrição do form da aula como resultado (orgânica
 * baixava o custo por inscrição) e não descontava a equipe, que não é tag no
 * Kit e sim a lista de ids do `relatorio_quiz.py`. Fixture mista: anúncio
 * (meta/facebook/instagram pago), orgânico (sem UTM, diar.ia.br, bio do
 * Instagram) e equipe (por id e por tag). Só fakes, nunca rede.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { parseAnunciosConfig, type AnunciosConfig } from "../scripts/lib/anuncios-produtos-config.ts";
import { mesclarColeta, parseSnapshot, type AnunciosSnapshot } from "../scripts/lib/anuncios-snapshot.ts";
import {
  agregarInscricoes,
  coletarKit,
  origemDaInscricao,
  type KitInscritoBruto,
} from "../scripts/lib/anuncios-coleta.ts";
import { resumirProduto } from "../scripts/lib/anuncios-painel-core.ts";

const PERIODO = { de: "2026-12-06", ate: "2026-12-12" };

function configAula(kit: Record<string, unknown>): AnunciosConfig {
  const r = parseAnunciosConfig({
    produtos: [
      {
        id: "aula-delegue",
        nome: "Aula Delegue ao Claude",
        resultado: "inscricao_kit",
        kit,
        campanhas: { prefixo_nome: "Delegue ao Claude" },
        meta_cpr: 3.08,
        teto_cpr: 5,
      },
    ],
  });
  assert.deepEqual(r.avisos, []);
  assert.ok(r.config);
  return r.config;
}

const DIA = "2026-12-11T15:00:00Z";

/** Payload misto do form 777: 3 de anúncio, 4 orgânicas, 2 da equipe. */
const INSCRITOS: KitInscritoBruto[] = [
  { id: 1, email_address: "a@x.com", added_at: DIA, referrer_utm_parameters: { source: "meta", medium: "paid", campaign: "aula" } },
  { id: 2, email_address: "b@x.com", added_at: DIA, referrer_utm_parameters: { source: "Instagram", medium: "nextags" } },
  // Só o referrer cru (Kit sem UTM derivada): a query string vale de reserva.
  { id: 3, email_address: "c@x.com", added_at: DIA, referrer: "https://diar.ia.br/evento/delegueclaude?utm_source=fb&utm_medium=paid_social" },
  { id: 4, email_address: "d@x.com", added_at: DIA },
  { id: 5, email_address: "e@x.com", added_at: DIA, referrer_utm_parameters: { source: "diar.ia.br", medium: "site" } },
  { id: 6, email_address: "f@x.com", added_at: DIA, referrer_utm_parameters: { source: "instagram", medium: "bio" } },
  { id: 7, email_address: "g@x.com", added_at: DIA, referrer_utm_parameters: { source: "", medium: "", campaign: "" } },
  // Equipe: id 8 pelo `kit.equipe_ids`, h2 pela tag. Os dois vieram de anúncio e mesmo assim saem.
  { id: 8, email_address: "equipe1@x.com", added_at: DIA, referrer_utm_parameters: { source: "meta", medium: "paid" } },
  { id: 9, email_address: "Equipe2@X.com", added_at: DIA, referrer_utm_parameters: { source: "meta", medium: "paid" } },
];

describe("painel de anúncios: inscrição da aula por origem (#15446)", () => {
  it("origemDaInscricao: só utm_source da Meta com medium não orgânico é anúncio", () => {
    assert.deepEqual(
      INSCRITOS.slice(0, 7).map((s) => origemDaInscricao(s)),
      ["anuncio", "anuncio", "anuncio", "organica", "organica", "organica", "organica"],
    );
    assert.equal(origemDaInscricao({ referrer_utm_parameters: { source: "facebook", medium: "organic_social" } }), "organica");
    assert.equal(origemDaInscricao({ referrer_utm_parameters: { source: "facebook" } }), "anuncio");
  });

  it("agregarInscricoes separa anúncio de orgânica e desconta a equipe por id e por e-mail", () => {
    const r = agregarInscricoes(777, INSCRITOS, { emails: new Set(["equipe2@x.com"]), ids: new Set([8]) }, PERIODO);
    assert.deepEqual(r.linhas, [{ formId: 777, dia: "2026-12-11", inscricoes: 3, organicas: 4 }]);
    assert.equal(r.equipeDescontada, 2);
  });

  it("coletarKit lê kit.equipe_ids do produtos.json, sem precisar da tag", async () => {
    const cfg = configAula({ form_id: 777, equipe_ids: [8, "9"] });
    assert.deepEqual(cfg.produtos[0].kit, { formId: 777, tagEquipeId: null, equipeIds: [8, 9] });
    let tagLida = false;
    const r = await coletarKit(
      {
        listarFormulario: async () => INSCRITOS,
        listarEmailsDaTag: async () => {
          tagLida = true;
          return [];
        },
      },
      cfg,
      PERIODO,
    );
    assert.equal(tagLida, false);
    assert.ok(r.ok);
    assert.equal(r.dados.criterio, "origem-anuncio");
    assert.deepEqual(r.dados.linhas, [{ formId: 777, dia: "2026-12-11", inscricoes: 3, organicas: 4 }]);
    assert.equal(r.dados.equipeDescontada, 2);
  });

  it("kit.equipe_ids com item não numérico recusa o produto em vez de ignorar o id", () => {
    const r = parseAnunciosConfig({
      produtos: [
        { id: "aula", nome: "Aula", resultado: "inscricao_kit", kit: { form_id: 777, equipe_ids: [8, "abc"] }, campanhas: { prefixo_nome: "X" } },
      ],
    });
    assert.equal(r.config?.produtos.length, 0);
    assert.match(r.avisos.join("\n"), /equipe_ids/);
  });

  it("o custo por inscrição usa só as de anúncio; o form inteiro aparece à parte", async () => {
    const cfg = configAula({ form_id: 777, equipe_ids: [8, 9] });
    const kit = await coletarKit({ listarFormulario: async () => INSCRITOS, listarEmailsDaTag: async () => [] }, cfg, PERIODO);
    const snap: AnunciosSnapshot = mesclarColeta(
      null,
      {
        meta: {
          ok: true,
          dados: { ...PERIODO, linhas: [{ campanhaId: "2", campanhaNome: "Delegue ao Claude | Inscrição", dia: "2026-12-11", gasto: 30, impressoes: 1, cliquesLink: 1 }] },
        },
        hotmart: { ok: true, dados: { ...PERIODO, linhas: [] } },
        kit,
      },
      "2026-12-12T12:00:00Z",
    );
    const r = resumirProduto(cfg.produtos[0], snap, "7d", "2026-12-12");
    assert.equal(r.resultados, 3); // antes do #15446: 9 (o form inteiro)
    assert.equal(r.custoPorResultado, 10); // antes: R$ 3,33, abaixo do custo real
    assert.deepEqual(r.formKit, { total: 7, anuncio: 3, organicas: 4 });
  });

  it("snapshot gravado antes do #15446 (form inteiro como resultado) é descartado no parse", () => {
    const antigo = {
      v: 1,
      kit: {
        dados: { de: "2026-12-06", ate: "2026-12-12", linhas: [{ formId: 777, dia: "2026-12-11", inscricoes: 104 }], equipeDescontada: 0 },
        coletadoEm: "2026-12-12T12:00:00Z",
        tentativaEm: "2026-12-12T12:00:00Z",
        erro: null,
      },
    };
    const s = parseSnapshot(antigo);
    assert.ok(s);
    assert.equal(s.kit.dados, null);
    assert.equal(s.kit.coletadoEm, null);
  });
});
