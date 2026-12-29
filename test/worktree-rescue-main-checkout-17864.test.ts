/**
 * test/worktree-rescue-main-checkout-17864.test.ts (#17864)
 *
 * Limpeza rodada de dentro de um worktree (`cwd`/`repoRoot` = worktree): o
 * resgate de `data/` tem de ir para o checkout PRINCIPAL. Repositório git
 * temporário; nunca toca os worktrees nem o `data/` desta máquina.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRealCheckers, removeWorktreeSafe } from "../scripts/cleanup-merged-worktrees.ts";
import { runTriage, type TriageDeps } from "../scripts/triage-preserved-worktrees.ts";
import { gitEnv } from "../scripts/lib/git-env.ts";

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "core.hooksPath=.no-hooks", ...args], {
    cwd,
    encoding: "utf8",
    env: gitEnv(),
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} falhou: ${r.stderr}`);
}

/** Checkout principal + worktree `host` (de onde a limpeza roda) + worktree `victim` (removido). */
function makeFixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rescue-17864-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  git(root, "init", "-b", "master", repo);
  writeFileSync(join(repo, ".gitignore"), "data\n");
  git(repo, "add", ".gitignore");
  git(repo, "commit", "--no-verify", "-m", "base");
  // Com remoto em dia: sem ele a triagem vê "commit não enviado".
  const remote = join(root, "remote.git");
  git(root, "init", "--bare", "-b", "master", remote);
  git(repo, "remote", "add", "origin", remote);
  git(repo, "push", "origin", "master");
  mkdirSync(join(repo, "data"));
  const host = join(repo, ".claude", "worktrees", "host");
  const victim = join(repo, ".claude", "worktrees", "victim");
  git(repo, "worktree", "add", "-b", "overnight/fix-1-host", host, "master");
  git(repo, "worktree", "add", "-b", "overnight/fix-2-victim", victim, "master");
  return { repo, host, victim };
}

function writeOwnData(worktree: string): void {
  mkdirSync(join(worktree, "data"));
  writeFileSync(join(worktree, "data", "own.txt"), "conteudo unico 17864\n");
}

function assertRescued(rescueRoot: string): void {
  assert.ok(existsSync(rescueRoot), `resgate ausente em ${rescueRoot}`);
  const files = (readdirSync(rescueRoot, { recursive: true }) as string[]).filter((f) => f.endsWith("own.txt"));
  assert.equal(files.length, 1);
  assert.equal(readFileSync(join(rescueRoot, files[0]), "utf8"), "conteudo unico 17864\n");
}

test("#17864: removeWorktreeSafe com cwd num worktree resgata data/ no checkout principal", (t) => {
  const { repo, host, victim } = makeFixture(t);
  writeOwnData(victim);
  const r = removeWorktreeSafe(victim, host, [], { getCwdHolders: () => [] });
  assert.equal(r.ok, true, r.error);
  assert.equal(existsSync(victim), false);
  assert.equal(existsSync(join(host, "data")), false, "nada pode cair no worktree");
  assertRescued(join(repo, "data", "worktree-rescue"));
});

test("#17864: o resgate de pasta órfã montado num worktree também vai para o checkout principal", (t) => {
  const { repo, host } = makeFixture(t);
  const orphan = join(repo, ".claude", "worktrees", "orphan");
  mkdirSync(orphan);
  writeFileSync(join(orphan, "own.txt"), "conteudo unico 17864\n");
  const r = buildRealCheckers(host).rescueOrphan!(orphan);
  assert.equal(r.ok, true);
  assert.equal(existsSync(join(host, "data")), false);
  assertRescued(join(repo, "data", "worktree-rescue"));
});

test("#17864: triagem --discard rodada de um worktree grava o resgate no checkout principal", (t) => {
  const { repo, host, victim } = makeFixture(t);
  writeFileSync(join(victim, "own.txt"), "conteudo unico 17864\n");
  const logs: string[] = [];
  const deps: TriageDeps = {
    prsForBranch: () => [{ number: 1, state: "MERGED" }],
    listActiveSessions: () => ({ sessions: [], readable: true }),
    isPidAlive: () => false,
    removeWorktree: (path) => removeWorktreeSafe(path, host, [], { getCwdHolders: () => [] }),
    log: (m) => logs.push(m),
    nowMs: Date.now() + 30 * 24 * 60 * 60 * 1000,
  };
  const code = runTriage({ discard: "true", only: "victim" }, host, deps);
  assert.equal(code, 0, logs.join("\n"));
  assert.equal(existsSync(victim), false, logs.join("\n"));
  assert.equal(existsSync(join(host, "data")), false);
  assertRescued(join(repo, "data", "worktree-rescue"));
});
