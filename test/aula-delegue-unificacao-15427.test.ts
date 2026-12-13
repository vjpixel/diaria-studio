/**
 * test/aula-delegue-unificacao-15427.test.ts (#15427)
 *
 * A estatística do ranking da aula (`scripts/lib/aula-delegue.ts`) é a mesma
 * do painel de anúncios (`scripts/lib/anuncios-ranking.ts`): Wilson e
 * Poisson a 85%, limites de R$ 5 / R$ 25, CTR de 1,5% e o código `ADnn`.
 * Antes eram duas cópias (z = 1,44 arredondado, outro regex de `ADnn`), e a
 * duplicação deixou entrar uma ordenação divergente (#15346). Também trava a
 * conta de anúncios do `ads-coleta` (env nova, antiga como fallback, conta do
 * painel sem nenhuma) e o código morto removido do `template.html`.
 * Dados fictícios; nenhum teste toca rede nem `data/`.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  CORTES,
  atribuirPagos,
  contaMetaDaAula,
  corCtr,
  poissonInterval85,
  ranquearAnuncio,
  wilson85,
  type AdLido,
  type InscricaoPaga,
} from "../scripts/lib/aula-delegue.ts";
import {
  CTR_LIMITE,
  CUSTO_INSCRICAO_LIMITE_PADRAO,
  GASTO_MIN_ARQUIVAR,
  Z_85,
  poissonFaixa,
  wilson,
} from "../scripts/lib/anuncios-ranking.ts";
import { META_ADS_AD_ACCOUNT_ID } from "../scripts/lib/meta-ads-ingest.ts";

function ad(over: Partial<AdLido>): AdLido {
  return { id: "1", nome: "AD1 · Teste", gasto: 0, imp: 0, alc: 0, freq: 0, cli: 0, cpm: 0, lpv: 0, meta: 0, nP: 0, cP: 0, kit: 0, ...over };
}

describe("#15427 estatística única com o painel", () => {
  it("Wilson da aula = Wilson do painel (z exato de 85%)", () => {
    for (const [c, n] of [[0, 50], [15, 1000], [7, 320], [50, 50], [1, 3]] as const) {
      const f = wilson(c, n, Z_85)!;
      assert.deepEqual(wilson85(c, n), [f.piso, f.teto]);
    }
    assert.deepEqual(wilson85(0, 0), [0, 1]);
  });

  it("Poisson da aula = Poisson do painel", () => {
    for (const k of [0, 1, 2, 10, 37]) {
      const f = poissonFaixa(k);
      assert.deepEqual(poissonInterval85(k), [f.piso, f.teto]);
    }
  });

  it("cortes e cor do CTR vêm das constantes do painel", () => {
    assert.equal(CORTES.bom, CUSTO_INSCRICAO_LIMITE_PADRAO);
    assert.equal(CORTES.gastoParaArquivar, GASTO_MIN_ARQUIVAR);
    assert.equal(corCtr(CTR_LIMITE), "mid");
    assert.equal(corCtr(CTR_LIMITE + 1e-6), "good");
  });

  it("faixa do custo do ranking da aula usa a faixa de Poisson do painel", () => {
    const r = ranquearAnuncio(ad({ gasto: 60, kit: 4 }));
    const f = poissonFaixa(4);
    assert.equal(r.piso, 60 / f.teto);
    assert.equal(r.teto, 60 / f.piso);
  });
});

describe("#15427 código ADnn igual ao do painel", () => {
  const p = (conjunto: string, anuncio: string): InscricaoPaga => ({ conjunto, anuncio, medium: "paid" });

  it("ADnn com zero à esquerda casa com o anúncio (041 = 41)", () => {
    const lista = [ad({ id: "a", nome: "AD41 · Gancho", conjunto: "9" }), ad({ id: "b", nome: "AD42 · Outro", conjunto: "9" })];
    const semDono = atribuirPagos(lista, [p("9", "ad_041")]);
    assert.equal(semDono.length, 0);
    assert.equal(lista[0].kit, 1);
    assert.equal(lista[1].kit, 0);
  });

  it("'ad' no meio de palavra não é código (LEAD5 não credita o AD5)", () => {
    const lista = [ad({ id: "a", nome: "AD5 · Gancho" })];
    const semDono = atribuirPagos(lista, [p("", "LEAD5")]);
    assert.equal(semDono.length, 1);
    assert.equal(lista[0].kit, 0);
  });

  it("sem utm_term, o código do utm_content decide", () => {
    const lista = [ad({ id: "a", nome: "AD7 · Gancho" }), ad({ id: "b", nome: "AD8 · Outro" })];
    atribuirPagos(lista, [p("", "ad-8")]);
    assert.deepEqual(
      lista.map((x) => x.kit),
      [0, 1],
    );
  });
});

describe("#15427 conta de anúncios do ads-coleta", () => {
  it("#15535: conta_meta do produtos.json vence a env, como no painel", () => {
    const r = contaMetaDaAula({ META_ADS_AD_ACCOUNT_ID: "123", FB_AD_ACCOUNT_ID: "456" }, "act_999");
    assert.equal(r.conta, "act_999");
    assert.match(r.origem, /conta_meta/);
    assert.equal(contaMetaDaAula({ META_ADS_AD_ACCOUNT_ID: "123" }, null).conta, "act_123");
    assert.throws(() => contaMetaDaAula({}, "abc"), /conta_meta/);
  });

  it("META_ADS_AD_ACCOUNT_ID no ambiente vence", () => {
    assert.deepEqual(contaMetaDaAula({ META_ADS_AD_ACCOUNT_ID: "123", FB_AD_ACCOUNT_ID: "456" }), { conta: "act_123", origem: "META_ADS_AD_ACCOUNT_ID" });
  });

  it("FB_AD_ACCOUNT_ID (nome antigo) é aceito como fallback, com ou sem act_ e aspas", () => {
    assert.equal(contaMetaDaAula({ FB_AD_ACCOUNT_ID: "act_456" }).conta, "act_456");
    assert.equal(contaMetaDaAula({ FB_AD_ACCOUNT_ID: '"789"' }).conta, "act_789");
    assert.equal(contaMetaDaAula({ META_ADS_AD_ACCOUNT_ID: "  ", FB_AD_ACCOUNT_ID: "456" }).origem, "FB_AD_ACCOUNT_ID");
  });

  it("sem nenhuma das duas, usa a conta do painel em vez de parar", () => {
    const r = contaMetaDaAula({});
    assert.equal(r.conta, `act_${META_ADS_AD_ACCOUNT_ID}`);
    assert.match(r.origem, /constante/);
  });

  it("valor não numérico falha alto", () => {
    assert.throws(() => contaMetaDaAula({ META_ADS_AD_ACCOUNT_ID: "conta-x" }), /id numérico/);
  });

  it("o ads-coleta não lê mais FB_AD_ACCOUNT_ID como obrigatória", () => {
    const src = readFileSync("scripts/aula-delegue/ads-coleta.ts", "utf8");
    assert.doesNotMatch(src, /envObrigatoria\("FB_AD_ACCOUNT_ID"\)/);
    assert.match(src, /contaMetaDaAula\(process\.env,\s*loadAnunciosConfig\(root\)\.config\?\.contaMeta\)/);
  });
});

describe("#15427 template.html sem código morto", () => {
  it("sem SRC nem #st", () => {
    const tpl = readFileSync("scripts/aula-delegue/template.html", "utf8");
    assert.doesNotMatch(tpl, /const SRC=/);
    assert.doesNotMatch(tpl, /getElementById\('st'\)/);
    assert.doesNotMatch(tpl, /#st\{/);
  });
});
