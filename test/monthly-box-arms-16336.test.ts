/**
 * #16336: a troca automática do box vencido re-renderizava só o
 * `cloudflare-preview.html`; com teste A/B ativo os braços seguiam com a oferta
 * vencida. Só diretório temporário e dados fictícios; o HTML usa o render real
 * das caixas.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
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

describe("#16354 pendência dos braços não some", () => {
  /** Troca o segundo box (os dois slots partem de velho.md). */
  const segundoConfig = { monthly_segundo_box: { snippet: "seg-velho.md", fallback: "seg-novo.md" } };
  const segundoSwap = (s: ReturnType<typeof setup>) =>
    refreshStaleSegundoBox(CYCLE, "2026-12-19", { rootDir: s.root, config: segundoConfig, renderPreview: s.renderPreview });
  const pendingFile = (s: ReturnType<typeof setup>) => join(s.dir, "_internal/box-ab-pendente.json");
  const abFile = (s: ReturnType<typeof setup>) => join(s.dir, "_internal/ab-test.json");

  type Fixture = ReturnType<typeof setup>;
  /** Cada caso quebra a conferência dos braços e devolve o conserto. */
  const breakages: Record<string, (s: Fixture) => () => void> = {
    "ab-test.json inválido": (s) => {
      const good = s.read(abFile(s));
      writeFileSync(abFile(s), "{");
      return () => writeFileSync(abFile(s), good);
    },
    "HTML de braço ausente": (s) => {
      const good = s.read(s.armB);
      rmSync(s.armB);
      return () => writeFileSync(s.armB, good);
    },
    "braços iguais": (s) => {
      const good = s.read(s.armB);
      writeFileSync(s.armB, s.read(s.armA));
      return () => writeFileSync(s.armB, good);
    },
  };

  for (const [name, breakIt] of Object.entries(breakages)) {
    it(`conferência que falha (${name}): o envio seguinte ainda avisa e, corrigido, sincroniza`, () => {
      const s = setup();
      s.insertProduto();
      s.startAb();
      const fix = breakIt(s);
      assert.match(s.produto().message ?? "", /ATENCAO.*não foi possível conferir/);

      const second = s.produto();
      assert.equal(second.status, "failed");
      assert.match(second.message ?? "", /ATENCAO.*braços do teste A\/B/);

      fix();
      assert.deepEqual(s.produto(), { status: "fresh", message: null });
      for (const path of [s.armA, s.armB]) {
        assert.match(s.read(path), /example\.com\/novo/);
        assert.doesNotMatch(s.read(path), /example\.com\/velho/);
      }
      assert.equal(existsSync(pendingFile(s)), false);
    });
  }

  function pendingProdutoInB(bArm: (html: string) => string) {
    const s = setup();
    s.insertProduto();
    writeFileSync(join(s.snippets, "seg-velho.md"), snippet("Segundo antigo", "seg-velho", "2026-12-15"));
    writeFileSync(join(s.snippets, "seg-novo.md"), snippet("Segundo novo", "seg-novo"));
    runSegundoBox({ cycle: CYCLE, monthlyDir: s.dir, config: segundoConfig, snippetsRoot: s.snippets, dryRun: false, todayIso: "2026-12-01", log: () => {} });
    s.writeMain();
    s.startAb(undefined, bArm(s.read(s.main)));
    return s;
  }

  it("troca do segundo box não apaga a pendência do box de produto", () => {
    // Braço B com o box de produto fora do formato (sem o kicker), segundo box normal.
    const s = pendingProdutoInB(
      (main) => `<p><a href="https://example.com/velho">oferta à mão</a></p>\n${main.slice(main.indexOf(renderKicker("Use Melhor")))}`,
    );
    assert.match(s.produto().message ?? "", /braço B \(b\.html\) NAO recebeu/);
    assert.equal(segundoSwap(s).status, "refreshed");
    assert.match(s.read(s.armB), /example\.com\/seg-novo/, "o segundo box do braço B foi trocado");
    for (let i = 0; i < 2; i++) assert.match(s.produto().message ?? "", /ATENCAO: box de produto.*braço B/);
  });

  it("correção de texto que mantém o link antigo não limpa; tirar o link limpa", () => {
    const s = setup();
    s.insertProduto();
    s.startAb(undefined, '<p><a href="https://example.com/velho">oferta à mao</a></p>');
    s.produto();
    writeFileSync(s.armB, '<p><a href="https://example.com/velho">oferta, à mão</a></p>');
    assert.match(s.produto().message ?? "", /ATENCAO.*braço B/);
    writeFileSync(s.armB, '<p><a href="https://example.com/novo">oferta nova</a></p>');
    assert.deepEqual(s.produto(), { status: "fresh", message: null });
    assert.equal(existsSync(pendingFile(s)), false);
  });

  it("fim do teste A/B com pendência aberta: silêncio e pendência apagada", () => {
    for (const invalid of [false, true]) {
      const s = setup();
      s.insertProduto();
      s.startAb(undefined, "<p>braço sem o box</p>");
      if (invalid) writeFileSync(abFile(s), "{");
      s.produto();
      assert.equal(existsSync(pendingFile(s)), true);
      rmSync(abFile(s));
      assert.deepEqual(s.produto(), { status: "fresh", message: null });
      assert.equal(existsSync(pendingFile(s)), false);
    }
  });

  it("pendência no formato antigo ainda é lida e limpa quando o arquivo muda", () => {
    const s = setup();
    s.insertProduto();
    s.startAb();
    s.produto();
    const sha = createHash("sha256").update(s.read(s.armB)).digest("hex");
    writeFileSync(pendingFile(s), JSON.stringify({ produto: [{ arm: "b", path: s.armB, sha }] }));
    assert.match(s.produto().message ?? "", /ATENCAO.*braço B \(b\.html\) não recebeu/);
    writeFileSync(s.armB, "<p>corrigido</p>");
    assert.deepEqual(s.produto(), { status: "fresh", message: null });
    assert.equal(existsSync(pendingFile(s)), false);
  });
});
