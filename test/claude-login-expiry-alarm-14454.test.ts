/**
 * test/claude-login-expiry-alarm-14454.test.ts (#14454)
 *
 * Regressão: o runner (aviso do stderr do CLI) e a task diária (arquivo de
 * credenciais menos `CREDENTIALS_EARLIEST_MARGIN_DAYS`) alimentam a MESMA
 * issue `claude-login-expiry:{host}` e calculavam a faixa de jeitos
 * diferentes. Perto da fronteira de 2 dias um gravava `critical` e o outro
 * `warn` (comentário a cada rodada), e com `closeAfterRuns: 1` a task fechava
 * a issue que o runner abriu. Agora o runner grava a janela do aviso e a task
 * a usa (`loginWindowForDailyTask`).
 *
 * Também: o check pós-run do #11383 em `run-scheduled-edicao.ts` lê o stderr
 * de todos os stages, não só o tail do stage que falhou.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  claudeLoginStderrWindowPath,
  evaluateClaudeLoginExpiry,
  handleClaudeSignInStderr,
  loginWindowForDailyTask,
  parseSignInEndsWarning,
  readStderrWindowRecord,
  recordStderrWindow,
  windowFromCredentials,
  windowFromWarning,
} from "../scripts/lib/claude-login-expiry.ts";
import { alarmIssueStateKey, planAlarmReconciliation, type AlarmIssuesState } from "../scripts/lib/alarm-issues.ts";
import { workspaceUntrustedAfterRun } from "../scripts/edicao-agendada/run-scheduled-edicao.ts";

const DAY = 86_400_000;
const ISSUE_STDERR =
  "Warning: this sign-in ends between 2026-11-29 and 2026-12-02 (in 1 day at the earliest). Renewing it does not move those dates.";
/** `refreshTokenExpiresAt` observado no 300 junto com o aviso acima. */
const CREDS_MS = Date.parse("2026-12-02T07:07:00Z");
const CLI_UNTRUSTED_LINE =
  "Ignoring 212 permissions.allow entries from .claude/settings.json: this workspace has not been trusted";

function bandOf(findings: ReturnType<typeof evaluateClaudeLoginExpiry>): string | null {
  return findings[0]?.contentSignature ?? null;
}

function stateFor(f: ReturnType<typeof evaluateClaudeLoginExpiry>[number]): AlarmIssuesState {
  return {
    [alarmIssueStateKey(f.check, f.fingerprint)]: {
      issueNumber: 9,
      url: "u",
      missingStreak: 0,
      closedAt: null,
      family: "estado",
      contentSignature: f.contentSignature,
    },
  };
}

describe("#14454 runner e task calculam a mesma faixa", () => {
  // 26/11 12:00Z: pelo aviso faltam 2,5 dias (warn); pela estimativa do
  // arquivo (02/12 07:07 − 4 dias = 28/11 07:07) falta 1 dia e 19 h (critical).
  const now = new Date("2026-11-26T12:00:00Z");
  const warning = parseSignInEndsWarning(ISSUE_STDERR)!;

  it("o cenário da issue existia: as duas fontes cruas divergem na fronteira", () => {
    const runner = bandOf(evaluateClaudeLoginExpiry({ window: windowFromWarning(warning), host: "300", now }));
    const taskOld = bandOf(evaluateClaudeLoginExpiry({ window: windowFromCredentials(CREDS_MS), host: "300", now }));
    assert.equal(runner, "warn");
    assert.equal(taskOld, "critical");
  });

  it("com o registro do runner, a task chega à mesma assinatura (sem comentário a cada rodada)", () => {
    const runnerFindings = evaluateClaudeLoginExpiry({ window: windowFromWarning(warning), host: "300", now });
    const taskWindow = loginWindowForDailyTask({ credentials: windowFromCredentials(CREDS_MS), stderrRecord: warning, now });
    const taskFindings = evaluateClaudeLoginExpiry({ window: taskWindow, host: "300", now });
    assert.equal(bandOf(taskFindings), bandOf(runnerFindings));
    assert.equal(taskFindings[0].fingerprint, runnerFindings[0].fingerprint);
    // Estado gravado pelo runner: a task não fecha, e a assinatura dela é a
    // mesma da entry (`ensureAlarmIssue` só comenta quando ela muda).
    const state = stateFor(runnerFindings[0]);
    const kinds = planAlarmReconciliation(taskFindings, state, 1).map((a) => a.kind);
    assert.deepEqual(kinds, ["ensure"]);
    const entry = state[alarmIssueStateKey(taskFindings[0].check, taskFindings[0].fingerprint)];
    assert.equal(entry.contentSignature, taskFindings[0].contentSignature);
  });

  it("variante: estimativa do arquivo fora dos 7 dias não fecha a issue aberta pelo runner", () => {
    const wide = parseSignInEndsWarning("this sign-in ends between 2026-12-01 and 2026-12-10")!;
    const creds = windowFromCredentials(Date.parse("2026-12-10T07:00:00Z"));
    const at = new Date("2026-11-28T00:00:00Z");
    // Sem o registro, a task não alarma e fecharia (closeAfterRuns: 1).
    assert.equal(evaluateClaudeLoginExpiry({ window: creds, host: "300", now: at }).length, 0);
    const runner = evaluateClaudeLoginExpiry({ window: windowFromWarning(wide), host: "300", now: at });
    const task = evaluateClaudeLoginExpiry({
      window: loginWindowForDailyTask({ credentials: creds, stderrRecord: wide, now: at }),
      host: "300",
      now: at,
    });
    assert.equal(bandOf(task), "warn");
    assert.ok(!planAlarmReconciliation(task, stateFor(runner[0]), 1).some((a) => a.kind === "close"));
  });
});

