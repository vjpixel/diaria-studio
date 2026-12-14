/**
 * test/anuncios-saude-conta-alerta-15587-15589.test.ts — regressões do lote
 * do painel de anúncios:
 *   - #15587: a saúde confere as credenciais com a mesma regra da coleta
 *     (token novo da Meta não acusa o nome antigo ausente; Hotmart conferida);
 *   - #15588: painel e aula resolvem a MESMA conta da Meta com
 *     `FB_AD_ACCOUNT_ID` no ambiente e sem `conta_meta`;
 *   - #15589: "gasto sem venda" não sai como "ação" com a coleta da Hotmart
 *     defasada nem com venda sem src/src quebrado no período.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { parseAnunciosConfig } from "../scripts/lib/anuncios-produtos-config.ts";
import { mesclarColeta, type HotmartLinha, type MetaLinha } from "../scripts/lib/anuncios-snapshot.ts";
import { checksDeSaude } from "../scripts/lib/anuncios-saude.ts";
import { fontesReais } from "../scripts/lib/anuncios-atualizacao.ts";
import { contaMetaDaAula } from "../scripts/lib/aula-delegue.ts";
import { resolverContaMeta, tokenMetaDoAmbiente } from "../scripts/lib/anuncios-credenciais.ts";
import { META_ADS_AD_ACCOUNT_ID } from "../scripts/lib/meta-ads-ingest.ts";
import { alertasDoProduto } from "../scripts/lib/anuncios-alertas.ts";

describe("#15587 saúde: credenciais com a regra da coleta", () => {
  it("só META_ADS_ACCESS_TOKEN: Meta ok, sem alerta falso do nome antigo", () => {
    const checks = checksDeSaude(null, { META_ADS_ACCESS_TOKEN: "segredo-novo", HOTMART_VENDAS_TOKEN: "h", KIT_CURSOS_API_KEY: "k" });
    const cred = checks.filter((c) => c.id.startsWith("cred-"));
    assert.ok(cred.every((c) => c.estado === "ok"), JSON.stringify(cred));
    const meta = cred.find((c) => c.id === "cred-meta")!;
    assert.match(meta.detalhe, /presente em META_ADS_ACCESS_TOKEN/);
    assert.ok(!checks.some((c) => /FB_ACCESS_TOKEN_PERMANENTE/.test(c.rotulo) && c.estado === "alerta"));
    assert.ok(!JSON.stringify(checks).includes("segredo-novo"));
  });

  it("nome antigo ainda vale como fallback, e o detalhe diz qual", () => {
    const meta = checksDeSaude(null, { FB_ACCESS_TOKEN_PERMANENTE: "x" }).find((c) => c.id === "cred-meta")!;
    assert.equal(meta.estado, "ok");
    assert.match(meta.detalhe, /presente em FB_ACCESS_TOKEN_PERMANENTE/);
  });

  it("sem HOTMART_VENDAS_TOKEN a seção de credenciais acusa", () => {
    const hm = checksDeSaude(null, { META_ADS_ACCESS_TOKEN: "x" }).find((c) => c.id === "cred-HOTMART_VENDAS_TOKEN");
    assert.ok(hm, "credencial da Hotmart conferida");
    assert.equal(hm.estado, "alerta");
  });

  it("saúde e coleta concordam sobre o token da Meta", () => {
    const env = { META_ADS_ACCESS_TOKEN: "  ", FB_ACCESS_TOKEN_PERMANENTE: "antigo" };
    assert.equal(tokenMetaDoAmbiente(env)?.nome, "FB_ACCESS_TOKEN_PERMANENTE");
    const cfg = parseAnunciosConfig({ produtos: [] }).config!;
    const f = fontesReais(cfg, env);
    assert.ok("accessToken" in f.meta && f.meta.accessToken === "antigo");
    assert.equal(checksDeSaude(null, env).find((c) => c.id === "cred-meta")!.estado, "ok");
    const sem = fontesReais(cfg, {});
    assert.ok("indisponivel" in sem.meta && "indisponivel" in sem.hotmart);
  });
});

describe("#15588 painel e aula leem a mesma conta da Meta", () => {
  it("FB_AD_ACCOUNT_ID ≠ constante e sem conta_meta: mesma conta nos dois", () => {
    const env = { META_ADS_ACCESS_TOKEN: "t", FB_AD_ACCOUNT_ID: "999111" };
    const cfg = parseAnunciosConfig({ produtos: [] }).config!;
    assert.equal(cfg.contaMeta, null);
    const painel = fontesReais(cfg, env).meta;
    assert.ok("contaId" in painel);
    const aula = contaMetaDaAula(env, cfg.contaMeta);
    assert.equal(aula.conta, `act_${painel.contaId}`);
    assert.equal(painel.contaId, META_ADS_AD_ACCOUNT_ID);
    assert.match(aula.avisos.join("\n"), /FB_AD_ACCOUNT_ID=999111 no ambiente é ignorada/);
  });

  it("com conta_meta, os dois usam conta_meta", () => {
    const cfg = parseAnunciosConfig({ conta_meta: "act_42", produtos: [] }).config!;
    const painel = fontesReais(cfg, { META_ADS_ACCESS_TOKEN: "t", META_ADS_AD_ACCOUNT_ID: "7" }).meta;
    assert.ok("contaId" in painel && painel.contaId === "42");
    assert.equal(contaMetaDaAula({ META_ADS_AD_ACCOUNT_ID: "7" }, cfg.contaMeta).conta, "act_42");
    assert.equal(resolverContaMeta("42").avisos.length, 0);
  });
});

describe("#15589 gasto sem venda com dado incompleto", () => {
  const HOJE = "2026-12-12";
  const produto = parseAnunciosConfig({
    produtos: [
      {
        id: "p", nome: "Produto", preco: 100, resultado: "venda_hotmart",
        hotmart: { produto_id: 9, ofertas: [] }, campanhas: { prefixo_nome: "Prod" },
        meta_cpr: 50, teto_cpr: 100, estrutura: "A", teste: { inicio: "2026-12-01" },
      },
    ],
  }).config!.produtos[0];
  const m = (dia: string, gasto: number): MetaLinha => ({ campanhaId: "1", campanhaNome: "Prod | V", dia, gasto, impressoes: 2000, cliquesLink: 10 });
  const v = (dia: string, src: string | null): HotmartLinha => ({ produtoId: 9, oferta: null, dia, src, sck: null, vendas: 1 });
  function snap(meta: MetaLinha[], vendas: HotmartLinha[], hotmartAte = HOJE) {
    return mesclarColeta(
      null,
      {
        meta: { ok: true, dados: { de: "2026-12-01", ate: HOJE, linhas: meta } },
        hotmart: { ok: true, dados: { de: "2026-12-01", ate: hotmartAte, linhas: vendas } },
        kit: { ok: false, erro: "x" },
      },
      "2026-12-12T12:00:00Z",
    );
  }
  const gsv = (s: ReturnType<typeof snap>) => alertasDoProduto(produto, s, HOJE).find((a) => a.id === "gasto-sem-venda");

  it("coleta completa e sem venda: segue ação", () => {
    assert.equal(gsv(snap([m("2026-12-10", 150)], []))?.severidade, "acao");
  });

  it("Hotmart parada 2 dias antes de hoje: rebaixa para atenção com o motivo", () => {
    const a = gsv(snap([m("2026-12-05", 80), m("2026-12-12", 70)], [], "2026-12-10"));
    assert.ok(a);
    assert.equal(a.severidade, "atencao");
    assert.match(a.acao, /coleta da Hotmart cobre 2026-12-01 a 2026-12-10/);
    assert.doesNotMatch(a.acao, /Revisar a oferta/);
  });

  it("venda com src quebrado fora da Meta: rebaixa", () => {
    const a = gsv(snap([m("2026-12-10", 150)], [v("2026-12-10", "insta&amp;x")]));
    assert.equal(a?.severidade, "atencao");
    assert.match(a!.acao, /src quebrado/);
  });

  it("venda sem src: rebaixa", () => {
    const a = gsv(snap([m("2026-12-10", 150)], [v("2026-12-10", null)]));
    assert.equal(a?.severidade, "atencao");
    assert.match(a!.acao, /sem src/);
  });

  it("venda de origem conhecida não-Meta não rebaixa", () => {
    assert.equal(gsv(snap([m("2026-12-10", 150)], [v("2026-12-10", "newsletter")]))?.severidade, "acao");
  });
});
