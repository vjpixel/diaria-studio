/**
 * test/anuncios-produto-filtro-15444.test.ts (#15444) — dropdown de produto
 * no topo do `/painel/anuncios`: filtra a página inteira para um produto,
 * compõe com `periodo` e `fresh` na query string, nunca coleta ao trocar de
 * produto e cai em "Todos" com aviso quando o id não existe. Fixtures só.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { gravarSnapshot, mesclarColeta, type AnunciosSnapshot } from "../scripts/lib/anuncios-snapshot.ts";
import type { FontesColeta } from "../scripts/lib/anuncios-coleta.ts";
import { PRODUTO_TODOS, filtrarProdutos, queryDoPainel } from "../scripts/lib/anuncios-painel-core.ts";
import { _resetAnunciosColeta, buildAnunciosPage } from "../scripts/studio-ui/studio-anuncios.ts";

const CONFIG_RAW = {
  conta_meta: "act_123",
  produtos: [
    {
      id: "conteudo-autentico",
      nome: "Conteúdo Autêntico",
      preco: 97,
      resultado: "venda_hotmart",
      hotmart: { produto_id: 555, ofertas: [] },
      campanhas: { prefixo_nome: "Conteúdo Autêntico" },
      meta_cpr: 50,
      teto_cpr: 97,
      teste: { inicio: "2026-12-01", orcamento: 1500 },
    },
    {
      id: "aula-delegue",
      nome: "Aula Delegue ao Claude",
      resultado: "inscricao_kit",
      kit: { form_id: 777, tag_equipe_id: 888 },
      campanhas: { prefixo_nome: "Delegue ao Claude" },
      meta_cpr: 3.08,
      teto_cpr: 5,
      teste: { inicio: "2026-12-08", fim: "2026-12-17", orcamento: 2000, meta_resultados: 650 },
    },
  ],
};

function snapshotFixture(): AnunciosSnapshot {
  return mesclarColeta(
    null,
    {
      meta: {
        ok: true,
        dados: {
          de: "2026-11-13",
          ate: "2026-12-12",
          linhas: [
            { campanhaId: "1", campanhaNome: "Conteúdo Autêntico | Vendas", dia: "2026-12-10", gasto: 60, impressoes: 5000, cliquesLink: 80 },
            { campanhaId: "2", campanhaNome: "Delegue ao Claude | Inscrição", dia: "2026-12-11", gasto: 300, impressoes: 9000, cliquesLink: 400 },
          ],
        },
      },
      hotmart: {
        ok: true,
        dados: { de: "2026-11-13", ate: "2026-12-12", linhas: [{ produtoId: 555, oferta: null, dia: "2026-12-10", src: "meta", sck: "AD01", vendas: 2 }] },
      },
      kit: {
        ok: true,
        dados: { de: "2026-11-13", ate: "2026-12-12", criterio: "origem-anuncio", linhas: [{ formId: 777, dia: "2026-12-11", inscricoes: 120, organicas: 0 }], equipeDescontada: 0 },
      },
    },
    "2026-12-12T12:41:00Z",
  );
}

describe("filtrarProdutos e queryDoPainel (#15444)", () => {
  const produtos = [{ id: "a" }, { id: "b" }];

  it("ausente, vazio ou 'todos' mostra todos, sem aviso", () => {
    for (const id of [null, undefined, "", "  ", PRODUTO_TODOS]) {
      const f = filtrarProdutos(produtos, id);
      assert.deepEqual(f.produtos.map((p) => p.id), ["a", "b"]);
      assert.equal(f.selecionado, null);
      assert.equal(f.aviso, null);
    }
  });

  it("id existente restringe a um produto", () => {
    const f = filtrarProdutos(produtos, "b");
    assert.deepEqual(f.produtos.map((p) => p.id), ["b"]);
    assert.equal(f.selecionado, "b");
    assert.equal(f.aviso, null);
  });

  it("id desconhecido cai em Todos com aviso", () => {
    const f = filtrarProdutos(produtos, "nao-existe");
    assert.deepEqual(f.produtos.map((p) => p.id), ["a", "b"]);
    assert.equal(f.selecionado, null);
    assert.match(f.aviso ?? "", /produto "nao-existe" não existe/);
  });

  it("query compõe fresh, periodo e produto; Todos fica fora da URL", () => {
    assert.equal(queryDoPainel({ periodo: "7d", produto: null }), "?periodo=7d");
    assert.equal(queryDoPainel({ periodo: "teste", produto: "aula-delegue" }), "?periodo=teste&produto=aula-delegue");
    assert.equal(queryDoPainel({ fresh: true, periodo: "30d", produto: "x y" }), "?fresh=1&periodo=30d&produto=x%20y");
  });
});

describe("buildAnunciosPage com produto (#15444)", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "anuncios-produto-"));
    _resetAnunciosColeta();
    mkdirSync(join(root, "data", "anuncios"), { recursive: true });
    writeFileSync(join(root, "data", "anuncios", "produtos.json"), JSON.stringify(CONFIG_RAW));
    gravarSnapshot(root, snapshotFixture());
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const nuncaChamar = (): FontesColeta => {
    throw new Error("trocar de produto não pode coletar");
  };
  const agora = new Date("2026-12-12T15:00:00Z");

  it("default: dropdown com Todos selecionado e os produtos da configuração", async () => {
    const html = await buildAnunciosPage({ rootDir: root, fontes: nuncaChamar, agora });
    assert.match(html, /<select id="an-produto-sel" name="produto"/);
    assert.match(html, /<option value="todos" selected>Todos<\/option>/);
    assert.match(html, /<option value="conteudo-autentico">Conteúdo Autêntico<\/option>/);
    assert.match(html, /<option value="aula-delegue">Aula Delegue ao Claude<\/option>/);
    assert.match(html, /<input type="hidden" name="periodo" value="7d" \/>/);
    // Todos: as quatro seções de cada produto continuam na página.
    assert.equal((html.match(/data-produto="conteudo-autentico"/g) ?? []).length, 6, "card + funil + alertas + ranking + atribuição + evolução");
    assert.equal((html.match(/data-produto="aula-delegue"/g) ?? []).length, 6, "card + funil + alertas + ranking + atribuição + evolução");
  });

  it("produto escolhido filtra cards, funil e ranking, sem coletar", async () => {
    const html = await buildAnunciosPage({ rootDir: root, fontes: nuncaChamar, agora, produto: "aula-delegue", periodo: "teste" });
    assert.match(html, /<option value="aula-delegue" selected>/);
    assert.doesNotMatch(html, /<option value="todos" selected>/);
    assert.equal((html.match(/data-produto="aula-delegue"/g) ?? []).length, 6, "card + funil + alertas + ranking + atribuição + evolução do produto");
    assert.doesNotMatch(html, /data-produto="conteudo-autentico"/);
    // Composição na query: período e "Atualizar agora" levam o produto junto.
    assert.match(html, /href="\?fresh=1&amp;periodo=teste&amp;produto=aula-delegue"/);
    assert.match(html, /href="\?periodo=7d&amp;produto=aula-delegue"/);
    assert.match(html, /<input type="hidden" name="periodo" value="teste" \/>/);
  });

  it("fresh com produto coleta e continua filtrado", async () => {
    let chamadas = 0;
    const fontes = (): FontesColeta => {
      chamadas++;
      return { meta: { indisponivel: "x" }, hotmart: { indisponivel: "y" }, kit: { indisponivel: "z" } };
    };
    const html = await buildAnunciosPage({ rootDir: root, fresh: true, fontes, agora, produto: "conteudo-autentico" });
    assert.equal(chamadas, 1);
    assert.match(html, /<option value="conteudo-autentico" selected>/);
    assert.doesNotMatch(html, /data-produto="aula-delegue"/);
  });

  it("id desconhecido na URL cai em Todos com aviso, sem quebrar", async () => {
    const html = await buildAnunciosPage({ rootDir: root, fontes: nuncaChamar, agora, produto: "<script>x" });
    assert.match(html, /<option value="todos" selected>Todos<\/option>/);
    assert.match(html, /produto &quot;&lt;script&gt;x&quot; não existe em data\/anuncios\/produtos\.json; mostrando todos/);
    assert.doesNotMatch(html, /<script>x/);
    assert.match(html, /data-produto="conteudo-autentico"/);
    assert.match(html, /data-produto="aula-delegue"/);
    // Links não carregam o id inválido.
    assert.match(html, /href="\?fresh=1&amp;periodo=7d"/);
  });
});
