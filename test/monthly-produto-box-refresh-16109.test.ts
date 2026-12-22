/**
 * #16109: box de produto vencido (ou trocado na agenda) segue nos envios da
 * Clarice News até troca manual. `refreshStaleProdutoBox` troca sozinho antes
 * do envio e re-renderiza; falha vira aviso com destaque; sem snippet vigente
 * é aviso, nunca erro.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PRODUTO_BOX_RECORD } from "../scripts/lib/mensal/monthly-produto-box.ts";
import { refreshStaleProdutoBox } from "../scripts/monthly-produto-box.ts";

const AULA = `<!--
expires: 2026-12-17
-->

Aula gratuita de 17/12

[Quero a aula](https://diar.ia.br/aula?utm_source=diaria)
`;
const NEWS65 = `<!--
expires: 2026-12-31
cupom: NEWS65
-->

**DIVULGAÇÃO**

Um assistente que escreve seus posts

→ [Quero montar meu assistente](https://pay.hotmart.com/U107768057V?off=lhwtb1jf&offDiscount=NEWS65)
`;
const CONFIG = {
  monthly_produto_box: {
    snippet: "news65.md",
    schedule: [{ snippet: "aula.md", until: "2026-12-17" }],
    utm_source: "clarice",
  },
};

function setup(opts: { recordSnippet: string; recordExpires: string; config?: unknown }) {
  const root = mkdtempSync(join(tmpdir(), "refresh-16109-"));
  const cycle = "2611-12";
  const dir = join(root, "data", "monthly", cycle);
  mkdirSync(join(dir, "_internal"), { recursive: true });
  mkdirSync(join(root, "data", "snippets"), { recursive: true });
  writeFileSync(join(root, "data", "snippets", "aula.md"), AULA);
  writeFileSync(join(root, "data", "snippets", "news65.md"), NEWS65);
  writeFileSync(
    join(dir, "_internal", PRODUTO_BOX_RECORD),
    JSON.stringify({ snippet: opts.recordSnippet, expires: opts.recordExpires }),
  );
  writeFileSync(
    join(dir, "draft.md"),
    "**DESTAQUE 1 | A**\n\nT1.\n\n---\n\n**DESTAQUE 2 | B**\n\nT2.\n\n---\n\n**DIVULGAÇÃO**\n\nAula gratuita de 17/12\n\n→ [Quero a aula](https://diar.ia.br/aula?utm_source=clarice)\n\n---\n\n**DESTAQUE 3 | C**\n\nT3.\n",
  );
  writeFileSync(join(root, "platform.config.json"), JSON.stringify(opts.config ?? CONFIG));
  return { root, cycle, dir };
}

describe("#16109 refreshStaleProdutoBox", () => {
  it("agenda vencida + draft com o snippet antigo: troca o box, atualiza o registro e re-renderiza", () => {
    const { root, cycle, dir } = setup({ recordSnippet: "aula.md", recordExpires: "2026-12-17" });
    const renders: string[] = [];
    const r = refreshStaleProdutoBox(cycle, "2026-12-19", {
      rootDir: root,
      renderPreview: (c) => (renders.push(c), { ok: true, detail: "ok" }),
    });
    assert.equal(r.status, "refreshed");
    assert.match(r.message ?? "", /aula\.md para news65\.md/);
    assert.deepEqual(renders, [cycle]);
    const draft = readFileSync(join(dir, "draft.md"), "utf8");
    assert.match(draft, /NEWS65/);
    assert.ok(!draft.includes("Aula gratuita de 17/12"));
    const rec = JSON.parse(readFileSync(join(dir, "_internal", PRODUTO_BOX_RECORD), "utf8"));
    assert.equal(rec.snippet, "news65.md");
    rmSync(root, { recursive: true, force: true });
  });

  it("box ainda vigente e igual à agenda: nada a fazer, não renderiza", () => {
    const { root, cycle } = setup({ recordSnippet: "aula.md", recordExpires: "2026-12-17" });
    let rendered = false;
    const r = refreshStaleProdutoBox(cycle, "2026-12-10", {
      rootDir: root,
      renderPreview: () => ((rendered = true), { ok: true, detail: "ok" }),
    });
    assert.deepEqual(r, { status: "fresh", message: null });
    assert.equal(rendered, false);
    rmSync(root, { recursive: true, force: true });
  });

  it("troca gravada mas render falhou: aviso com destaque (ATENCAO)", () => {
    const { root, cycle, dir } = setup({ recordSnippet: "aula.md", recordExpires: "2026-12-17" });
    const r = refreshStaleProdutoBox(cycle, "2026-12-19", {
      rootDir: root,
      renderPreview: () => ({ ok: false, detail: "exit 1: KV fora" }),
    });
    // registro volta ao antigo: o próximo envio tenta de novo
    assert.equal(JSON.parse(readFileSync(join(dir, "_internal", PRODUTO_BOX_RECORD), "utf8")).snippet, "aula.md");
    assert.equal(r.status, "failed");
    assert.match(r.message ?? "", /^ATENCAO:.*NAO foi re-renderizado.*KV fora/);
    rmSync(root, { recursive: true, force: true });
  });

  it("snippet da agenda ausente: falha com destaque, sem lançar", () => {
    const { root, cycle } = setup({ recordSnippet: "aula.md", recordExpires: "2026-12-17" });
    rmSync(join(root, "data", "snippets", "news65.md"));
    const r = refreshStaleProdutoBox(cycle, "2026-12-19", { rootDir: root, renderPreview: () => ({ ok: true, detail: "ok" }) });
    assert.equal(r.status, "failed");
    assert.match(r.message ?? "", /^ATENCAO:.*FALHOU/);
    rmSync(root, { recursive: true, force: true });
  });

  it("sem snippet vigente diferente (NEWS65 vencido, agenda sem sucessor): aviso, não erro, nada trocado", () => {
    const { root, cycle, dir } = setup({ recordSnippet: "news65.md", recordExpires: "2026-12-31" });
    const before = readFileSync(join(dir, "draft.md"), "utf8");
    const r = refreshStaleProdutoBox(cycle, "2027-01-02", { rootDir: root, renderPreview: () => ({ ok: true, detail: "ok" }) });
    assert.equal(r.status, "no-current");
    assert.match(r.message ?? "", /venceu em 2026-12-31.*sem snippet vigente/);
    assert.equal(readFileSync(join(dir, "draft.md"), "utf8"), before);
    rmSync(root, { recursive: true, force: true });
  });

  it("draft ausente: exit 0 do runProdutoBox não vira refreshed; falha e registro antigo preservado", () => {
    const { root, cycle, dir } = setup({ recordSnippet: "aula.md", recordExpires: "2026-12-17" });
    rmSync(join(dir, "draft.md"));
    let rendered = false;
    const r = refreshStaleProdutoBox(cycle, "2026-12-19", { rootDir: root, renderPreview: () => ((rendered = true), { ok: true, detail: "ok" }) });
    assert.equal(r.status, "failed");
    assert.match(r.message ?? "", /^ATENCAO:.*draft\.md ausente/);
    assert.equal(rendered, false);
    assert.equal(JSON.parse(readFileSync(join(dir, "_internal", PRODUTO_BOX_RECORD), "utf8")).snippet, "aula.md");
    rmSync(root, { recursive: true, force: true });
  });

  it("draft sem slot D2/D3: failed, registro antigo preservado", () => {
    const { root, cycle, dir } = setup({ recordSnippet: "aula.md", recordExpires: "2026-12-17" });
    writeFileSync(join(dir, "draft.md"), "texto sem destaques\n");
    const r = refreshStaleProdutoBox(cycle, "2026-12-19", { rootDir: root, renderPreview: () => ({ ok: true, detail: "ok" }) });
    assert.equal(r.status, "failed");
    assert.equal(JSON.parse(readFileSync(join(dir, "_internal", PRODUTO_BOX_RECORD), "utf8")).snippet, "aula.md");
    rmSync(root, { recursive: true, force: true });
  });

  it("render falha e a 2a chamada (draft já com o box novo, changed:false) passa o render: refreshed", () => {
    const { root, cycle, dir } = setup({ recordSnippet: "aula.md", recordExpires: "2026-12-17" });
    const first = refreshStaleProdutoBox(cycle, "2026-12-19", { rootDir: root, renderPreview: () => ({ ok: false, detail: "KV fora" }) });
    assert.equal(first.status, "failed");
    const second = refreshStaleProdutoBox(cycle, "2026-12-19", { rootDir: root, renderPreview: () => ({ ok: true, detail: "ok" }) });
    assert.equal(second.status, "refreshed");
    assert.equal(JSON.parse(readFileSync(join(dir, "_internal", PRODUTO_BOX_RECORD), "utf8")).snippet, "news65.md");
    rmSync(root, { recursive: true, force: true });
  });

  it("destino da agenda também vencido: não troca, no-current com aviso", () => {
    const { root, cycle, dir } = setup({ recordSnippet: "aula.md", recordExpires: "2026-12-17" });
    const before = readFileSync(join(dir, "draft.md"), "utf8");
    let rendered = false;
    const r = refreshStaleProdutoBox(cycle, "2027-01-02", { rootDir: root, renderPreview: () => ((rendered = true), { ok: true, detail: "ok" }) });
    assert.equal(r.status, "no-current");
    assert.match(r.message ?? "", /news65\.md.*também venceu em 2026-12-31/);
    assert.equal(rendered, false);
    assert.equal(readFileSync(join(dir, "draft.md"), "utf8"), before);
    assert.equal(JSON.parse(readFileSync(join(dir, "_internal", PRODUTO_BOX_RECORD), "utf8")).snippet, "aula.md");
    rmSync(root, { recursive: true, force: true });
  });

  it("ciclo sem registro (anterior ao #14703): fresh", () => {
    const root = mkdtempSync(join(tmpdir(), "refresh-16109-"));
    const r = refreshStaleProdutoBox("2611-12", "2026-12-19", { rootDir: root });
    assert.equal(r.status, "fresh");
    rmSync(root, { recursive: true, force: true });
  });
});

describe("#16109 fiação nos envios", () => {
  it("clarice-novos-run e clarice-envio-run chamam refreshProdutoBox antes do aviso, fora de dry-run/plan-only", () => {
    const novos = readFileSync(new URL("../scripts/clarice-novos-run.ts", import.meta.url), "utf8");
    const envio = readFileSync(new URL("../scripts/clarice-envio-run.ts", import.meta.url), "utf8");
    assert.match(novos, /opts\.dryRun \? null : deps\.refreshProdutoBox\?\./);
    assert.match(envio, /opts\.planOnly \? null : deps\.refreshProdutoBox\?\./);
    for (const src of [novos, envio]) {
      assert.match(src, /refreshProdutoBox: \(cycle, sendIsoDate\) => refreshStaleProdutoBox\(cycle, sendIsoDate, \{ rootDir \}\)\.message/);
    }
  });
});
