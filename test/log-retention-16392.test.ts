/** #16392 — retenção dos logs locais e máscara nos scripts que imprimiam e-mail. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trimTaskLog } from "../scripts/lib/log-retention.ts";
import { pruneLogs } from "../scripts/prune-logs.ts";
import { getScheduledTaskByName } from "../scripts/lib/scheduled-tasks.ts";

const NOW = Date.parse("2026-12-24T12:00:00Z");
const run = (iso: string, body: string) => `===== ${iso} - task =====\n${body}\n===== fim (ok) =====\n\n`;
const OLD = run("2026-01-01T00:00:00.000Z", "antigo");
const NEW = run("2026-12-01T00:00:00.000Z", "recente");
const cutoff = Date.parse("2026-06-27T00:00:00Z");

describe("trimTaskLog (#16392)", () => {
  it("descarta a rodada vencida e o texto anterior a ela", () => {
    assert.equal(trimTaskLog(`solto\n${OLD}${NEW}`, cutoff), NEW);
  });

  it("preserva a última rodada mesmo vencida", () => {
    const last = run("2026-02-01T00:00:00.000Z", "ultima");
    assert.equal(trimTaskLog(OLD + last, cutoff), last);
  });

  it("sem cabeçalho ou sem vencida, não mexe", () => {
    assert.equal(trimTaskLog("linha solta\n", cutoff), "linha solta\n");
    assert.equal(trimTaskLog(`solto\n${NEW}`, cutoff), `solto\n${NEW}`);
  });
});

describe("pruneLogs (#16392)", () => {
  it("só escreve com apply; apara log de task e apaga segmento vencido", () => {
    const root = mkdtempSync(join(tmpdir(), "prune-logs-"));
    try {
      mkdirSync(join(root, "x"));
      mkdirSync(join(root, "run-log-segments"));
      const log = join(root, "x", ".x.log");
      const oldSeg = join(root, "run-log-segments", "run-log.20260101T000000000Z-1.jsonl");
      const newSeg = join(root, "run-log-segments", "run-log.20261201T000000000Z-1.jsonl");
      writeFileSync(log, OLD + NEW);
      writeFileSync(oldSeg, "{}\n");
      writeFileSync(newSeg, "{}\n");
      const opts = { nowMs: NOW, logPaths: ["x/.x.log", "x/ausente.log"] };

      const dry = pruneLogs(root, { ...opts, apply: false });
      assert.equal(dry.trimmed.length, 1);
      assert.equal(readFileSync(log, "utf8"), OLD + NEW);
      assert.ok(existsSync(oldSeg));

      const res = pruneLogs(root, { ...opts, apply: true });
      assert.deepEqual(res.errors, []);
      assert.equal(readFileSync(log, "utf8"), NEW);
      assert.ok(!existsSync(oldSeg) && existsSync(newSeg));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("a task de GC semanal roda a poda", () => {
    const steps = getScheduledTaskByName("Diaria-Gc-Data-Dir-Weekly")!.steps;
    assert.ok(steps.some((s) => s.script === "scripts/prune-logs.ts" && s.args?.includes("--apply")));
  });
});
