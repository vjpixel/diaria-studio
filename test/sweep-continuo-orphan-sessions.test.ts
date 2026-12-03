import { sessionLifecycleLogPath as localLifecyclePath } from "../scripts/lib/session-registry.ts";
/**
 * test/sweep-continuo-orphan-sessions.test.ts (#10002)
 *
 * Regressão: ticks do contínuo que morrem cedo deixam
 * `data/sessions/continuo-*.json` sem encerrar (35 arquivos em 10/10/2026).
 * O sweep encerra só os seguros — e os casos "mantém" são o que impede a
 * limpeza de derrubar uma sessão viva ou soltar uma claim.
 *
 * Usa um repoRoot temporário: nunca toca o `data/sessions/` real (junction
 * OneDrive compartilhada entre máquinas).
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ORPHAN_SWEEP_MIN_AGE_MS,
  planContinuoOrphanSweep,
  readDeadTickSessionIds,
  sweepContinuoOrphanSessions,
} from "../scripts/sweep-continuo-orphan-sessions.ts";
import { parseSessionLifecycleLog, summarizeSessionLifecycle } from "../scripts/lib/session-lifecycle-report.ts";
import { SOFT_STALE_MS, type SessionRecord } from "../scripts/lib/session-registry.ts";

const JOB = "5d791ef6fc2c";
const TAG = "300";
const NOW = Date.parse("2026-10-10T12:00:00.000Z");
const OLD = new Date(NOW - ORPHAN_SWEEP_MIN_AGE_MS - 60_000).toISOString();
// #10017: "stale" pro registry (passou de SOFT_STALE_MS) mas ainda dentro do
// corte do sweep — o tick vivo em review/CI/merge, que não renova heartbeat.
const STALE_BUT_ALIVE = new Date(NOW - SOFT_STALE_MS - 30 * 60_000).toISOString();
const FRESH = new Date(NOW - 10 * 60_000).toISOString();

function rec(id: string, over: Partial<SessionRecord> = {}): SessionRecord {
  return {
    kind: "continuo",
    machineTag: TAG,
    sessionId: `hermes-cron-${JOB}-${id}`,
    startedAt: OLD,
    lastHeartbeat: OLD,
    claimed_issues: [],
    ...over,
  } as SessionRecord;
}

const opts = { jobId: JOB, localTag: TAG, now: NOW, excludeSessionId: `hermes-cron-${JOB}-atual` };

describe("planContinuoOrphanSweep (#10002)", () => {
  it("tick velho sem claims e sem end → encerra (o caso da issue)", () => {
    const [c] = planContinuoOrphanSweep([rec("t1")], opts);
    assert.equal(c!.action, "end");
  });

  it("sessão do tick corrente nunca é encerrada", () => {
    const [c] = planContinuoOrphanSweep([rec("atual")], opts);
    assert.equal(c!.action, "keep");
  });

  it("com claimed_issues → mantém (encerrar soltaria a claim)", () => {
    const [c] = planContinuoOrphanSweep([rec("t2", { claimed_issues: [9912] })], opts);
    assert.equal(c!.action, "keep");
    assert.match(c!.reason, /#9912/);
  });

  it("heartbeat recente → mantém (tick possivelmente vivo)", () => {
    const [c] = planContinuoOrphanSweep([rec("t3", { lastHeartbeat: FRESH })], opts);
    assert.equal(c!.action, "keep");
  });

  it("heartbeat além de SOFT_STALE_MS (90min) mas aquém do corte do sweep → mantém (#10017)", () => {
    // Antes do fix o corte ERA o SOFT_STALE_MS: um tick vivo em review/CI/merge
    // (sem renovar heartbeat, sem claims naquele instante) era varrido pelo
    // tick seguinte do mesmo job.
    const [c] = planContinuoOrphanSweep(
      [rec("t3b", { startedAt: STALE_BUT_ALIVE, lastHeartbeat: STALE_BUT_ALIVE })],
      opts,
    );
    assert.equal(c!.action, "keep");
    assert.match(c!.reason, /heartbeat recente/);
  });

  it("corte do sweep é estritamente maior que SOFT_STALE_MS (#10017)", () => {
    assert.ok(ORPHAN_SWEEP_MIN_AGE_MS > SOFT_STALE_MS);
  });

  it("outra máquina → mantém", () => {
    const [c] = planContinuoOrphanSweep([rec("t4", { machineTag: "neo" })], opts);
    assert.equal(c!.action, "keep");
  });

  it("timestamp ilegível ou no futuro → mantém", () => {
    const r = planContinuoOrphanSweep(
      [
        rec("t5", { lastHeartbeat: "lixo", startedAt: "lixo" }),
        rec("t6", { lastHeartbeat: new Date(NOW + 3_600_000).toISOString() }),
      ],
      opts,
    );
    assert.deepEqual(r.map((c) => c.action), ["keep", "keep"]);
  });

  it("outro job, outro kind ou sessionId sem o prefixo do cron → nem entra no plano", () => {
    const r = planContinuoOrphanSweep(
      [
        rec("x", { sessionId: "hermes-cron-outrojob-x" }),
        rec("y", { kind: "overnight" } as Partial<SessionRecord>),
        rec("z", { sessionId: "continuo-manual-123" }),
      ],
      opts,
    );
    assert.deepEqual(r, []);
  });
});

describe("sweepContinuoOrphanSessions — I/O num repo temporário (#10002)", () => {
  let root: string;
  before(() => {
    root = mkdtempSync(join(tmpdir(), "sweep-continuo-"));
    mkdirSync(join(root, "data", "sessions"), { recursive: true });
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  function write(r: SessionRecord): string {
    const p = join(root, "data", "sessions", `continuo-${r.machineTag}-${r.sessionId}.json`);
    writeFileSync(p, JSON.stringify(r), "utf8");
    return p;
  }

  it("encerra só o órfão; vivo, com claim, atual e ilegível ficam", () => {
    const orphan = write(rec("orfao"));
    const live = write(rec("vivo", { lastHeartbeat: FRESH }));
    const claimed = write(rec("claim", { claimed_issues: [1] }));
    const current = write(rec("atual"));
    const broken = join(root, "data", "sessions", `continuo-${TAG}-hermes-cron-${JOB}-quebrado.json`);
    writeFileSync(broken, "{ não é json", "utf8");

    const r = sweepContinuoOrphanSessions(root, { ...opts });
    assert.deepEqual(r.ended, [`hermes-cron-${JOB}-orfao`]);
    assert.deepEqual(r.errors, []);
    assert.equal(existsSync(orphan), false);
    for (const p of [live, claimed, current, broken]) assert.equal(existsSync(p), true, p);
  });

  it("dry-run não remove nada", () => {
    const p = write(rec("dry"));
    const r = sweepContinuoOrphanSessions(root, { ...opts, dryRun: true });
    assert.ok(r.plan.some((c) => c.action === "end" && c.sessionId.endsWith("-dry")));
    assert.deepEqual(r.ended, []);
    assert.equal(existsSync(p), true);
  });

  // #10015: o registry trata as claims de uma sessão como a UNIÃO do arquivo
  // real com as cópias `-safeBackup-` (#6623). Antes do fix o sweep olhava só
  // o real, encerrava a sessão e `endSession` carimbava `endedAt` no backup —
  // soltando a claim que o registry ainda mantinha.
  function writeBackup(realPath: string, r: SessionRecord, n = "0001"): string {
    const p = realPath.replace(/\.json$/, `-${TAG}-safeBackup-${n}.json`);
    writeFileSync(p, JSON.stringify(r), "utf8");
    return p;
  }

  it("real com claimed_issues [] + backup com [N] e heartbeat velho → NÃO encerra (#10015)", () => {
    const real = write(rec("bkclaim"));
    const backup = writeBackup(real, rec("bkclaim", { claimed_issues: [4242] }));
    const r = sweepContinuoOrphanSessions(root, { ...opts });
    const c = r.plan.find((x) => x.sessionId.endsWith("-bkclaim"));
    assert.equal(c?.action, "keep");
    assert.match(c!.reason, /#4242/);
    assert.ok(!r.ended.some((id) => id.endsWith("-bkclaim")));
    assert.equal(existsSync(real), true);
    assert.equal(existsSync(backup), true);
  });

  it("real e backup sem claims, heartbeat velho → continua encerrando (#10015)", () => {
    const real = write(rec("bkvazio"));
    writeBackup(real, rec("bkvazio"));
    const r = sweepContinuoOrphanSessions(root, { ...opts });
    assert.ok(r.ended.includes(`hermes-cron-${JOB}-bkvazio`));
    assert.equal(existsSync(real), false);
  });

  it("heartbeat recente só no backup (real velho) → mantém (#10015/#10020)", () => {
    const real = write(rec("bkfresh"));
    writeBackup(real, rec("bkfresh", { lastHeartbeat: FRESH }));
    const r = sweepContinuoOrphanSessions(root, { ...opts });
    const c = r.plan.find((x) => x.sessionId.endsWith("-bkfresh"));
    assert.equal(c?.action, "keep");
    assert.ok(!r.ended.some((id) => id.endsWith("-bkfresh")));
    assert.equal(existsSync(real), true);
  });

  it("encerramento grava \"swept-without-end\" no lifecycle, nunca \"ended\" (#10020)", () => {
    const logPath = localLifecyclePath(root);
    rmSync(logPath, { force: true });
    write(rec("lifecycle"));
    const r = sweepContinuoOrphanSessions(root, { ...opts });
    assert.ok(r.ended.includes(`hermes-cron-${JOB}-lifecycle`));
    const events = parseSessionLifecycleLog(readFileSync(logPath, "utf8")).filter((e) =>
      e.sessionId.endsWith("-lifecycle"),
    );
    assert.equal(events.length, 1);
    assert.equal(events[0]!.event, "swept-without-end");
    assert.equal(events[0]!.kind, "continuo");
    // E o relatório conta como "sem end", não como fim limpo.
    const summary = summarizeSessionLifecycle(events);
    assert.equal(summary.endedCount, 0);
    assert.equal(summary.sweptWithoutEndCount, 1);
    assert.equal(summary.gcRemovedWithoutEndRatio, 1);
  });

  it("data/sessions ausente → nada a fazer, sem lançar", () => {
    const empty = mkdtempSync(join(tmpdir(), "sweep-continuo-vazio-"));
    try {
      const r = sweepContinuoOrphanSessions(empty, { ...opts });
      assert.deepEqual(r.ended, []);
      assert.equal(readdirSync(empty).length, 0);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});

// #10064: tick que morre no provider antes do relatório deixa a sessão
// registrada pelo pre-run viva, com heartbeat recente — o corte de 6h só a
// pegava horas depois, e nesse meio-tempo o detector de fabricação a
// correlacionava contra o relatório velho (report_freshness da #9939).
// Fixture com o formato REAL do output do cron do Hermes no `300`.
const CRON_HEAD =
  "# Cron Job: Diária Contínuo — fila técnica\n\n**Job ID:** 5d791ef6fc2c\n\n" +
  "## Prompt\n\n(skill — inclusive um heading falso:)\n## Error\n\n";
function cronOutput(sessionId: string, tail: string): string {
  return (
    `${CRON_HEAD}## Script Output\nThe following data was collected by a pre-run script.\n\n` +
    "```\n" + sessionId + "\n```\n\nExecute um ciclo...\n\n" + tail
  );
}
const KEY_LIMIT_TAIL =
  "## Error\n\n```\nRuntimeError: HTTP 403: Key limit exceeded (daily limit). Manage it using https://openrouter.ai/x\n```\n";

describe("tick morto no provider: sweep encerra na hora (#10064)", () => {
  const DEAD = `hermes-cron-${JOB}-20261010T104025Z`;
  const OK = `hermes-cron-${JOB}-20261011T043000Z`;
  let dir: string;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "sweep-cron-output-"));
    writeFileSync(join(dir, "2026-10-10_07-40-30.md"), cronOutput(DEAD, KEY_LIMIT_TAIL), "utf8");
    writeFileSync(join(dir, "2026-10-11_01-30-50.md"), cronOutput(OK, "## Response\n\nTick concluído.\n"), "utf8");
    writeFileSync(join(dir, "sem-script-output.md"), `${CRON_HEAD}nada\n`, "utf8");
    writeFileSync(join(dir, "nao-md.txt"), cronOutput(`hermes-cron-${JOB}-20261010T000000Z`, KEY_LIMIT_TAIL), "utf8");
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  it("readDeadTickSessionIds pega só o run com ## Error depois do Script Output", () => {
    assert.deepEqual([...readDeadTickSessionIds(dir, JOB)], [DEAD]);
  });

  it("heading '## Error' dentro do prompt (skill) não conta como erro do run", () => {
    assert.ok(!readDeadTickSessionIds(dir, JOB).has(OK));
  });

  it("diretório ausente → conjunto vazio, sem lançar", () => {
    assert.equal(readDeadTickSessionIds(join(dir, "nao-existe"), JOB).size, 0);
  });

  it("sessão de tick morto com heartbeat RECENTE → encerra (antes: esperava 6h)", () => {
    const dead = rec("20261010T104025Z", { startedAt: FRESH, lastHeartbeat: FRESH });
    const [semSinal] = planContinuoOrphanSweep([dead], opts);
    assert.equal(semSinal!.action, "keep");
    const [c] = planContinuoOrphanSweep([dead], { ...opts, deadTickSessionIds: readDeadTickSessionIds(dir, JOB) });
    assert.equal(c!.action, "end");
    assert.match(c!.reason, /## Error/);
  });

  it("tick morto mas com claimed_issues, de outra máquina ou é o atual → mantém", () => {
    const dead = new Set([`hermes-cron-${JOB}-a`, `hermes-cron-${JOB}-b`, `hermes-cron-${JOB}-atual`]);
    const r = planContinuoOrphanSweep(
      [
        rec("a", { lastHeartbeat: FRESH, claimed_issues: [10064] }),
        rec("b", { lastHeartbeat: FRESH, machineTag: "neo" }),
        rec("atual", { lastHeartbeat: FRESH }),
      ],
      { ...opts, deadTickSessionIds: dead },
    );
    assert.deepEqual(r.map((c) => c.action), ["keep", "keep", "keep"]);
  });

  it("run que terminou com ## Response (tick normal) não vira candidato", () => {
    const [c] = planContinuoOrphanSweep([rec("20261011T043000Z", { lastHeartbeat: FRESH })], {
      ...opts,
      deadTickSessionIds: readDeadTickSessionIds(dir, JOB),
    });
    assert.equal(c!.action, "keep");
  });
});
