import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { filterClariceSuggestions } from "../scripts/lib/diaria/clarice-suggestion-guard.ts";
import { readStage4Playbook, readStage4FallbackViaPointer } from "../scripts/lib/stage4-playbook.ts";

const conditional = { from: "seria", to: "é" };
const real = { from: "as empresa", to: "as empresas" };
test("Stage 4 preserva condicional corrigido à mão e trechos do autofix", () => {
  const factual = { from: "40%", to: "50%" };
  const r = filterClariceSuggestions([conditional, factual, real], {
    correctedTexts: ["A redução foi de 40%."], protectConditional: true,
  });
  assert.deepEqual(r.kept, [real]);
  assert.deepEqual(r.dropped.map(d => d.reason), ["fact_check_protected", "fact_check_protected"]);
  assert.deepEqual(filterClariceSuggestions([conditional]).kept, [conditional]);
});
test("CLI integra proteção, ignora log dry-run e recusa log inválido", () => {
  const dir = mkdtempSync(join(tmpdir(), "clarice-factual-"));
  try {
    mkdirSync(join(dir, "_internal"));
    const input = join(dir, "in.json"), out = join(dir, "out.json");
    const log = join(dir, "_internal/fact-check-autofix.json");
    // #13052: número trocado (`40%`→`50%`) cai sempre como identifier_swap; aqui
    // a sugestão sobre o fato não traz token novo e só a proteção a segura.
    const factual = { from: "Caiu 40%", to: "Caiu cerca de 40%" };
    writeFileSync(input, JSON.stringify([conditional, factual, real]));
    const run = () => spawnSync(process.execPath, ["--import", "tsx", "scripts/clarice-filter.ts", "--edition-dir", dir, "--suggestions", input, "--out", out], { encoding: "utf8" });
    assert.equal(run().status, 0);
    assert.deepEqual(JSON.parse(readFileSync(out, "utf8")), [factual, real]);
    writeFileSync(log, JSON.stringify({ entries: [
      { status: "applied", suggested_fix: "Caiu 40%." },
      { status: "skipped_no_fix", suggested_fix: "as empresa" },
    ] }));
    const r = run();
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(readFileSync(out, "utf8")), [real]);
    assert.equal(JSON.parse(r.stdout).dropped, 2);
    writeFileSync(log, JSON.stringify({ dry_run: true, entries: [{ status: "applied", suggested_fix: "40%" }] }));
    assert.equal(run().status, 0);
    assert.deepEqual(JSON.parse(readFileSync(out, "utf8")), [factual, real]);
    writeFileSync(log, "{}");
    assert.equal(run().status, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test("os dois fluxos do Stage 4 habilitam a proteção factual", () => {
  const text = readStage4Playbook();
  const commands = text.match(/scripts\/clarice-filter\.ts[^`]*`/g) ?? [];
  // #14929/#14944: o arquivo do gate resume a regra numa invocação (vale para
  // os dois fluxos); SCOPED e FULL-FILE comando a comando moram na seção do
  // fallback que o turno aponta.
  assert.ok(commands.length >= 1, "arquivo do gate sem a invocação do clarice-filter");
  const fallback = readStage4FallbackViaPointer("4d.1 passo 6", "§4d.1 passo 6");
  const fallbackCommands = fallback.match(/scripts\/clarice-filter\.ts[^`]*`/g) ?? [];
  assert.equal(fallbackCommands.length, 2, "fallback §4d.1 passo 6 com os dois fluxos (SCOPED e FULL-FILE)");
  for (const command of [...commands, ...fallbackCommands]) assert.match(command, /--edition-dir \{EDITION_DIR\}/);
  assert.match(text, /fact_check_protected/);
});
