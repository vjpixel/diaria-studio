/**
 * #16336: a troca automática do box vencido re-renderizava só o
 * `cloudflare-preview.html`; com teste A/B ativo os braços seguiam com a oferta
 * vencida. Só diretório temporário e dados fictícios; o HTML usa o render real
 * das caixas.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { refreshStaleProdutoBox, refreshStaleSegundoBox, runProdutoBox, runSegundoBox } from "../scripts/monthly-produto-box.ts";
import { extractProdutoBoxText } from "../scripts/lib/mensal/monthly-produto-box.ts";
import { extractSegundoBox } from "../scripts/lib/mensal/monthly-segundo-box.ts";
import { renderDivulgacaoBox, renderKicker } from "../scripts/lib/mensal/monthly-render.ts";

const CYCLE = "2611-12";
const DRAFT = "**DESTAQUE 2**\n\nD2.\n\n---\n\n**DESTAQUE 3**\n\nD3.\n\n---\n\n**USE MELHOR**\n\nTutorial.\n\n---\n\n**RADAR**\n\nNota.\n";
const snippet = (title: string, slug: string, expires?: string) =>
  `${expires ? `<!--\nexpires: ${expires}\n-->\n\n` : ""}**DIVULGAÇÃO**\n\n${title}\n\nTexto.\n\n→ [Ver](https://example.com/${slug})\n`;

/** Preview mínimo com as caixas renderizadas de verdade (botão CTA = tabelas aninhadas). */
function render(draft: string, footer: string): string {
  const d = extractProdutoBoxText(draft);
  const s = extractSegundoBox(draft);
  return [d ? renderDivulgacaoBox(d) : "", renderKicker("Use Melhor"), s ? renderDivulgacaoBox(s) : "", renderKicker("Radar"), footer].join("\n");
}

function setup() {
  const root = mkdtempSync(join(tmpdir(), "box-arms-16336-"));
  const snippets = join(root, "data/snippets");
  const dir = join(root, "data/monthly", CYCLE);
  const internal = join(dir, "_internal");
  mkdirSync(snippets, { recursive: true });
  mkdirSync(internal, { recursive: true });
  writeFileSync(join(snippets, "velho.md"), snippet("Oferta antiga", "velho", "2026-12-15"));
  writeFileSync(join(snippets, "novo.md"), snippet("Oferta nova", "novo"));
  writeFileSync(join(dir, "draft.md"), DRAFT);
  const config = { monthly_produto_box: { snippet: "velho.md" } };
  const segundo = { monthly_segundo_box: { snippet: "velho.md", fallback: "novo.md" } };
  const main = join(internal, "cloudflare-preview.html");
  const armA = join(internal, "a.html");
  const armB = join(internal, "b.html");
  const writeMain = () => writeFileSync(main, render(readFileSync(join(dir, "draft.md"), "utf8"), "<p>main</p>"));
  const startAb = (a?: string, b?: string) => {
    const html = readFileSync(main, "utf8");
    writeFileSync(armA, a ?? html.replace("<p>main</p>", "<p>braço A</p>"));
    writeFileSync(armB, b ?? html.replace("<p>main</p>", "<p>braço B</p>"));
    writeFileSync(join(internal, "ab-test.json"), JSON.stringify({ label: "caixa", arms: { a: "_internal/a.html", b: "_internal/b.html" } }));
  };
  const insertProduto = () => {
    runProdutoBox({ cycle: CYCLE, monthlyDir: dir, config, snippetsRoot: snippets, dryRun: false, force: false, todayIso: "2026-12-01", log: () => {} });
    writeMain();
  };
  const renderPreview = () => (writeMain(), { ok: true, detail: "ok" });
  const produto = () =>
    refreshStaleProdutoBox(CYCLE, "2026-12-19", { rootDir: root, config: { monthly_produto_box: { snippet: "novo.md" } }, renderPreview });
  const read = (p: string) => readFileSync(p, "utf8");
  return { root, dir, snippets, segundo, main, armA, armB, writeMain, startAb, insertProduto, produto, renderPreview, read };
}

