import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLAUDE_LOGIN_EXPIRY_CHECK,
  claudeCredentialsPath,
  claudeLoginAlarmStatePath,
  evaluateClaudeLoginExpiry,
  handleClaudeSignInStderr,
  normalizeHost,
  parseSignInEndsWarning,
  raiseClaudeLoginAlarm,
  readCredentialsWindow,
  readRefreshTokenExpiresAt,
  windowFromCredentials,
  windowFromWarning,
} from "../scripts/lib/claude-login-expiry.ts";
import { alarmIssueStateKey, planAlarmReconciliation, type AlarmIssuesState, type GhRunFn } from "../scripts/lib/alarm-issues.ts";
import { SCHEDULED_TASKS } from "../scripts/lib/scheduled-tasks.ts";
import { createStderrCapturingExecFileSync, main as scheduledMain } from "../scripts/edicao-agendada/run-scheduled-edicao.ts";
import { runOvernight, runReview, type NightlyChainDeps } from "../scripts/overnight/run-nightly-chain.ts";

/** Texto exato do stderr do `claude -p` no 300 em 28/11/2026 (CLI 2.1.332), da issue #14435. */
const ISSUE_STDERR =
  "Warning: this sign-in ends between 2026-11-29 and 2026-12-02 (in 1 day at the earliest). Renewing it does not move those dates. Run claude auth login before then, or use claude setup-token for unattended jobs.";

const NOW = new Date("2026-11-28T23:00:00Z");
const DAY = 86_400_000;
const SECRET = "sk-ant-oat01-sentinel-secret";

describe("#14435 parseSignInEndsWarning", () => {
  it("lê as duas datas do texto exato da issue", () => {
    assert.deepEqual(parseSignInEndsWarning(ISSUE_STDERR), { earliest: "2026-11-29", latest: "2026-12-02" });
  });
  it("acha o aviso no meio de outras linhas de stderr", () => {
    assert.deepEqual(parseSignInEndsWarning(`linha 1\n[claude-code:unrecognized_model] x\n${ISSUE_STDERR}\nfim`)?.latest, "2026-12-02");
  });
  it("sem o aviso devolve null", () => {
    for (const t of ["", null, undefined, "Warning: something else", "sign-in ok"]) assert.equal(parseSignInEndsWarning(t), null);
  });
  it("frase presente com datas em outro formato: alarma sem data", () => {
    assert.deepEqual(parseSignInEndsWarning("Warning: this sign-in ends between Nov 29 and Dec 2"), { earliest: null, latest: null });
  });
});

describe("#14435 credenciais", () => {
  const creds = JSON.stringify({ claudeAiOauth: { accessToken: SECRET, refreshToken: SECRET, expiresAt: 1, refreshTokenExpiresAt: Date.parse("2026-12-02T07:07:05.817Z") } });
  it("lê só refreshTokenExpiresAt", () => {
    assert.equal(readRefreshTokenExpiresAt(creds), Date.parse("2026-12-02T07:07:05.817Z"));
    for (const raw of ["", "{", "null", JSON.stringify({ claudeAiOauth: { refreshTokenExpiresAt: "2026-12-02" } }), JSON.stringify({})]) {
      assert.equal(readRefreshTokenExpiresAt(raw), null);
    }
  });
  it("readCredentialsWindow lê o arquivo e nunca expõe o token", () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-login-"));
    const path = join(dir, ".credentials.json");
    assert.equal(readCredentialsWindow(path), null, "ausente");
    writeFileSync(path, creds);
    const w = readCredentialsWindow(path);
    assert.equal(w?.source, "credentials");
    assert.ok(!JSON.stringify(w).includes("sentinel-secret"));
    const findings = evaluateClaudeLoginExpiry({ window: w, host: "300", now: NOW });
    assert.ok(!JSON.stringify(findings).includes("sentinel-secret"));
  });
  it("respeita CLAUDE_CONFIG_DIR", () => {
    assert.equal(claudeCredentialsPath({ CLAUDE_CONFIG_DIR: "/cfg" }, "/home/x"), join("/cfg", ".credentials.json"));
    assert.equal(claudeCredentialsPath({}, "/home/x"), join("/home/x", ".claude", ".credentials.json"));
  });
});

