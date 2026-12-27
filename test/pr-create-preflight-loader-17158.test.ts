/**
 * #17158 — worktree sem `node_modules/tsx` próprio pulava o preflight inteiro,
 * inclusive a conferência de claim (#15122): o loader sai agora de um diretório
 * ancestral, e o aviso de "não rodou" manda conferir a claim.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { TSX_LOADER, buildInfraMessage, findTsxLoader, handlePayload, payloadBaseRef, runPreflight } from "../.claude/hooks/block-pr-create-preflight.mjs";

const MAIN = resolve("/repo");
const WORKTREE = join(MAIN, ".claude", "worktrees", "continuo-1");
const MAIN_LOADER = join(MAIN, TSX_LOADER);
/** Worktree sem npm ci: tudo existe, menos o node_modules dele. */
const semNodeModules = (p: string) => !p.includes("node_modules") || p === MAIN_LOADER;

describe("preflight da PR em worktree sem node_modules (#17158)", () => {
  it("usa o loader do checkout principal e roda o CLI no worktree (a claim é conferida)", () => {
    let call: { args: string[]; cwd: string; sessionId?: string } | null = null;
    const spawn = (_cmd: string, args: string[], opts: { cwd: string; env: Record<string, string> }) => {
      call = { args, cwd: opts.cwd, sessionId: opts.env.DIARIA_PREFLIGHT_SESSION_ID };
      return { status: 1, stdout: '{"deny":["[#15122] claim alheia"],"warn":[]}\n', stderr: "" };
    };
    const r = runPreflight(WORKTREE, { body: "Closes #1", bodyReason: null, sessionId: "s-1" }, spawn, semNodeModules);
    assert.equal(r.infra, false);
    assert.deepEqual(r.infra === false && r.result.deny, ["[#15122] claim alheia"]);
    assert.equal(call!.args[1], pathToFileURL(MAIN_LOADER).href);
    assert.equal(call!.cwd, WORKTREE);
    assert.equal(call!.sessionId, "s-1");
  });

  it("o loader do próprio worktree tem precedência", () => {
    assert.equal(findTsxLoader(WORKTREE, () => true), join(WORKTREE, TSX_LOADER));
  });

  it("sem loader em lugar nenhum: infra, sem spawn", () => {
    assert.equal(findTsxLoader(WORKTREE, () => false), null);
    const spawn = () => assert.fail("não deveria rodar");
    const r = runPreflight(WORKTREE, { body: null, bodyReason: "x" }, spawn, (p) => !p.includes("node_modules"));
    assert.equal(r.infra === true && r.loaderMissing, true);
  });

  it("o aviso cita a claim e o comando à mão, com a sessão e a base", () => {
    const msg = buildInfraMessage("motivo", { sessionId: "abc-1", base: "origin/develop", loaderMissing: true });
    assert.match(msg, /nem a claim das issues por outra sessão \(#15122\)/);
    assert.match(msg, /npm ci \(no worktree, nunca no checkout principal\)/);
    assert.match(msg, /DIARIA_PREFLIGHT_SESSION_ID=abc-1 npx tsx scripts\/check-pr-create-preflight\.ts --base origin\/develop --body-file/);
    // Sem id seguro, o comando sai sem a variável.
    assert.doesNotMatch(buildInfraMessage("m", { sessionId: "a b; rm" }), /DIARIA_PREFLIGHT_SESSION_ID=/);
  });

  const payload = (command: string) => ({ tool_name: "Bash", tool_input: { command }, cwd: WORKTREE, session_id: "s-9" });
  const deps = {
    env: {},
    resolveRepoRoot: () => WORKTREE,
    isForeignRepo: () => false,
    isStudio: () => true,
    resolveLogRoot: () => MAIN,
    logFn: () => {},
  };
  const messageOf = (out: unknown) => (out as { systemMessage: string }).systemMessage;

  it("exit 2 do CLI não sugere npm ci", () => {
    const spawn = () => ({ status: 2, stdout: "", stderr: "boom" });
    const out = handlePayload(payload("gh pr create --title t"), {
      ...deps,
      runPreflightFn: (cwd, input) => runPreflight(cwd, input, spawn, () => true),
    });
    assert.match(messageOf(out), /NÃO rodou: exit 2: boom/);
    assert.doesNotMatch(messageOf(out), /npm ci/);
  });

  it("handlePayload repassa sessionId, base e loader ausente ao aviso", () => {
    const out = handlePayload(payload("gh pr create --base develop --title t"), {
      ...deps,
      runPreflightFn: () => ({ infra: true, loaderMissing: true, output: "sem loader" }),
    });
    assert.match(messageOf(out), /npm ci \(no worktree, nunca no checkout principal\)/);
    assert.match(messageOf(out), /DIARIA_PREFLIGHT_SESSION_ID=s-9 npx tsx \S+ --base origin\/develop /);
  });

  it("cd não resolvido e exceção do hook também levam a base", () => {
    const command = "cd /nao-existe && gh pr create --base develop --title t";
    const out = handlePayload(payload(command), { ...deps, exists: () => false });
    assert.match(messageOf(out), /DIARIA_PREFLIGHT_SESSION_ID=s-9 npx tsx \S+ --base origin\/develop /);
    // O catch do bloco principal usa este helper.
    assert.equal(payloadBaseRef(payload(command)), "origin/develop");
    assert.equal(payloadBaseRef(undefined), "origin/master");
  });
});
