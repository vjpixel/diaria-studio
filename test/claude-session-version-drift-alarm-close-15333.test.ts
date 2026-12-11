/**
 * test/claude-session-version-drift-alarm-close-15333.test.ts (#15333)
 *
 * Regressão: #13973 e #14527 ficaram abertas depois de o drift sumir. O
 * alarme só chamava `notifyEditor` (cria/reusa) e nunca fechava issue.
 * Agora o fingerprint atual (`null` sem sessão pendente) alimenta
 * `closeSupersededAlarmIssues`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  claudeSessionDriftCurrentFingerprint,
  claudeSessionDriftFindingKey,
  type SessionDriftEvaluation,
} from "../scripts/lib/claude-session-version-drift-alarm.ts";
import { closeSupersededAlarmIssues, alarmFindingMarker, type GhRunFn } from "../scripts/lib/alarm-issues.ts";

const CHECK = "claude-session-version-drift-alarm";

function ev(pid: number, status: SessionDriftEvaluation["status"]): SessionDriftEvaluation {
  return { pid, cmd: "claude", status, message: "", ageHours: 100, exeLinkTarget: "/x" };
}

function fakeGh(issues: { number: number; body: string }[]) {
  const calls: string[][] = [];
  const run: GhRunFn = (args) => {
    calls.push(args);
    if (args[1] === "list") return { status: 0, stdout: JSON.stringify(issues), stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  };
  const closed = () => calls.filter((a) => a[1] === "close").map((a) => a[2]);
  return { run, closed };
}

describe("claude-session-version-drift-alarm fecha issue sem drift — #15333", () => {
  it("sem sessão pendente o fingerprint atual é null e fecha todas as issues abertas do check", () => {
    const evals = [ev(1, "ok")];
    assert.equal(claudeSessionDriftCurrentFingerprint(evals), null);
    const gh = fakeGh([
      { number: 13973, body: alarmFindingMarker(CHECK, "10:drift") },
      { number: 14527, body: alarmFindingMarker(CHECK, "1914:drift") },
      { number: 1, body: alarmFindingMarker("outro-alarme", "x") },
    ]);
    closeSupersededAlarmIssues(CHECK, claudeSessionDriftCurrentFingerprint(evals), "/fake", gh.run);
    assert.deepEqual(gh.closed(), ["13973", "14527"]);
  });

  it("com drift ativo mantém a issue do conjunto atual e fecha a antiga", () => {
    const evals = [ev(1914, "drift")];
    const fp = claudeSessionDriftCurrentFingerprint(evals);
    assert.equal(fp, claudeSessionDriftFindingKey(evals));
    assert.ok(fp);
    const gh = fakeGh([
      { number: 13973, body: alarmFindingMarker(CHECK, "10:drift") },
      { number: 14527, body: alarmFindingMarker(CHECK, fp as string) },
    ]);
    closeSupersededAlarmIssues(CHECK, fp, "/fake", gh.run);
    assert.deepEqual(gh.closed(), ["13973"]);
  });
});
