/** #16392 — retenção dos logs locais e máscara nos scripts que imprimiam e-mail. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOG_RETENTION_DAYS, trimTaskLog } from "../scripts/lib/log-retention.ts";
import { pruneLogs } from "../scripts/prune-logs.ts";
import { SCHEDULED_TASKS } from "../scripts/lib/scheduled-tasks.ts";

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

  it("#16887: retenção de 90 dias, lida por pruneLogs", () => {
    assert.equal(LOG_RETENTION_DAYS, 90);
    const root = mkdtempSync(join(tmpdir(), "prune-logs-90-"));
    try {
      const log = join(root, ".x.log");
      const d100 = run(new Date(NOW - 100 * 86_400_000).toISOString(), "vencida");
      const d80 = run(new Date(NOW - 80 * 86_400_000).toISOString(), "dentro");
      writeFileSync(log, d100 + d80);
      pruneLogs(root, { apply: true, nowMs: NOW, logPaths: [".x.log"] });
      assert.equal(readFileSync(log, "utf8"), d80);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("#16887: só a Diaria-Gc-Data-Dir-Weekly roda a poda, semanal e com --apply", () => {
    const found = SCHEDULED_TASKS.flatMap((t) =>
      t.steps.filter((s) => s.script === "scripts/prune-logs.ts").map((s) => ({ t, s })),
    );
    assert.deepEqual(found.map((f) => f.t.name), ["Diaria-Gc-Data-Dir-Weekly"]);
    const [{ t, s }] = found;
    assert.equal(t.schedule.kind, "weekly");
    assert.notEqual(t.enabled, false);
    assert.deepEqual(s.args, ["--apply"]);
    assert.notEqual(s.bestEffort, true);
  });
});