describe("#14435 evaluateClaudeLoginExpiry", () => {
  it("cenário real da issue: o aviso do stderr abre P1 crítico", () => {
    const [f] = evaluateClaudeLoginExpiry({ window: windowFromWarning(parseSignInEndsWarning(ISSUE_STDERR)!), host: "300", now: NOW });
    assert.equal(f.priority, "P1");
    assert.equal(f.check, CLAUDE_LOGIN_EXPIRY_CHECK);
    assert.equal(f.fingerprint, "claude-login-expiry:300");
    assert.equal(f.contentSignature, "critical");
    assert.match(f.title, /2026-11-29 e 2026-12-02/);
    assert.match(f.body, /claude setup-token/);
  });
  it("cenário real pelo arquivo: refreshTokenExpiresAt de 02/12 alarma no dia 28/11", () => {
    const [f] = evaluateClaudeLoginExpiry({ window: windowFromCredentials(Date.parse("2026-12-02T07:07:05.817Z")), host: "300", now: NOW });
    assert.equal(f?.priority, "P1");
  });
  it("faixas pelo arquivo: >7 dias do início estimado não alarma, ≤7 alarma, vencido", () => {
    const at = (daysToEnd: number) => windowFromCredentials(NOW.getTime() + daysToEnd * DAY);
    assert.deepEqual(evaluateClaudeLoginExpiry({ window: at(12), host: "300", now: NOW }), [], "início estimado a 8 dias");
    assert.equal(evaluateClaudeLoginExpiry({ window: at(11), host: "300", now: NOW })[0]?.contentSignature, "warn");
    assert.equal(evaluateClaudeLoginExpiry({ window: at(5), host: "300", now: NOW })[0]?.contentSignature, "critical");
    assert.equal(evaluateClaudeLoginExpiry({ window: at(-1), host: "300", now: NOW })[0]?.contentSignature, "expired");
  });
  it("validade ilegível vira P2; com CLAUDE_CODE_OAUTH_TOKEN no ambiente, nada", () => {
    assert.equal(evaluateClaudeLoginExpiry({ window: null, host: "300", now: NOW })[0]?.priority, "P2");
    assert.deepEqual(evaluateClaudeLoginExpiry({ window: null, host: "300", now: NOW, setupTokenInEnv: true }), []);
    assert.deepEqual(evaluateClaudeLoginExpiry({ window: windowFromCredentials(NOW.getTime() + DAY), host: "300", now: NOW, setupTokenInEnv: true }), []);
  });
  it("o aviso do stderr vale mesmo com o token de setup no ambiente (o CLI é quem diz)", () => {
    const w = windowFromWarning(parseSignInEndsWarning(ISSUE_STDERR)!);
    assert.equal(evaluateClaudeLoginExpiry({ window: w, host: "300", now: NOW, setupTokenInEnv: true }).length, 1);
  });
  it("renovação fecha a issue (fingerprint estável)", () => {
    const [f] = evaluateClaudeLoginExpiry({ window: windowFromCredentials(NOW.getTime() + DAY), host: "300", now: NOW });
    const state: AlarmIssuesState = { [alarmIssueStateKey(f.check, f.fingerprint)]: { issueNumber: 9, url: "u", missingStreak: 0, closedAt: null, family: "estado" } };
    const renewed = evaluateClaudeLoginExpiry({ window: windowFromCredentials(NOW.getTime() + 365 * DAY), host: "300", now: NOW });
    assert.deepEqual(planAlarmReconciliation(renewed, state, 1).map((a) => a.kind), ["close"]);
  });
  it("normalizeHost só deixa caracteres seguros para caminho", () => {
    assert.equal(normalizeHost("my host/x"), "my_host_x");
    assert.equal(normalizeHost(""), "host");
  });
});

/** gh fake: lista vazia (nenhuma issue existente) e create devolve a URL #77. */
function fakeGh(calls: string[][]): GhRunFn {
  return (args) => {
    calls.push(args);
    if (args[0] === "issue" && args[1] === "list") return { status: 0, stdout: "[]", stderr: "" } as never;
    if (args[0] === "issue" && args[1] === "create") return { status: 0, stdout: "https://github.com/x/y/issues/77\n", stderr: "" } as never;
    return { status: 0, stdout: "", stderr: "" } as never;
  };
}

