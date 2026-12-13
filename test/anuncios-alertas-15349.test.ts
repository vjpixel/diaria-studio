/**
 * test/anuncios-alertas-15349.test.ts (#15349, fatia 3) — alertas de decisão
 * (seção 5): réguas A e B sem se misturar, 48 horas dentro do CPA, gancho,
 * saturação, e a seção na página.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { parseAnunciosConfig } from "../scripts/lib/anuncios-produtos-config.ts";
import { mesclarColeta, type AnuncioLinha, type MetaLinha, type HotmartLinha } from "../scripts/lib/anuncios-snapshot.ts";
import { alertasDoProduto, cpmSubiu } from "../scripts/lib/anuncios-alertas.ts";
import { renderAnunciosHtml } from "../scripts/studio-ui/studio-anuncios.ts";

const HOJE = "2026-12-12";
function produto(estrutura: "A" | "B", extra: Record<string, unknown> = {}) {
  const cfg = parseAnunciosConfig({
    conta_meta: "1",
    produtos: [
      {
        id: "p",
        nome: "Produto",
        preco: 100,
        resultado: "venda_hotmart",
        hotmart: { produto_id: 9, ofertas: [] },
        campanhas: { prefixo_nome: "Prod" },
        meta_cpr: 50,
        teto_cpr: 100,
        estrutura,
        teste: { inicio: "2026-12-01" },
        ...extra,
      },
    ],
  });
  return cfg.config!.produtos[0];
}
function snap(meta: MetaLinha[], vendas: HotmartLinha[] = [], anuncios: AnuncioLinha[] = []) {
  return mesclarColeta(
    null,
    {
      meta: { ok: true, dados: { de: "2026-12-01", ate: HOJE, linhas: meta } },
      hotmart: { ok: true, dados: { de: "2026-12-01", ate: HOJE, linhas: vendas } },
      kit: { ok: false, erro: "x" },
      anuncios: { ok: true, dados: { de: "2026-12-01", ate: HOJE, linhas: anuncios } },
    },
    "2026-12-12T12:00:00Z",
  );
}
const m = (dia: string, gasto: number, impressoes = 2000): MetaLinha => ({ campanhaId: "1", campanhaNome: "Prod | V", dia, gasto, impressoes, cliquesLink: 10 });
const venda = (dia: string, vendas: number): HotmartLinha => ({ produtoId: 9, oferta: null, dia, src: "meta", sck: null, vendas });
const ad = (o: Partial<AnuncioLinha>): AnuncioLinha => ({
  anuncioId: "a", nome: "AD01", campanhaId: "1", campanhaNome: "Prod | V", status: "ACTIVE", miniatura: null,
  gasto: 100, impressoes: 5000, cliquesLink: 40, frequencia: 1.5, impressoesPrincipais: 5000, cliquesPrincipais: 40, acoes: {}, ...o,
});
const ids = (a: { id: string }[]) => a.map((x) => x.id);

describe("alertas de gasto sem venda", () => {
  it("B dispara em 65% do preço; A só no preço inteiro", () => {
    const s = snap([m("2026-12-10", 70)]);
    assert.deepEqual(ids(alertasDoProduto(produto("B"), s, HOJE)), ["gasto-sem-venda"]);
    assert.deepEqual(ids(alertasDoProduto(produto("A"), s, HOJE)), []);
    const s2 = snap([m("2026-12-10", 100)]);
    assert.deepEqual(ids(alertasDoProduto(produto("A"), s2, HOJE)), ["gasto-sem-venda"]);
  });
  it("não dispara com venda no período", () => {
    const s = snap([m("2026-12-10", 200)], [venda("2026-12-10", 1)]);
    assert.ok(!ids(alertasDoProduto(produto("A"), s, HOJE)).includes("gasto-sem-venda"));
  });
});

describe("alerta dentro do CPA há 48 horas", () => {
  it("dispara com custo ≤ meta em hoje+ontem; não dispara acima", () => {
    const bom = snap([m("2026-12-11", 40)], [venda("2026-12-11", 1)]);
    assert.ok(ids(alertasDoProduto(produto("A"), bom, HOJE)).includes("dentro-do-cpa"));
    const caro = snap([m("2026-12-11", 80)], [venda("2026-12-11", 1)]);
    assert.ok(!ids(alertasDoProduto(produto("A"), caro, HOJE)).includes("dentro-do-cpa"));
    const velho = snap([m("2026-12-05", 40)], [venda("2026-12-05", 1)]);
    assert.ok(!ids(alertasDoProduto(produto("A"), velho, HOJE)).includes("dentro-do-cpa"));
  });
});

describe("alertas por anúncio", () => {
  it("gancho: CTR < 1% e CPC > R$ 3, só com 500 impressões e anúncio ativo", () => {
    const s = snap([m("2026-12-10", 10)], [], [ad({ impressoesPrincipais: 5000, cliquesPrincipais: 20, cliquesLink: 20, gasto: 100 })]);
    assert.ok(ids(alertasDoProduto(produto("A"), s, HOJE)).includes("trocar-gancho"));
    const pausado = snap([m("2026-12-10", 10)], [], [ad({ status: "PAUSED", cliquesPrincipais: 20 })]);
    assert.ok(!ids(alertasDoProduto(produto("A"), pausado, HOJE)).includes("trocar-gancho"));
    const poucas = snap([m("2026-12-10", 10)], [], [ad({ impressoesPrincipais: 400, cliquesPrincipais: 2, cliquesLink: 2, gasto: 100 })]);
    assert.ok(!ids(alertasDoProduto(produto("A"), poucas, HOJE)).includes("trocar-gancho"));
  });
  it("saturação: frequência ≥ 4 só com CPM subindo", () => {
    const sobe = snap([m("2026-12-08", 10, 2000), m("2026-12-12", 40, 2000)], [], [ad({ frequencia: 4.2 })]);
    assert.ok(cpmSubiu(produto("A"), sobe, HOJE));
    assert.ok(ids(alertasDoProduto(produto("A"), sobe, HOJE)).includes("criativo-saturado"));
    const cai = snap([m("2026-12-08", 40, 2000), m("2026-12-12", 10, 2000)], [], [ad({ frequencia: 4.2 })]);
    assert.ok(!ids(alertasDoProduto(produto("A"), cai, HOJE)).includes("criativo-saturado"));
  });
});

describe("bordas", () => {
  it("B dispara exatamente em 65% do preço (97 → 63,05) e kit nunca recebe gasto-sem-venda", () => {
    const p = produto("B", { preco: 97 });
    assert.ok(ids(alertasDoProduto(p, snap([m("2026-12-10", 63.05)]), HOJE)).includes("gasto-sem-venda"));
    const k = produto("B", { resultado: "inscricao_kit", hotmart: undefined, kit: { form_id: 1 } });
    assert.ok(!ids(alertasDoProduto(k, snap([m("2026-12-10", 500)]), HOJE)).includes("gasto-sem-venda"));
  });
});

describe("seção na página", () => {
  it("renderiza Alertas de decisão por produto", () => {
    const p = produto("B");
    const s = snap([m("2026-12-10", 70)]);
    const html = renderAnunciosHtml({
      semData: false, config: { contaMeta: "1", produtos: [p] }, configAvisos: [], snapshot: s, snapshotAviso: null,
      periodo: "7d", produto: null, hoje: HOJE, nota: null,
    } as never);
    assert.match(html, /id="an-alertas"/);
    assert.match(html, /data-alerta="gasto-sem-venda"/);
  });
});