describe("#14454 loginWindowForDailyTask: quando o registro NÃO vale", () => {
  const warning = parseSignInEndsWarning(ISSUE_STDERR)!;
  const now = new Date("2026-11-28T00:00:00Z");
  it("sem registro: arquivo de credenciais", () => {
    const creds = windowFromCredentials(CREDS_MS);
    assert.equal(loginWindowForDailyTask({ credentials: creds, stderrRecord: null, now }), creds);
  });
  it("login renovado (refreshTokenExpiresAt bem depois do fim do aviso): arquivo", () => {
    const renewed = windowFromCredentials(CREDS_MS + 30 * DAY);
    assert.equal(loginWindowForDailyTask({ credentials: renewed, stderrRecord: warning, now }), renewed);
  });
  it("registro velho (fim do aviso passou há mais de 1 dia): arquivo", () => {
    const creds = windowFromCredentials(CREDS_MS);
    const later = new Date("2026-12-05T00:00:00Z");
    assert.equal(loginWindowForDailyTask({ credentials: creds, stderrRecord: warning, now: later }), creds);
  });
  it("CLAUDE_CODE_OAUTH_TOKEN no ambiente: ignora o registro e nada alarma", () => {
    const w = loginWindowForDailyTask({ credentials: windowFromCredentials(CREDS_MS), stderrRecord: warning, setupTokenInEnv: true, now });
    assert.equal(w?.source, "credentials");
    assert.equal(evaluateClaudeLoginExpiry({ window: w, host: "300", now, setupTokenInEnv: true }).length, 0);
  });
  it("arquivo ilegível mas registro válido: usa o registro", () => {
    assert.equal(loginWindowForDailyTask({ credentials: null, stderrRecord: warning, now })?.source, "stderr");
  });
});

describe("#14454 registro em disco", () => {
  it("o runner grava a janela e a task lê de volta", () => {
    const root = mkdtempSync(join(tmpdir(), "login-14454-"));
    mkdirSync(join(root, "data"));
    const line = handleClaudeSignInStderr(ISSUE_STDERR, {
      repoRootAbs: root,
      host: "300",
      now: new Date("2026-11-28T23:00:00Z"),
      logWarn: () => {},
      raise: () => ({ issueNumber: 77, url: "u", action: "created" }),
    });
    assert.ok(line);
    assert.deepEqual(readStderrWindowRecord(claudeLoginStderrWindowPath(root, "300")), {
      earliest: "2026-11-29",
      latest: "2026-12-02",
    });
  });
  it("aviso sem data final não é gravado; registro corrompido lê null", () => {
    const root = mkdtempSync(join(tmpdir(), "login-14454-b-"));
    const p = claudeLoginStderrWindowPath(root, "300");
    recordStderrWindow(p, { earliest: null, latest: null }, new Date());
    assert.equal(readStderrWindowRecord(p), null);
    mkdirSync(join(root, "data"), { recursive: true });
    writeFileSync(p, "{nao json");
    assert.equal(readStderrWindowRecord(p), null);
    writeFileSync(p, JSON.stringify({ earliest: "x", latest: "2026-13-99" }));
    assert.equal(readStderrWindowRecord(p), null);
  });
});

describe("#14454 run-scheduled-edicao: check do #11383 lê o stderr de todos os stages", () => {
  it("stage que saiu 0 com a linha do CLI no stderr é detectado", () => {
    assert.equal(workspaceUntrustedAfterRun(["stage 1 ok", CLI_UNTRUSTED_LINE], ""), true);
  });
  it("tail de falha continua valendo (execFn injetado)", () => {
    assert.equal(workspaceUntrustedAfterRun([], CLI_UNTRUSTED_LINE), true);
  });
  it("sem a linha, nada", () => {
    assert.equal(workspaceUntrustedAfterRun(["Warning: outra coisa"], "falhou"), false);
  });
});