describe("#14435 handleClaudeSignInStderr / raiseClaudeLoginAlarm", () => {
  it("aviso no stderr: warn no run-log + alarme levantado", () => {
    const warns: Array<[string, Record<string, unknown>]> = [];
    let raised = 0;
    const line = handleClaudeSignInStderr(`x\n${ISSUE_STDERR}`, {
      repoRootAbs: "/nao-usado",
      host: "300",
      now: NOW,
      logWarn: (m, d) => warns.push([m, d]),
      raise: () => { raised++; return { issueNumber: 77, url: "u", action: "created" }; },
      recordWindow: () => {},
    });
    assert.match(line ?? "", /2026-11-29\.\.2026-12-02/);
    assert.match(line ?? "", /issue #77/);
    assert.equal(raised, 1);
    assert.equal(warns.length, 1);
    assert.equal(warns[0][1].latest, "2026-12-02");
  });
  it("sem aviso: nada logado nem levantado", () => {
    let calls = 0;
    const line = handleClaudeSignInStderr("tudo bem", { repoRootAbs: "/x", logWarn: () => calls++, raise: () => { calls++; return { issueNumber: null, url: null, action: "failed" }; } });
    assert.equal(line, null);
    assert.equal(calls, 0);
  });
  it("raiseClaudeLoginAlarm cria a issue com labels e grava o estado do host", () => {
    const root = mkdtempSync(join(tmpdir(), "claude-login-raise-"));
    mkdirSync(join(root, "data"));
    const calls: string[][] = [];
    const [f] = evaluateClaudeLoginExpiry({ window: windowFromWarning(parseSignInEndsWarning(ISSUE_STDERR)!), host: "300", now: NOW });
    const r = raiseClaudeLoginAlarm(f, { repoRootAbs: root, host: "300", run: fakeGh(calls) });
    assert.equal(r.issueNumber, 77);
    const create = calls.find((c) => c[1] === "create")!;
    assert.ok(create.includes("P1") || create.join(" ").includes("P1"));
    const state = JSON.parse(readFileSync(claudeLoginAlarmStatePath(root, "300"), "utf8"));
    assert.equal(state[alarmIssueStateKey(f.check, f.fingerprint)].issueNumber, 77);
  });
  it("raiseClaudeLoginAlarm nunca lança", () => {
    const [f] = evaluateClaudeLoginExpiry({ window: null, host: "300", now: NOW });
    const r = raiseClaudeLoginAlarm(f, { repoRootAbs: "/caminho/inexistente/\0", host: "300", run: () => { throw new Error("boom"); } });
    assert.equal(r.action, "failed");
  });
});

describe("#14435 runners", () => {
  function chainDeps(stderr: string, seen: Array<[string, string]>): NightlyChainDeps {
    return {
      spawn: (() => ({ pid: 1, output: [], stdout: "", stderr, status: 1, signal: null })) as never,
      resolveClaudeBin: () => "/opt/claude",
      hasActiveOvernight: () => false,
      env: {},
      log: () => {},
      checkClaudeSignInStderr: (_root, phase, s) => { seen.push([phase, s]); return null; },
    };
  }
  it("run-nightly-chain: o stderr do overnight e do review passa pelo detector, em qualquer exit", () => {
    const root = mkdtempSync(join(tmpdir(), "nightly-signin-"));
    const seen: Array<[string, string]> = [];
    runOvernight(root, "/opt/claude", chainDeps(ISSUE_STDERR, seen));
    mkdirSync(join(root, "hermes", "scripts"), { recursive: true });
    writeFileSync(join(root, "hermes", "scripts", "opus-daily-diff-review.sh"), "#!/bin/sh\n");
    runReview(root, "/opt/claude", chainDeps(ISSUE_STDERR, seen));
    assert.deepEqual(seen.map(([p]) => p), ["overnight", "review"]);
    assert.ok(seen.every(([, s]) => parseSignInEndsWarning(s) !== null));
  });
  it("run-nightly-chain: detector que lança não derruba a cadeia", () => {
    const root = mkdtempSync(join(tmpdir(), "nightly-signin-throw-"));
    const deps = chainDeps(ISSUE_STDERR, []);
    deps.checkClaudeSignInStderr = () => { throw new Error("boom"); };
    assert.equal(runOvernight(root, "/opt/claude", deps).status, "failed");
  });
  it("createStderrCapturingExecFileSync entrega o stderr no SUCESSO e mantém o contrato do execFileSync", () => {
    const seen: string[] = [];
    const exec = createStderrCapturingExecFileSync((s) => seen.push(s));
    const out = exec(process.execPath, ["-e", `process.stderr.write(${JSON.stringify(ISSUE_STDERR)}); process.stdout.write("ok")`], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    assert.equal(out, "ok");
    assert.equal(parseSignInEndsWarning(seen[0])?.earliest, "2026-11-29");
    assert.throws(
      () => exec(process.execPath, ["-e", `process.stderr.write("falhou"); process.stdout.write("x"); process.exit(3)`], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }),
      (e: { status?: number; stderr?: string; stdout?: string }) => e.status === 3 && e.stderr === "falhou" && e.stdout === "x",
    );
    assert.equal(seen[1], "falhou");
    assert.throws(() => exec("/caminho/que/nao/existe-14435", [], { encoding: "utf8" }), (e: { code?: string }) => e.code === "ENOENT");
  });
  it("run-scheduled-edicao: aviso no stderr de um stage chega ao detector", () => {
    const root = mkdtempSync(join(tmpdir(), "sched-signin-"));
    mkdirSync(join(root, "data", "editions"), { recursive: true });
    const seen: string[] = [];
    const failingExec = (() => {
      throw Object.assign(new Error("Command failed"), { status: 1, stdout: "", stderr: ISSUE_STDERR });
    }) as never;
    scheduledMain(
      root,
      failingExec,
      "261129",
      () => "/opt/claude",
      () => ({ ok: false, missing: ["x"] }) as never,
      () => ({ status: "trusted", configPath: "/x", message: "ok" }),
      () => ({ status: "subscription", fields: {}, message: "ok" }),
      (s) => { seen.push(s); return null; },
    );
    assert.equal(seen.length, 1);
    assert.equal(parseSignInEndsWarning(seen[0])?.latest, "2026-12-02");
  });
});

it("#14435: o alarme está registrado em SCHEDULED_TASKS (diário) — sem task ele não roda sozinho", () => {
  const tasks = SCHEDULED_TASKS.filter((t) => t.steps.some((s) => s.script === "scripts/claude-login-expiry-alarm.ts"));
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].name, "Diaria-Claude-Login-Expiry-Alarm");
  assert.notEqual(tasks[0].enabled, false);
  assert.equal(tasks[0].schedule.kind, "daily");
});