describe("#16336 troca de box com teste A/B", () => {
  it("box de produto vencido sai dos dois braços, e o resto do braço fica", () => {
    const s = setup();
    s.insertProduto();
    s.startAb();
    const r = s.produto();
    assert.equal(r.status, "refreshed", r.message ?? "");
    for (const [path, mark] of [[s.armA, "braço A"], [s.armB, "braço B"]]) {
      const html = s.read(path);
      assert.match(html, /example\.com\/novo/);
      assert.doesNotMatch(html, /example\.com\/velho|Oferta antiga/);
      assert.match(html, new RegExp(mark));
      assert.equal(html, s.read(s.main).replace("<p>main</p>", `<p>${mark}</p>`), "bloco trocado sem sobra de tabela");
    }
  });

  it("segundo box vencido sai dos dois braços", () => {
    const s = setup();
    runSegundoBox({ cycle: CYCLE, monthlyDir: s.dir, config: s.segundo, snippetsRoot: s.snippets, dryRun: false, todayIso: "2026-12-01", log: () => {} });
    s.writeMain();
    s.startAb();
    const r = refreshStaleSegundoBox(CYCLE, "2026-12-19", { rootDir: s.root, config: s.segundo, renderPreview: s.renderPreview });
    assert.equal(r.status, "refreshed", r.message ?? "");
    for (const path of [s.armA, s.armB]) assert.doesNotMatch(s.read(path), /example\.com\/velho/);
  });

  it("braço sem o formato esperado: ATENCAO com o nome, sem 'trocado', e o aviso se repete até o arquivo mudar", () => {
    const s = setup();
    s.insertProduto();
    s.startAb(undefined, '<p><a href="https://example.com/velho">oferta à mão</a></p>');
    const r = s.produto();
    assert.equal(r.status, "failed");
    assert.match(r.message ?? "", /^ATENCAO.*braço B \(b\.html\) NAO recebeu/);
    assert.doesNotMatch(r.message ?? "", /trocado|braço A/);
    assert.match(s.read(s.armA), /example\.com\/novo/, "o braço bom é trocado");
    assert.match(s.read(s.armB), /oferta à mão/);

    const again = s.produto();
    assert.equal(again.status, "failed");
    assert.match(again.message ?? "", /ATENCAO.*braço B \(b\.html\) não recebeu o box novo/);

    writeFileSync(s.armB, "<p>corrigido</p>");
    assert.deepEqual(s.produto(), { status: "fresh", message: null });
  });

  it("box que saiu não localizado no braço: o aviso se repete até o arquivo mudar", () => {
    const s = setup();
    s.insertProduto();
    s.startAb(undefined, "<p>braço sem o box</p>");
    assert.match(s.produto().message ?? "", /braço B \(b\.html\) NAO recebeu.*não foi localizado/);
    for (let i = 0; i < 2; i++) {
      const again = s.produto();
      assert.equal(again.status, "failed");
      assert.match(again.message ?? "", /ATENCAO.*braço B \(b\.html\) não recebeu o box novo/);
      assert.doesNotMatch(again.message ?? "", /braço A/);
    }
    writeFileSync(s.armB, "<p>corrigido</p>");
    assert.deepEqual(s.produto(), { status: "fresh", message: null });
  });

  it("teste que varia o próprio box: braços não são igualados", () => {
    const s = setup();
    s.insertProduto();
    const html = s.read(s.main);
    s.startAb(html, html.replace("Texto.", "Outro texto."));
    const before = [s.read(s.armA), s.read(s.armB)];
    const r = s.produto();
    assert.equal(r.status, "failed");
    assert.match(r.message ?? "", /ATENCAO.*idênticos/);
    assert.deepEqual([s.read(s.armA), s.read(s.armB)], before);
  });

  it("ab-test.json inválido: ATENCAO, nunca sucesso", () => {
    const s = setup();
    s.insertProduto();
    writeFileSync(join(s.dir, "_internal/ab-test.json"), "{");
    const r = s.produto();
    assert.equal(r.status, "failed");
    assert.match(r.message ?? "", /ATENCAO.*braços do teste A\/B/);
  });

  it("render falhando: rollback e braços intocados", () => {
    const s = setup();
    s.insertProduto();
    s.startAb();
    const before = [s.read(s.armA), s.read(s.armB), s.read(join(s.dir, "draft.md"))];
    const r = refreshStaleProdutoBox(CYCLE, "2026-12-19", {
      rootDir: s.root,
      config: { monthly_produto_box: { snippet: "novo.md" } },
      renderPreview: () => ({ ok: false, detail: "exit 1" }),
    });
    assert.match(r.message ?? "", /DESFEITA/);
    assert.deepEqual([s.read(s.armA), s.read(s.armB), s.read(join(s.dir, "draft.md"))], before);
  });
});
