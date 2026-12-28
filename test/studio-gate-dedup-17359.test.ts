/**
 * #17359: quem aprova o gate 4 pelo painel `/revisao` vê o bloco Dedup.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildGateSummary } from "../scripts/studio-ui/studio-gate.ts";
// @ts-expect-error módulo client-side sem tipos
import { formatDedupBlock } from "../scripts/studio-ui/public/rv-gate-format.js";

const AAMMDD = "261228";
const TITLE = 'Agentes <img src=x onerror="alert(1)"> & cia';
const MD = "**DESTAQUE 1 | SEGURANÇA**\n\n**[Título](https://example.com/1)**\n\nCorpo.\n";

function withEdition(fn: (root: string, dir: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "studio-gate-dedup-"));
  const dir = resolve(root, "data", "editions", AAMMDD);
  mkdirSync(join(dir, "_internal"), { recursive: true });
  writeFileSync(join(dir, "02-reviewed.md"), MD);
  try {
    fn(root, dir);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("#17359 edição com repetição: o resumo do painel traz o bloco, em aviso, sem entrar no checklist", () => {
  withEdition((root, dir) => {
    writeFileSync(
      join(dir, "_internal/04-dedup.json"),
      JSON.stringify({
        version: 1, status: "ok", reason: null,
        reviewed_sha256: createHash("sha256").update(MD).digest("hex"),
        pairs_read: 1, edition_items: 1, past_items: 1, window: 5, preset: [],
        findings: [{
          id: "p1", class: "repeticao", scope: "past",
          a: { label: "D1", title: TITLE }, b: { label: "261224", title: "Antes", edition: "261224" },
          repeats: "mesmo fato", recommendation: "cortar",
        }],
      }),
    );
    const summary = buildGateSummary(root, AAMMDD);
    assert.match(summary.dedupBlock, /REPETIÇÃO: D1 "Agentes <img/);
    assert.doesNotMatch(summary.dedupBlock, /━/);
    assert.ok(!summary.checklist.some((c) => /dedup/i.test(c.id)));
    const view = formatDedupBlock(summary.dedupBlock);
    assert.equal(view.hidden, false);
    assert.equal(view.warn, true);
  });
});

test("#17359 sem o arquivo: o painel mostra o aviso de que o dedup não rodou", () => {
  withEdition((root) => {
    const view = formatDedupBlock(buildGateSummary(root, AAMMDD).dedupBlock);
    assert.match(view.text, /dedup não rodou/);
    assert.equal(view.warn, true);
    assert.equal(view.hidden, false);
  });
});

test("#17359 erro de leitura não derruba o resumo", () => {
  withEdition((root, dir) => {
    rmSync(join(dir, "02-reviewed.md"));
    mkdirSync(join(dir, "02-reviewed.md")); // EISDIR na leitura
    const summary = buildGateSummary(root, AAMMDD);
    assert.match(summary.dedupBlock, /Não deu para ler o resultado do dedup/);
  });
});

test("#17359 servidor sem o campo vira aviso; bloco vazio some; sem achado não é aviso", () => {
  assert.equal(formatDedupBlock(undefined).warn, true);
  assert.equal(formatDedupBlock("").hidden, true);
  assert.equal(formatDedupBlock("A leitura não achou repetição nem continuação.").warn, false);
});

test("#17359 título com HTML sai como texto, e o bloco fica acima do botão de aprovar", async () => {
  const written: Array<{ tag: string; textContent: string }> = [];
  const node = (tag: string) => {
    const n = {
      tag, textContent: "", className: "", hidden: false, firstChild: null,
      appendChild() {}, addEventListener() {},
      set innerHTML(_v: string) { throw new Error("innerHTML proibido no bloco Dedup"); },
    };
    written.push(n);
    return n;
  };
  const g = globalThis as Record<string, unknown>;
  const saved = { document: g.document, location: g.location, window: g.window };
  g.document = { getElementById: (id: string) => (id === "rv-gate-dedup" ? node(id) : null), createElement: node };
  g.location = { pathname: "/" }; // sem AAMMDD: o módulo não faz fetch
  g.window = { addEventListener() {} };
  try {
    // @ts-expect-error módulo client-side sem tipos
    const { renderDedup } = await import("../scripts/studio-ui/public/rv-gate.js");
    renderDedup(`🚨 REPETIÇÃO: D1 "${TITLE}"`);
    assert.equal(written.find((n) => n.tag === "pre")?.textContent, `🚨 REPETIÇÃO: D1 "${TITLE}"`);
  } finally {
    Object.assign(g, saved);
  }
  const html = readFileSync(resolve(import.meta.dirname, "../scripts/studio-ui/public/revisao.html"), "utf8");
  assert.ok(html.indexOf('id="rv-gate-dedup"') > 0);
  assert.ok(html.indexOf('id="rv-gate-dedup"') < html.indexOf('id="rv-gate-approve-btn"'));
});
