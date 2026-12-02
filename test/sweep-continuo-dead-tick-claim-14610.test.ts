/**
 * test/sweep-continuo-dead-tick-claim-14610.test.ts (#14610)
 *
 * Recorrência da #8842: o tick `hermes-cron-5d791ef6fc2c-20261201T110333Z`
 * reivindicou a #14543 às 11:06Z, morreu no provider (`## Error`, modelo
 * retirado do OpenRouter) e o último heartbeat ficou em 11:21Z. A sessão não
 * tinha `end`, o sweep não a encerrava por ter claim (critério 3) e o
 * registry só solta claim de `continuo` depois de 24h (#7227). O
 * `claim-issue` do overnight foi recusado a noite inteira.
 *
 * Fix: tick com prova de morte (run do cron com `## Error`) e heartbeat
 * parado há mais de 90min é encerrado mesmo com claim. Sem a prova de morte,
 * ou com heartbeat recente, nada muda: a claim de sessão possivelmente viva
 * segue protegida.
 *
 * repoRoot e diretório do cron temporários: nunca o `data/sessions/` real.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEAD_TICK_CLAIM_RELEASE_MIN_AGE_MS,
  planContinuoOrphanSweep,
  readDeadTickSessionIds,
  sweepContinuoOrphanSessions,
} from "../scripts/sweep-continuo-orphan-sessions.ts";
import { isIssueClaimedByOther, SOFT_STALE_MS, type SessionRecord } from "../scripts/lib/session-registry.ts";

const JOB = "5d791ef6fc2c";
const TAG = "300";
const DEAD = `hermes-cron-${JOB}-20261201T110333Z`;
const CURRENT = `hermes-cron-${JOB}-20261201T194500Z`;
const OVERNIGHT = "9ae987d8-e01c-4209-be01-12a4d5d610f4";
// Hora em que o overnight tentou o `claim-issue` (8,7h depois do claim).
const NOW = Date.parse("2026-12-01T19:50:00Z");

/** Registro real do 300 (data/sessions/continuo-300-…T110333Z.json). */
function deadRecord(over: Partial<SessionRecord> = {}): SessionRecord {
  return {
    kind: "continuo",
    machineTag: TAG,
    sessionId: DEAD,
    startedAt: "2026-12-01T11:03:34.618Z",
    lastHeartbeat: "2026-12-01T11:21:45.031Z",
    claimed_issues: [14543],
    attended: false,
    claimed_issues_at: { "14543": "2026-12-01T11:06:13.640Z" },
    claimed_issues_ever: [14543],
    ...over,
  } as SessionRecord;
}

/** Output do cron do run morto, no formato real do Hermes. */
function cronOutput(sessionId: string, tail: string): string {
  return (
    "# Cron Job: Diária Contínuo\n\n## Prompt\n\n(skill)\n\n## Script Output\n" +
    "The following data was collected by a pre-run script.\n\n```\n" + sessionId + "\n```\n\nExecute um ciclo...\n\n" + tail
  );
}
const ERROR_TAIL =
  "## Error\n\n```\nRuntimeError: HTTP 404: dots-studio/dots-3-note-preview:free is no longer available on OpenRouter\n```\n";

describe("#14610 — tick morto com claim: sweep solta depois de 90min sem heartbeat", () => {
  let root: string;
  let cronDir: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "sweep-14610-"));
    mkdirSync(join(root, "data", "sessions"), { recursive: true });
    cronDir = mkdtempSync(join(tmpdir(), "sweep-14610-cron-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(cronDir, { recursive: true, force: true });
  });

  function write(r: SessionRecord): void {
    writeFileSync(join(root, "data", "sessions", `continuo-${r.machineTag}-${r.sessionId}.json`), JSON.stringify(r), "utf8");
  }

  it("cenário da issue: o sweep do tick seguinte encerra o tick morto e a issue fica livre para o claim-issue", () => {
    write(deadRecord());
    writeFileSync(join(cronDir, "2026-12-01_08-19-59.md"), cronOutput(DEAD, ERROR_TAIL), "utf8");
    assert.equal(isIssueClaimedByOther(root, 14543, OVERNIGHT, NOW)?.sessionId, DEAD, "pré-condição: claim recusa o overnight");

    const r = sweepContinuoOrphanSessions(root, {
      jobId: JOB,
      excludeSessionId: CURRENT,
      deadTickSessionIds: readDeadTickSessionIds(cronDir, JOB),
      localTag: TAG,
      now: NOW,
    });
    assert.deepEqual(r.ended, [DEAD]);
    assert.match(r.plan[0]!.reason, /#14543/);
    assert.equal(isIssueClaimedByOther(root, 14543, OVERNIGHT, NOW), null);
  });

  it("sem prova de morte (run sem ## Error), mesmo com 8,7h de silêncio, a claim fica (24h, #7227)", () => {
    write(deadRecord());
    writeFileSync(join(cronDir, "2026-12-01_08-19-59.md"), cronOutput(DEAD, "## Response\n\nTick ok.\n"), "utf8");
    const r = sweepContinuoOrphanSessions(root, {
      jobId: JOB,
      excludeSessionId: CURRENT,
      deadTickSessionIds: readDeadTickSessionIds(cronDir, JOB),
      localTag: TAG,
      now: NOW,
    });
    assert.deepEqual(r.ended, []);
    assert.equal(isIssueClaimedByOther(root, 14543, OVERNIGHT, NOW)?.sessionId, DEAD);
  });

  it("run com ## Error mas heartbeat dentro dos 90min: mantém (pode haver processo vivo)", () => {
    const fresh = new Date(NOW - DEAD_TICK_CLAIM_RELEASE_MIN_AGE_MS + 60_000).toISOString();
    const [c] = planContinuoOrphanSweep([deadRecord({ lastHeartbeat: fresh })], {
      jobId: JOB,
      localTag: TAG,
      now: NOW,
      excludeSessionId: CURRENT,
      deadTickSessionIds: new Set([DEAD]),
    });
    assert.equal(c!.action, "keep");
  });

  it("tick morto de outra máquina ou o tick corrente nunca são encerrados, mesmo com ## Error", () => {
    const r = planContinuoOrphanSweep(
      [deadRecord({ machineTag: "neo" }), deadRecord({ sessionId: CURRENT })],
      { jobId: JOB, localTag: TAG, now: NOW, excludeSessionId: CURRENT, deadTickSessionIds: new Set([DEAD, CURRENT]) },
    );
    assert.deepEqual(r.map((c) => c.action), ["keep", "keep"]);
  });

  it("o limiar é o SOFT_STALE_MS do registry", () => {
    assert.equal(DEAD_TICK_CLAIM_RELEASE_MIN_AGE_MS, SOFT_STALE_MS);
  });
});
