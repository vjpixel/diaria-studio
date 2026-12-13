/**
 * test/anuncios-atribuicao-saude-15349.test.ts (#15349, fatia 4) — seções 6,
 * 7 e 8: vendas por origem, Meta × Hotmart, evolução diária, saúde
 * (credencial só por presença) e as seções na página.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { parseAnunciosConfig } from "../scripts/lib/anuncios-produtos-config.ts";
import { mesclarColeta, type HotmartLinha, type MetaLinha } from "../scripts/lib/anuncios-snapshot.ts";
import { atribuicaoDoProduto, evolucaoDoProduto, ehAcaoDeCompra } from "../scripts/lib/anuncios-atribuicao.ts";
import { checksDeSaude } from "../scripts/lib/anuncios-saude.ts";
import { renderAnunciosHtml } from "../scripts/studio-ui/studio-anuncios.ts";

const HOJE = "2026-12-12";
const cfg = parseAnunciosConfig({
  conta_meta: "1",
  produtos: [
    {
      id: "p", nome: "Produto", preco: 100, resultado: "venda_hotmart",
      hotmart: { produto_id: 9, ofertas: [] }, campanhas: { prefixo_nome: "Prod" },
      meta_cpr: 50, teto_cpr: 100, estrutura: "B", teste: { inicio: "2026-12-10" },
    },
  ],
});
const produto = cfg.config!.produtos[0];
const hm = (dia: string, src: string | null, vendas: number): HotmartLinha => ({ produtoId: 9, oferta: null, dia, src, sck: null, vendas });
const mt = (dia: string, gasto: number, acoes?: Record<string, number>): MetaLinha => ({ campanhaId: "1", campanhaNome: "Prod | V", dia, gasto, impressoes: 1000, cliquesLink: 10, ...(acoes ? { acoes } : {}) });
function snap(meta: MetaLinha[], vendas: HotmartLinha[]) {
  return mesclarColeta(
    null,
    {
      meta: { ok: true, dados: { de: "2026-12-01", ate: HOJE, linhas: meta } },
      hotmart: { ok: true, dados: { de: "2026-12-01", ate: HOJE, linhas: vendas } },
      kit: { ok: false, erro: "x" },
    },
    "2026-12-12T12:00:00Z",
  );
}

describe("atribuição (seção 6)", () => {
  it("separa por origem e trata src quebrado como LinkedIn, com aviso", () => {
    const s = snap([mt("2026-12-11", 50, { "offsite_conversion.fb_pixel_purchase": 3 })], [
      hm("2026-12-11", "meta", 2), hm("2026-12-11", "newsletter", 1), hm("2026-12-11", "linkedin&amp;utm_medium=x", 1), hm("2026-12-11", "blog", 1), hm("2026-12-11", null, 4),
    ]);
    const a = atribuicaoDoProduto(produto, s, "teste", HOJE);
    assert.deepEqual(a.porOrigem, { meta: 2, newsletter: 1, linkedin: 1, outros: 1, sem_origem: 4 });
    assert.equal(a.total, 9);
    assert.equal(a.srcQuebrado, 1);
    assert.equal(a.comprasMeta, 3);
    assert.ok(a.avisos.some((x) => x.includes("src quebrado")));
    assert.ok(a.avisos.some((x) => x.includes("outro canal")));
  });
  it("sem ação de compra na Meta: comparação vira sem dado, nunca zero", () => {
    const a = atribuicaoDoProduto(produto, snap([mt("2026-12-11", 50)], [hm("2026-12-11", "meta", 1)]), "teste", HOJE);
    assert.equal(a.comprasMeta, null);
  });
  it("sem coleta da Hotmart avisa e não quebra", () => {
    const s = mesclarColeta(null, { meta: { ok: false, erro: "x" }, hotmart: { ok: false, erro: "y" }, kit: { ok: false, erro: "z" } }, "2026-12-12T12:00:00Z");
    const a = atribuicaoDoProduto(produto, s, "teste", HOJE);
    assert.equal(a.porOrigem, null);
    assert.ok(a.avisos.length > 0);
  });
  it("reconhece ações de compra", () => {
    assert.ok(ehAcaoDeCompra("purchase") && ehAcaoDeCompra("offsite_conversion.fb_pixel_purchase"));
    assert.ok(!ehAcaoDeCompra("link_click"));
  });
});

describe("evolução diária (seção 7)", () => {
  it("gasto, resultados e custo por dia, com marca do início do teste", () => {
    const s = snap([mt("2026-12-10", 40), mt("2026-12-11", 60)], [hm("2026-12-11", "meta", 2), hm("2026-12-11", "newsletter", 5)]);
    const e = evolucaoDoProduto(produto, s, "teste", HOJE);
    assert.deepEqual(e.dias.map((d) => [d.dia, d.gasto, d.resultados, d.custoPorResultado]), [
      ["2026-12-10", 40, 0, null],
      ["2026-12-11", 60, 2, 30],
    ]);
    assert.deepEqual(e.dias[0].marcas, ["início do teste ativo"]);
  });
  it("sem Meta devolve aviso", () => {
    const s = mesclarColeta(null, { meta: { ok: false, erro: "x" }, hotmart: { ok: false, erro: "y" }, kit: { ok: false, erro: "z" } }, "2026-12-12T12:00:00Z");
    assert.equal(evolucaoDoProduto(produto, s, "teste", HOJE).dias.length, 0);
  });
});

describe("saúde (seção 8)", () => {
  it("credencial só por presença e checks sem dado ficam como não coletado", () => {
    const checks = checksDeSaude(snap([], []), { FB_ACCESS_TOKEN_PERMANENTE: "segredo-xyz", KIT_CURSOS_API_KEY: "" });
    const por = Object.fromEntries(checks.map((c) => [c.id, c]));
    assert.equal(por["cred-FB_ACCESS_TOKEN_PERMANENTE"].estado, "ok");
    assert.equal(por["cred-KIT_CURSOS_API_KEY"].estado, "alerta");
    assert.equal(por["sem-utm"].estado, "nao_coletado");
    assert.equal(por["fonte-kit"].estado, "alerta");
    assert.ok(!JSON.stringify(checks).includes("segredo-xyz"));
  });
});

describe("página", () => {
  it("renderiza as 3 seções e nunca vaza o valor da credencial", () => {
    const html = renderAnunciosHtml({
      semData: false, configAvisos: [], config: cfg.config, snapshot: snap([mt("2026-12-11", 50)], [hm("2026-12-11", "meta", 1)]),
      snapshotAviso: null, periodo: "teste", hoje: HOJE, nota: null, env: { FB_ACCESS_TOKEN_PERMANENTE: "segredo-xyz" },
    });
    for (const id of ["an-atribuicao", "an-evolucao", "an-saude"]) assert.ok(html.includes(`id="${id}"`), id);
    assert.ok(!html.includes("segredo-xyz"));
  });
});
