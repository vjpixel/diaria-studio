/**
 * #15122 — o hook `block-pr-create-preflight.mjs` repassa o `session_id` do
 * payload PreToolUse ao CLI em `DIARIA_PREFLIGHT_SESSION_ID`.
 *
 * A PR #15143 deu ao preflight a conferência de claims, mas o hook não
 * repassava a identidade: sessão interativa sem claim de worktree ficava sem
 * `ownSessionId`, e a claim do overnight virava AVISO em vez de recusa. O
 * incidente era exatamente esse (sessão manual abrindo a PR #15116 da #15090,
 * reivindicada pela rodada 261208b). Estes testes travam o fio inteiro:
 * payload → `handlePayload` → `runPreflight` (env do spawn) → `checkPrClaims`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  PREFLIGHT_SESSION_ID_ENV,
  handlePayload,
  payloadSessionId,
  preflightEnv,
  runPreflight,
  type HandlePayloadDeps,
  type PreflightRunInput,
} from "../.claude/hooks/block-pr-create-preflight.mjs";
import {
  PREFLIGHT_SESSION_ID_ENV as CLI_SESSION_ID_ENV,
  checkPrClaims,
  type ClaimCheckDeps,
} from "../scripts/check-pr-create-preflight.ts";

const OVERNIGHT = "8481ebc3-b807-41db-a16d-b9ce95f3ffbf";
const INTERATIVA = "11111111-2222-3333-4444-555555555555";

const payload = (command: string, sessionId?: unknown) => ({
  tool_name: "Bash",
  cwd: "/wt",
  tool_input: { command },
  ...(sessionId === undefined ? {} : { session_id: sessionId }),
});

function hookDeps(seen: PreflightRunInput[]): HandlePayloadDeps {
  return {
    env: {},
    hookDir: "/wt/.claude/hooks",
    resolveRepoRoot: () => "/wt",
    isForeignRepo: () => false,
    isStudio: () => true,
    resolveLogRoot: () => "/wt",
    readFile: () => "Closes #15090",
    runPreflightFn: (_cwd, input) => {
      seen.push(input);
      return { infra: false, code: 0, result: { deny: [], warn: [] } };
    },
    logFn: () => {},
    exists: () => true,
    branchOf: () => "fix/15090-gemini-padrao",
  };
}

/** Deps de `checkPrClaims` com o overnight segurando a #15090 no registry. */
function claimDeps(env: Record<string, string | undefined>): ClaimCheckDeps {
  return {
    branch: () => "fix/15090-gemini-padrao",
    repoRoot: () => "/repo",
    toplevel: () => "/repo",
    envSessionId: () => env[CLI_SESSION_ID_ENV],
    // Checkout principal, sem claim de worktree: a identidade só pode vir do env.
    worktreeSessionId: () => null,
    registryUnverifiable: () => null,
    registryHolder: (_root, _issue, exclude) => (exclude.includes(OVERNIGHT) ? null : { sessionId: OVERNIGHT, kind: "overnight", machineTag: "300" }),
    fetchComments: () => [],
    endedSessions: () => new Map(),
    now: () => Date.parse("2026-12-08T18:48:00Z"),
    elapsedMs: () => 0,
  };
}

describe("hook block-pr-create-preflight repassa o session_id (#15122)", () => {
  it("o nome da variável é o mesmo dos dois lados", () => {
    assert.equal(PREFLIGHT_SESSION_ID_ENV, "DIARIA_PREFLIGHT_SESSION_ID");
    assert.equal(PREFLIGHT_SESSION_ID_ENV, CLI_SESSION_ID_ENV);
  });

  it("payloadSessionId: string não vazia (aparada); o resto é null", () => {
    assert.equal(payloadSessionId({ session_id: ` ${INTERATIVA} ` }), INTERATIVA);
    assert.equal(payloadSessionId({ session_id: "" }), null);
    assert.equal(payloadSessionId({ session_id: "   " }), null);
    assert.equal(payloadSessionId({ session_id: 42 }), null);
    assert.equal(payloadSessionId({}), null);
    assert.equal(payloadSessionId(null), null);
  });

  it("handlePayload entrega o session_id do payload ao preflight; sem ele, nada", () => {
    const seen: PreflightRunInput[] = [];
    handlePayload(payload("gh pr create --title t --body-file b-15122.md", INTERATIVA), hookDeps(seen));
    handlePayload(payload("gh pr create --title t --body-file b-15122.md"), hookDeps(seen));
    assert.equal(seen[0].sessionId, INTERATIVA);
    assert.equal("sessionId" in seen[1], false);
  });

  it("preflightEnv: payload sobrepõe o herdado; motivo do corpo segue indo junto", () => {
    const env = preflightEnv({ PATH: "/bin", [PREFLIGHT_SESSION_ID_ENV]: "velho" }, { bodyReason: "r", sessionId: INTERATIVA });
    assert.equal(env[PREFLIGHT_SESSION_ID_ENV], INTERATIVA);
    assert.equal(env.DIARIA_PREFLIGHT_BODY_UNKNOWN, "r");
    assert.equal(env.PATH, "/bin");
    const semSessao = preflightEnv({ PATH: "/bin" }, {});
    assert.equal(PREFLIGHT_SESSION_ID_ENV in semSessao, false);
    assert.equal("DIARIA_PREFLIGHT_BODY_UNKNOWN" in semSessao, false);
  });

  it("preflightEnv: sem session_id no payload, o valor herdado do shell é apagado do env do filho", () => {
    const base = { PATH: "/bin", [PREFLIGHT_SESSION_ID_ENV]: "herdado-do-shell" };
    const env = preflightEnv(base, {});
    assert.equal(PREFLIGHT_SESSION_ID_ENV in env, false);
    assert.equal(base[PREFLIGHT_SESSION_ID_ENV], "herdado-do-shell", "não muta o env de origem");
  });

  it("runPreflight põe a variável no env do spawn do CLI", () => {
    let spawnEnv: Record<string, string | undefined> | undefined;
    const fake = (_cmd: string, _args: string[], opts: { env: Record<string, string | undefined> }) => {
      spawnEnv = opts.env;
      return { status: 0, stdout: '{"deny":[],"warn":[]}\n', stderr: "" };
    };
    runPreflight("/wt", { body: "Closes #15090", bodyReason: null, sessionId: INTERATIVA }, fake, () => true);
    assert.equal(spawnEnv?.[PREFLIGHT_SESSION_ID_ENV], INTERATIVA);
  });
});

describe("cenário do incidente: payload → env → checkPrClaims (#15122)", () => {
  it("sessão manual abrindo PR da issue do overnight é RECUSADA", () => {
    const sessionId = payloadSessionId(payload("gh pr create --body x", INTERATIVA));
    const r = checkPrClaims("Closes #15090", claimDeps(preflightEnv({}, { sessionId })));
    assert.equal(r.deny.length, 1, JSON.stringify(r));
    assert.match(r.deny[0], /#15090/);
    assert.match(r.deny[0], new RegExp(OVERNIGHT));
  });

  it("a própria sessão reivindicante passa", () => {
    const sessionId = payloadSessionId(payload("gh pr create --body x", OVERNIGHT));
    const r = checkPrClaims("Closes #15090", claimDeps(preflightEnv({}, { sessionId })));
    assert.deepEqual(r.deny, []);
  });

  it("sem o repasse (o bug), a claim alheia só vira aviso", () => {
    const r = checkPrClaims("Closes #15090", claimDeps(preflightEnv({}, {})));
    assert.deepEqual(r.deny, []);
    assert.ok(r.warn.length > 0);
  });
});
