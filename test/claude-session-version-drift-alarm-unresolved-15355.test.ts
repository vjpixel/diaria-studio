/**
 * test/claude-session-version-drift-alarm-unresolved-15355.test.ts (#15355)
 *
 * Regressão: o fechamento de issues do alarme de drift de sessão Claude
 * (#15333) usava um fingerprint que inclui `unresolved` (falha de leitura de
 * `/proc/<pid>/exe`). `closeSupersededAlarmIssues` fecha na 1ª execução que
 * não reproduz, sem streak, então:
 *  - a pid que alterna `drift` ↔ `unresolved` tinha a issue de drift fechada;
 *  - o processo que morre entre o `ps` e o `readlink` virava `N:unresolved`,
 *    abria issue e a execução seguinte fechava.
 * E a ligação em `main()` não era injetável: tirar a chamada não quebrava
 * teste nenhum. Agora `runClaudeSessionDriftAlarm(argv, deps)` é testado aqui.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  planClaudeSessionDriftClose,
  emptyClaudeSessionDriftAlarmState,
  type SessionDriftEvaluation,
  type ClaudeSessionDriftAlarmState,
  type ClaudeSessionProcess,
} from "../scripts/lib/claude-session-version-drift-alarm.ts";
import { runClaudeSessionDriftAlarm, type ClaudeSessionDriftAlarmDeps } from "../scripts/claude-session-version-drift-alarm.ts";
import { closeSupersededAlarmIssues, alarmFindingMarker, type GhRunFn } from "../scripts/lib/alarm-issues.ts";
import type { NotifyEditorFinding } from "../scripts/lib/editor-notify.ts";

const CHECK = "claude-session-version-drift-alarm";
const OLD = 100 * 3600; // 100h, acima do limiar default de 24h
const DELETED = "/tmp/npm-staging/claude (deleted)";

function ev(pid: number, status: SessionDriftEvaluation["status"]): SessionDriftEvaluation {
  return { pid, cmd: "claude", status, message: "", ageHours: 100, exeLinkTarget: status === "unresolved" ? null : "/x" };
}

function fakeGh(issues: { number: number; body: string }[]) {
  const calls: string[][] = [];
  const run: GhRunFn = (args) => {
    calls.push(args);
    if (args[1] === "list") return { status: 0, stdout: JSON.stringify(issues), stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  };
  const closed = () => calls.filter((a) => a[1] === "close").map((a) => a[2]);
  return { run, closed, calls };
}

interface Harness {
  deps: ClaudeSessionDriftAlarmDeps;
  notified: NotifyEditorFinding[];
  closeCalls: (string | null)[];
  saved: ClaudeSessionDriftAlarmState[];
  gh: ReturnType<typeof fakeGh>;
}

function harness(opts: {
  processes: ClaudeSessionProcess[];
  exe: Record<number, string | null>;
  alive?: Record<number, boolean>;
  state?: ClaudeSessionDriftAlarmState;
  openIssues?: { number: number; body: string }[];
}): Harness {
  const notified: NotifyEditorFinding[] = [];
  const closeCalls: (string | null)[] = [];
  const saved: ClaudeSessionDriftAlarmState[] = [];
  const gh = fakeGh(opts.openIssues ?? []);
  const deps: ClaudeSessionDriftAlarmDeps = {
    platform: "linux",
    listProcesses: () => opts.processes,
    readExeLink: (pid) => opts.exe[pid] ?? null,
    processExists: (pid) => opts.alive?.[pid] ?? true,
    loadState: () => opts.state ?? emptyClaudeSessionDriftAlarmState(),
    saveState: (s) => saved.push(s),
    notify: async (finding) => {
      notified.push(finding);
      return { issue: { action: "created", issueNumber: 9999 } } as Awaited<ReturnType<NonNullable<ClaudeSessionDriftAlarmDeps["notify"]>>>;
    },
    closeSuperseded: (check, fp, cwd) => {
      closeCalls.push(fp);
      return closeSupersededAlarmIssues(check, fp, cwd, gh.run);
    },
    now: () => new Date("2026-12-12T03:00:00Z"),
    cwd: "/fake",
  };
  return { deps, notified, closeCalls, saved, gh };
}

describe("planClaudeSessionDriftClose — #15355", () => {
  it("com sessão unresolved não fecha nada", () => {
    assert.deepEqual(planClaudeSessionDriftClose([ev(7, "drift"), ev(3, "unresolved")]), {
      action: "skip",
      unresolvedPids: [3],
    });
  });

  it("só drift: fecha com o fingerprint do conjunto em drift", () => {
    assert.deepEqual(planClaudeSessionDriftClose([ev(7, "drift"), ev(3, "ok")]), {
      action: "close",
      fingerprint: "7:drift",
    });
  });

  it("nada pendente: fecha todas (fingerprint null)", () => {
    assert.deepEqual(planClaudeSessionDriftClose([ev(7, "ok"), ev(3, "too-young")]), { action: "close", fingerprint: null });
    assert.deepEqual(planClaudeSessionDriftClose([]), { action: "close", fingerprint: null });
  });
});

describe("runClaudeSessionDriftAlarm — ligação do fechamento (#15355)", () => {
  it("pid que alterna drift -> unresolved não fecha a issue de drift", async () => {
    const h = harness({
      processes: [{ pid: 1914, cmd: "claude --remote-control", ageSeconds: OLD }],
      exe: { 1914: null },
      alive: { 1914: true },
      state: { lastAlarmedFingerprint: "1914:drift", lastCheckedAt: null },
      openIssues: [{ number: 14527, body: alarmFindingMarker(CHECK, "1914:drift") }],
    });
    await runClaudeSessionDriftAlarm([], h.deps);
    assert.deepEqual(h.closeCalls, [], "closeSuperseded não pode rodar com sessão unresolved");
    assert.deepEqual(h.gh.closed(), []);
  });

  it("processo que morreu entre o ps e o readlink é ignorado: sem alarme, e a issue antiga fecha", async () => {
    const h = harness({
      processes: [{ pid: 42, cmd: "claude --remote-control", ageSeconds: OLD }],
      exe: { 42: null },
      alive: { 42: false },
      openIssues: [{ number: 13973, body: alarmFindingMarker(CHECK, "10:drift") }],
    });
    await runClaudeSessionDriftAlarm([], h.deps);
    assert.deepEqual(h.notified, [], "processo morto não vira 42:unresolved");
    assert.deepEqual(h.closeCalls, [null]);
    assert.deepEqual(h.gh.closed(), ["13973"]);
    assert.equal(h.saved.length, 1);
    assert.equal(h.saved[0].lastAlarmedFingerprint, null);
  });

  it("processo vivo sem leitura do exe continua alarmando como unresolved", async () => {
    const h = harness({
      processes: [{ pid: 5, cmd: "claude --remote-control", ageSeconds: OLD }],
      exe: { 5: null },
      alive: { 5: true },
    });
    await runClaudeSessionDriftAlarm([], h.deps);
    assert.equal(h.notified.length, 1);
    assert.equal(h.notified[0].fingerprint, "5:unresolved");
    assert.deepEqual(h.closeCalls, []);
  });

  it("drift confirmado: notifica e fecha só a issue de outro conjunto", async () => {
    const h = harness({
      processes: [{ pid: 1914, cmd: "claude --remote-control", ageSeconds: OLD }],
      exe: { 1914: DELETED },
      openIssues: [
        { number: 13973, body: alarmFindingMarker(CHECK, "10:drift") },
        { number: 14527, body: alarmFindingMarker(CHECK, "1914:drift") },
      ],
    });
    await runClaudeSessionDriftAlarm([], h.deps);
    assert.equal(h.notified.length, 1);
    assert.equal(h.notified[0].fingerprint, "1914:drift");
    assert.deepEqual(h.closeCalls, ["1914:drift"]);
    assert.deepEqual(h.gh.closed(), ["13973"]);
    assert.equal(h.saved[0].lastAlarmedFingerprint, "1914:drift");
  });

  it("sem drift: fecha todas as issues do check", async () => {
    const h = harness({
      processes: [{ pid: 1914, cmd: "claude --remote-control", ageSeconds: OLD }],
      exe: { 1914: "/usr/lib/claude" },
      openIssues: [{ number: 14527, body: alarmFindingMarker(CHECK, "1914:drift") }],
    });
    await runClaudeSessionDriftAlarm([], h.deps);
    assert.deepEqual(h.closeCalls, [null]);
    assert.deepEqual(h.gh.closed(), ["14527"]);
  });

  it("--dry-run não fecha nem persiste", async () => {
    const h = harness({
      processes: [{ pid: 1914, cmd: "claude --remote-control", ageSeconds: OLD }],
      exe: { 1914: "/usr/lib/claude" },
      openIssues: [{ number: 14527, body: alarmFindingMarker(CHECK, "1914:drift") }],
    });
    await runClaudeSessionDriftAlarm(["--dry-run"], h.deps);
    assert.deepEqual(h.closeCalls, []);
    assert.deepEqual(h.saved, []);
  });

  it("fora do Linux não faz nada", async () => {
    const h = harness({ processes: [], exe: {} });
    h.deps.platform = "win32";
    await runClaudeSessionDriftAlarm([], h.deps);
    assert.deepEqual(h.closeCalls, []);
    assert.deepEqual(h.saved, []);
  });
});
