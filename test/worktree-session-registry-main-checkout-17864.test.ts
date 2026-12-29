/**
 * test/worktree-session-registry-main-checkout-17864.test.ts (#17864)
 *
 * Limpeza rodada de um worktree tem de ler o registro de sessões do checkout
 * PRINCIPAL; registro ilegível preserva. Tudo num repo git temporário, com
 * `gh` falso; nunca toca os worktrees nem o `data/` desta máquina.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildRealCheckers, runMainWithCheckers } from "../scripts/cleanup-merged-worktrees.ts";
import { realTriageDeps } from "../scripts/triage-preserved-worktrees.ts";
import { registerSession } from "../scripts/lib/session-registry.ts";
import { gitEnv } from "../scripts/lib/git-env.ts";
import { EXIT_REGISTRY_UNREADABLE } from "../scripts/lib/branch-cleanup.ts";
import { fakeGhEnv, writeFakeGh } from "./_helpers/fake-gh.ts";

const BRANCH = "overnight/fix-2-victim";

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "core.hooksPath=.no-hooks", ...args], {
    cwd,
    encoding: "utf8",
    env: gitEnv(),
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} falhou: ${r.stderr}`);
  return r.stdout.trim();
}

function makeFixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "registry-17864-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  git(root, "init", "-b", "master", repo);
  writeFileSync(join(repo, ".gitignore"), "data\n");
  git(repo, "add", ".gitignore");
  git(repo, "commit", "--no-verify", "-m", "base");
  mkdirSync(join(repo, "data"));
  const host = join(repo, ".claude", "worktrees", "host");
  const victim = join(repo, ".claude", "worktrees", "victim");
  git(repo, "worktree", "add", "-b", "overnight/fix-1-host", host, "master");
  git(repo, "worktree", "add", "-b", BRANCH, victim, "master");
  return { root, repo, host, victim };
}

/** Sessão viva no principal, dona da branch do `victim`. */
function registerLive(repo: string, kind: "interactive" | "develop"): void {
  registerSession(repo, kind, "sessao-17864");
  const dir = join(repo, "data", "sessions");
  const name = readdirSync(dir).find((n) => n.includes("sessao-17864") && n.endsWith(".json"))!;
  const record = JSON.parse(readFileSync(join(dir, name), "utf8"));
  writeFileSync(join(dir, name), JSON.stringify({ ...record, branch: BRANCH }));
}

/** `data/sessions` que existe e não abre como diretório (ENOTDIR). */
function breakRegistry(repo: string): void {
  writeFileSync(join(repo, "data", "sessions"), "não é diretório");
}

/** Checkers reais a partir do worktree `host`; só o que depende de `gh`/processos é falso. */
function cleanupFromHost(host: string): void {
  runMainWithCheckers({}, host, {
    ...buildRealCheckers(host),
    isMerged: (branch) => branch === BRANCH,
    hasOpenPr: () => false,
    issueClosedAtMs: () => null,
    isTrainClosedUnit: () => false,
    mergedPrHeadMatches: () => false,
    listCwdHolders: () => [],
    listProcesses: () => [],
    listProcessesStrict: () => [],
  });
}

test("#17864: cleanup rodado de um worktree vê a sessão viva do principal e preserva o worktree dela", (t) => {
  const { repo, host, victim } = makeFixture(t);
  registerLive(repo, "interactive");
  assert.equal(buildRealCheckers(host).listActiveSessions().sessions.length, 1);
  cleanupFromHost(host);
  assert.equal(existsSync(victim), true);
});

test("#17864: cleanup com registro ilegível no principal preserva tudo", (t) => {
  const { repo, host, victim } = makeFixture(t);
  breakRegistry(repo);
  assert.equal(buildRealCheckers(host).listActiveSessions().readable, false);
  cleanupFromHost(host);
  assert.equal(existsSync(victim), true);
});

test("#17864: triagem rodada de um worktree lê o registro do principal", (t) => {
  const { repo, host } = makeFixture(t);
  registerLive(repo, "interactive");
  const probe = realTriageDeps(host).listActiveSessions();
  assert.equal(probe.readable, true);
  assert.deepEqual(probe.sessions.map((s) => s.sessionId), ["sessao-17864"]);
});

test("#17864: triagem com registro ilegível no principal não o trata como vazio", (t) => {
  const { repo, host } = makeFixture(t);
  breakRegistry(repo);
  assert.equal(realTriageDeps(host).listActiveSessions().readable, false);
});

function branchCleanupFromHost(root: string, repo: string, host: string) {
  const bin = join(root, "bin");
  mkdirSync(bin);
  const sha = git(repo, "rev-parse", "HEAD");
  const prs = [{ headRefName: BRANCH, state: "MERGED", headRefOid: sha, isCrossRepository: false }];
  writeFakeGh(bin, `#!/usr/bin/env bash\necho '${JSON.stringify(prs)}'\n`);
  const env = fakeGhEnv(bin, { HOME: root });
  delete env.CLAUDE_CONFIG_DIR;
  const cli = resolve(import.meta.dirname, "..", "scripts/branch-cleanup.ts");
  return spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), cli, "--push"], { cwd: host, env, encoding: "utf8" });
}

const linux = { skip: process.platform !== "linux" && "usa gh falso em bash" };

/** Um arquivo de sessão corrompido, sem cópia legível (#17878). */
function corruptSessionFile(repo: string): void {
  mkdirSync(join(repo, "data", "sessions"), { recursive: true });
  writeFileSync(join(repo, "data", "sessions", "develop-pc-quebrada.json"), "{ truncado");
}

test("#17878: cleanup com um arquivo de sessão ilegível preserva tudo", (t) => {
  const { repo, host, victim } = makeFixture(t);
  corruptSessionFile(repo);
  assert.equal(buildRealCheckers(host).listActiveSessions().readable, false);
  assert.equal(realTriageDeps(host).listActiveSessions().readable, false);
  cleanupFromHost(host);
  assert.equal(existsSync(victim), true);
});

for (const [nome, prepare, status] of [
  ["coordenadora viva no principal", (repo: string) => registerLive(repo, "develop"), 0],
  ["registro ilegível no principal", breakRegistry, EXIT_REGISTRY_UNREADABLE],
  ["arquivo de sessão ilegível (#17878)", corruptSessionFile, EXIT_REGISTRY_UNREADABLE],
] as const) {
  test(`#17864: branch-cleanup rodado de um worktree preserva com ${nome}`, linux, (t) => {
    const { root, repo, host, victim } = makeFixture(t);
    prepare(repo);
    const r = branchCleanupFromHost(root, repo, host);
    assert.equal(r.status, status, r.stdout + r.stderr);
    assert.equal(existsSync(victim), true, r.stdout + r.stderr);
  });
}

test("#17864: branch-cleanup, sem sessão nenhuma, remove (o cenário acima não passa por acaso)", linux, (t) => {
  const { root, repo, host, victim } = makeFixture(t);
  const r = branchCleanupFromHost(root, repo, host);
  assert.equal(existsSync(victim), false, r.stdout + r.stderr);
});
