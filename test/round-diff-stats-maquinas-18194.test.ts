/**
 * test/round-diff-stats-maquinas-18194.test.ts (#18194)
 *
 * Regressão: o run-log não sincroniza entre máquinas, e cada uma avaliava o
 * alarme com as próprias rodadas sobre um estado compartilhado.
 */
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { DATA_LOCAL_ONLY_PATTERNS } from "../scripts/lib/data-sync-exclusions.ts";
import type { RoundDiffStatsRecord, RoundSessionKind } from "../scripts/lib/round-diff-stats.ts";
import {
  appendSharedRoundDiffStats,
  readSharedRoundDiffStats,
  SHARED_ROUND_DIFF_STATS_DIR,
  sharedRoundDiffStatsPath,
} from "../scripts/lib/round-diff-stats-store.ts";
import {
  formatIncompleteSeriesWarning,
  planCheckAlarm,
  readAllRoundDiffStatsRecords,
} from "../scripts/round-diff-stats-report.ts";

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function machine(): string {
  const dir = mkdtempSync(join(tmpdir(), "rds-18194-"));
  roots.push(dir);
  mkdirSync(join(dir, "data"));
  return dir;
}

function rec(
  sessionKind: RoundSessionKind,
  base: string,
  added: number,
  removed: number,
  capturedAt: string,
): RoundDiffStatsRecord {
  return { sessionKind, base, head: `${base}-h`, files: 1, added, removed, ratio: added / removed, net: added - removed, capturedAt };
}

function writeRunLog(root: string, records: RoundDiffStatsRecord[]): void {
  writeFileSync(
    join(root, "data", "run-log.jsonl"),
    records.map((r) => JSON.stringify({ message: "round_diff_stats", details: r })).join("\n") + "\n",
  );
}

/** Simula o sync: só `data/round-diff-stats/` atravessa (o run-log não). */
function sync(a: string, b: string): void {
  cpSync(join(a, SHARED_ROUND_DIFF_STATS_DIR), join(b, SHARED_ROUND_DIFF_STATS_DIR), { recursive: true });
  cpSync(join(b, SHARED_ROUND_DIFF_STATS_DIR), join(a, SHARED_ROUND_DIFF_STATS_DIR), { recursive: true });
}

const AFTER = new Date("2027-01-20T12:00:00Z");

describe("round_diff_stats entre máquinas (#18194)", () => {
  it("duas fontes: mesmo veredito e mesma série nas duas máquinas", () => {
    const zen = machine();
    const server = machine();
    // Sozinho, o Zen alarma (20:1) e o 300 não (1:1); juntos dão 420:120.
    const dev = rec("develop", "aaa", 400, 20, "2027-01-18T10:00:00Z");
    const night = rec("overnight", "bbb", 100, 100, "2027-01-19T10:00:00Z");
    writeRunLog(zen, [dev]);
    writeRunLog(server, [night]);
    appendSharedRoundDiffStats(dev, null, zen, "Zen");
    appendSharedRoundDiffStats(night, null, server, "300");
    sync(zen, server);

    const a = planCheckAlarm(readSharedRoundDiffStats(zen), AFTER);
    const b = planCheckAlarm(readSharedRoundDiffStats(server), AFTER);
    assert.deepEqual(a, b);
    assert.deepEqual(a.pending, []);
    assert.match(a.message, /n=2/);
    assert.deepEqual(readAllRoundDiffStatsRecords(zen), readAllRoundDiffStatsRecords(server));
    assert.equal(readAllRoundDiffStatsRecords(zen).length, 2);
  });

  it("medição que está no run-log e no arquivo compartilhado conta uma vez", () => {
    const root = machine();
    const old = rec("develop", "ccc", 50, 5, "2026-12-30T10:00:00Z");
    const now = rec("develop", "ddd", 60, 6, "2027-01-19T10:00:00Z");
    writeRunLog(root, [old, now]);
    // 1ª gravação semeia o histórico local, sem duplicar a medição corrente.
    appendSharedRoundDiffStats(now, null, root, "zen");
    const lines = readFileSync(sharedRoundDiffStatsPath(root, "zen"), "utf8").trim().split("\n");
    assert.equal(lines.length, 2);
    assert.equal(readAllRoundDiffStatsRecords(root).length, 2);

    appendSharedRoundDiffStats(rec("develop", "eee", 1, 1, "2027-01-19T11:00:00Z"), null, root, "zen");
    assert.equal(readSharedRoundDiffStats(root).records.length, 3);
  });

  it("sem ownShas, mesma base em máquinas diferentes são duas rodadas", () => {
    const zen = machine();
    const server = machine();
    const a = rec("interactive", "fff", 10, 1, "2027-01-18T10:00:00Z");
    const b = rec("interactive", "fff", 30, 3, "2027-01-19T10:00:00Z");
    writeRunLog(zen, [a]);
    writeRunLog(server, [b]);
    appendSharedRoundDiffStats(a, null, zen, "Zen");
    appendSharedRoundDiffStats(b, null, server, "300");
    sync(zen, server);

    assert.deepEqual(readAllRoundDiffStatsRecords(zen), [a, b]);
    assert.deepEqual(readAllRoundDiffStatsRecords(server), [a, b]);
    assert.match(planCheckAlarm(readSharedRoundDiffStats(zen), AFTER).message, /n=2/);
  });

  it("arquivo ilegível gera aviso de série incompleta", () => {
    const root = machine();
    mkdirSync(join(root, SHARED_ROUND_DIFF_STATS_DIR, "x.jsonl"), { recursive: true });
    const warning = formatIncompleteSeriesWarning(readSharedRoundDiffStats(root).errors);
    assert.match(warning ?? "", /série incompleta.*x\.jsonl/);
    assert.equal(formatIncompleteSeriesWarning([]), null);
  });

  it("na transição não abre nem fecha issue, em nenhuma máquina", () => {
    const shared = { records: [rec("develop", "aaa", 400, 20, "2027-01-03T10:00:00Z")], errors: [] };
    const plan = planCheckAlarm(shared, new Date("2027-01-08T00:00:00Z"));
    assert.equal(plan.pending, null);
    assert.match(plan.message, /suspenso até 2027-01-09/);
  });

  it("série ilegível não reconcilia; série alarmante reconcilia com finding", () => {
    const records = [rec("develop", "aaa", 400, 20, "2027-01-19T10:00:00Z")];
    assert.equal(planCheckAlarm({ records, errors: ["x: EACCES"] }, AFTER).pending, null);
    assert.equal(planCheckAlarm({ records, errors: [] }, AFTER).pending?.length, 1);
  });

  it("o arquivo compartilhado não casa com os padrões que ficam fora do sync", () => {
    const root = machine();
    const path = relative(root, sharedRoundDiffStatsPath(root, "300"));
    const name = path.split(/[\\/]/).pop()!;
    for (const p of DATA_LOCAL_ONLY_PATTERNS) {
      const re = new RegExp(`^${p.replace(/\./g, "\\.").replace(/\*/g, ".*")}$`);
      assert.doesNotMatch(name, re, p);
    }
  });
});
