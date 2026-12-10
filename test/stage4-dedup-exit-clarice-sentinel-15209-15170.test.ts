/**
 * test/stage4-dedup-exit-clarice-sentinel-15209-15170.test.ts (#15209, #15170)
 *
 * #15209 — a prosa do gate 4 dizia "exit 1 = achado" para o
 * `check-invariants --preset dedup`, mas as 11 regras do preset são
 * warning-only e o CLI só saía 1 com violação `error`: o comando saía 0 com
 * achado e a sessão dizia ao editor que a edição estava limpa. Protege: no
 * preset, qualquer violação sai 1; fora dele o contrato de sempre (só `error`).
 *
 * #15170 — no `--no-gates` o warn `gate_clarice_unavailable` dependia de a
 * sessão rodar o `record --via auto_approve` da prosa. Protege: o write do
 * sentinel do Stage 4 grava o warn (`via: sentinel`) e imprime o banner quando
 * ninguém gravou; não grava de novo quando o `check` da apresentação ou o
 * `record` já gravaram (marcador `_internal/04-clarice-gate-warned.json`).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { DEDUP_PRESET_RULES, invariantExitCode } from "../scripts/check-invariants.ts";
import { warnClariceOnStage4Sentinel } from "../scripts/pipeline-sentinel.ts";
import {
  CLARICE_BANNER_TITLE,
  CLARICE_GATE_WARNED_REL,
  ensureClariceGateWarnedOnSentinel,
  recordClariceGateUnavailable,
} from "../scripts/lib/stage4-clarice-gate-banner.ts";
import { checkGatePresentation } from "../scripts/lib/stage4-newsletter-blocks.ts";
import { CLARICE_PENDING_REL } from "../scripts/lib/diaria/clarice-pending.ts";
import { STAGE_4_RULES } from "../scripts/lib/invariant-checks/stage-4.ts";
import type { RunLogEvent } from "../scripts/lib/run-log.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

describe("#15209: exit do --preset dedup", () => {
  const warning = { severity: "warning" as const };
  const error = { severity: "error" as const };

  it("toda regra do preset existe no Stage 4", () => {
    for (const id of DEDUP_PRESET_RULES) {
      const rule = STAGE_4_RULES.find((r) => r.id === id);
      assert.ok(rule, `${id} fora do Stage 4`);
    }
  });

  it("preset: achado warning sai 1, sem achado sai 0", () => {
    assert.equal(invariantExitCode([warning], { preset: true }), 1);
    assert.equal(invariantExitCode([warning, warning], { preset: true }), 1);
    assert.equal(invariantExitCode([], { preset: true }), 0);
  });

  it("fora do preset: warning sai 0, error sai 1 (contrato do sentinel intacto)", () => {
    assert.equal(invariantExitCode([warning]), 0);
    assert.equal(invariantExitCode([warning, error]), 1);
    assert.equal(invariantExitCode([]), 0);
  });

  it("#15248: `passed` do JSON acompanha o exit", () => {
    const src = readFileSync(resolve(ROOT, "scripts/check-invariants.ts"), "utf8");
    assert.match(src, /const passed = invariantExitCode\(violations, \{ preset: preset !== undefined \}\) === 0;/);
  });

  it("o CLI usa o exit do preset", () => {
    const src = readFileSync(resolve(ROOT, "scripts/check-invariants.ts"), "utf8");
    assert.match(src, /process\.exit\(invariantExitCode\(violations, \{ preset: preset !== undefined \}\)\)/);
  });

  it("gate e cartão: exit 1 = achado em violations[], 2 = falha do comando", () => {
    const gate = readFileSync(resolve(ROOT, ".claude/agents/orchestrator-stage-4-gate.md"), "utf8");
    const recipes = readFileSync(resolve(ROOT, "context/stage-4-gate-receitas.md"), "utf8");
    assert.match(gate, /--preset dedup[^\n]*exit 1 = achado \(`violations\[\]`[^\n]*2 = falha do comando/);
    assert.match(recipes, /--preset dedup[^\n]*exit 1 = achado em `violations\[\]`, 2 = falha/);
  });
});

function tmpEdition(): string {
  const root = mkdtempSync(join(tmpdir(), "clarice-sentinel-15170-"));
  const dir = join(root, "data", "editions", "261210");
  mkdirSync(join(dir, "_internal"), { recursive: true });
  writeFileSync(join(dir, "02-reviewed.md"), "# edição\n");
  writeFileSync(join(dir, "03-social.md"), "# Social\n\n## d1\nPost.\n");
  writeFileSync(join(dir, "_internal", "newsletter-consensus-gate.md"), "## Assuntos\n| A |\n");
  writeFileSync(join(dir, "_internal", "newsletter-intake-gate-block.md"), "## Intake\nTabela\n");
  return dir;
}

function markPending(dir: string): void {
  writeFileSync(
    join(dir, CLARICE_PENDING_REL),
    JSON.stringify({ reason: "clarice_unavailable", skipped_at: "2026-12-10T01:00:00.000Z", source: "_internal/02-pre-clarice.md", edition: "261210" }),
  );
}

const cleanup = (dir: string) => rmSync(resolve(dir, "..", "..", ".."), { recursive: true, force: true });

describe("#15170: sentinel do Stage 4 grava o aviso da Clarice que ninguém gravou", () => {
  it("--no-gates sem o record: o sentinel grava o warn via sentinel, imprime o banner e marca", () => {
    const dir = tmpEdition();
    try {
      markPending(dir);
      const logs: RunLogEvent[] = [];
      const out: string[] = [];
      const outcome = warnClariceOnStage4Sentinel(dir, "261210", { log: (e) => logs.push(e), out: (s) => out.push(s) });
      assert.equal(outcome, "recorded");
      assert.equal(logs.length, 1);
      assert.equal(logs[0].level, "warn");
      assert.equal(logs[0].edition, "261210");
      assert.match(logs[0].message, /^gate_clarice_unavailable: gate aprovado via sentinel/);
      assert.equal((logs[0].details as { via: string }).via, "sentinel");
      assert.ok(out.join("\n").includes(CLARICE_BANNER_TITLE), "banner impresso");
      assert.ok(existsSync(join(dir, CLARICE_GATE_WARNED_REL)), "marcador gravado");

      // Segunda escrita do sentinel (resume): não duplica o warn.
      const again: RunLogEvent[] = [];
      assert.equal(warnClariceOnStage4Sentinel(dir, "261210", { log: (e) => again.push(e), out: () => {} }), "already-warned");
      assert.equal(again.length, 0);
    } finally {
      cleanup(dir);
    }
  });

  it("#15248: pendência nova depois do aviso volta a ser registrada", () => {
    const dir = tmpEdition();
    try {
      const logs: RunLogEvent[] = [];
      writeFileSync(join(dir, CLARICE_GATE_WARNED_REL), JSON.stringify({ via: "check", pending: [] }));
      markPending(dir);
      assert.equal(ensureClariceGateWarnedOnSentinel(dir, { log: (e) => logs.push(e) }).outcome, "recorded");
      assert.deepEqual(JSON.parse(readFileSync(join(dir, CLARICE_GATE_WARNED_REL), "utf8")).pending, ["clarice-pending"]);
      assert.equal(ensureClariceGateWarnedOnSentinel(dir, { log: (e) => logs.push(e) }).outcome, "already-warned");
      assert.equal(logs.length, 1);
    } finally {
      cleanup(dir);
    }
  });

  it("record --via auto_approve já rodou: o sentinel não grava de novo", () => {
    const dir = tmpEdition();
    try {
      markPending(dir);
      const logs: RunLogEvent[] = [];
      recordClariceGateUnavailable(dir, "auto_approve", { log: (e) => logs.push(e) });
      assert.equal(logs.length, 1);
      assert.equal(JSON.parse(readFileSync(join(dir, CLARICE_GATE_WARNED_REL), "utf8")).via, "auto_approve");
      assert.equal(ensureClariceGateWarnedOnSentinel(dir, { log: (e) => logs.push(e) }).outcome, "already-warned");
      assert.equal(logs.length, 1);
    } finally {
      cleanup(dir);
    }
  });

  it("gate interativo (check da apresentação gravou): o sentinel não grava de novo", () => {
    const dir = tmpEdition();
    try {
      markPending(dir);
      const logs: RunLogEvent[] = [];
      checkGatePresentation(dir, "resumo sem banner", { log: (e) => logs.push(e) });
      const before = logs.filter((e) => e.message.startsWith("gate_clarice_unavailable")).length;
      assert.equal(before, 1);
      assert.equal(JSON.parse(readFileSync(join(dir, CLARICE_GATE_WARNED_REL), "utf8")).via, "check");
      assert.equal(ensureClariceGateWarnedOnSentinel(dir, { log: (e) => logs.push(e) }).outcome, "already-warned");
      assert.equal(logs.filter((e) => e.message.startsWith("gate_clarice_unavailable")).length, 1);
    } finally {
      cleanup(dir);
    }
  });

  it("Clarice em dia: nada gravado, nada impresso, sem marcador", () => {
    const dir = tmpEdition();
    try {
      const logs: RunLogEvent[] = [];
      const out: string[] = [];
      assert.equal(warnClariceOnStage4Sentinel(dir, "261210", { log: (e) => logs.push(e), out: (s) => out.push(s) }), "clean");
      assert.equal(logs.length, 0);
      assert.equal(out.length, 0);
      assert.ok(!existsSync(join(dir, CLARICE_GATE_WARNED_REL)));
    } finally {
      cleanup(dir);
    }
  });

  it("fora do layout da diária (sem 02-reviewed.md): skipped", () => {
    const dir = tmpEdition();
    try {
      markPending(dir);
      rmSync(join(dir, "02-reviewed.md"));
      const logs: RunLogEvent[] = [];
      assert.equal(ensureClariceGateWarnedOnSentinel(dir, { log: (e) => logs.push(e) }).outcome, "skipped");
      assert.equal(logs.length, 0);
    } finally {
      cleanup(dir);
    }
  });

  it("falha do log não derruba o sentinel (log-failed, sem marcador)", () => {
    const dir = tmpEdition();
    try {
      markPending(dir);
      const r = ensureClariceGateWarnedOnSentinel(dir, { log: () => { throw new Error("EBUSY"); } });
      assert.equal(r.outcome, "log-failed");
      assert.ok(!existsSync(join(dir, CLARICE_GATE_WARNED_REL)), "sem marcador, o próximo write tenta de novo");
    } finally {
      cleanup(dir);
    }
  });

  it("o write do sentinel chama a rede no step 4", () => {
    const src = readFileSync(resolve(ROOT, "scripts/pipeline-sentinel.ts"), "utf8");
    assert.match(src, /if \(step === 4\) warnClariceOnStage4Sentinel\(editionDir, args\.edition\);/);
  });
});
