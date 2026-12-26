/**
 * #17018 — `git -C <próprio worktree> status|diff` pedia permissão em subagente
 * de rodada autônoma (sessão retomada em `acceptEdits`) e o hook negava.
 */
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isOwnWorktreeGitRead, parseGitRead } from "../.claude/hooks/lib/safe-worktree-git-read.mjs";
import { decide } from "../.claude/hooks/deny-permission-overnight-autonomous.mjs";

const repo = mkdtempSync(join(tmpdir(), "git-read-17018-")).replaceAll("\\", "/");
const worktree = `${repo}/.claude/worktrees/agent-a`;
const other = `${repo}/.claude/worktrees/agent-b`;
const clone = `${worktree}/clone`;
for (const [dir, name] of [[worktree, "agent-a"], [other, "agent-b"]]) {
  mkdirSync(`${repo}/.git/worktrees/${name}`, { recursive: true });
  mkdirSync(`${dir}/scripts`, { recursive: true });
  writeFileSync(`${dir}/.git`, `gitdir: ${repo}/.git/worktrees/${name}\n`);
}
mkdirSync(`${clone}/.git`, { recursive: true });
after(() => rmSync(repo, { recursive: true, force: true }));

describe("parseGitRead (#17018)", () => {
  for (const args of [
    "status",
    "status -sb",
    "status --short --branch",
    "status --porcelain=v2 -uno -- scripts",
    "diff",
    "diff --stat HEAD origin/continuo/fix-16772-paineis",
    "diff --shortstat origin/master...HEAD",
    "diff --cached --name-only -U5 HEAD~1 -- scripts/a.ts",
  ]) {
    it(`reconhece: ${args}`, () => assert.ok(parseGitRead(`git -C /w ${args}`)));
  }

  for (const command of [
    "git status",
    "git -C w status",
    "git -C /w push origin master status",
    "git -C /w -c core.fsmonitor=x status",
    "git -C /w --git-dir=/x status",
    "git -C /w -C /x status",
    "git -C /w checkout -- a",
    "git -C /w diff --output=/tmp/x",
    "git -C /w diff --output x",
    "git -C /w diff --outp=x",
    "git -C /w diff --ext-diff",
    "git -C /w diff --textconv",
    "git -C /w diff --no-index a b",
    "git -C /w diff /etc/passwd a",
    "git -C /w diff ../../x a",
    "git -C /w/link/.. status",
    "git -C /w diff C:/Users/x/.env C:/Users/x/b",
    "git -C /w diff -- c:x a",
    "git -C /w diff -- ~/x a",
    "git -C /w diff > x",
    "git -C /w diff | sh",
    "git -C /w status; rm x",
    "git -C /w status && rm x",
    "git -C /w status\nrm x",
    "git -C /w diff $(rm x)",
    "git -C /w diff `rm x`",
    "git -C /w diff *",
    "git -C /w diff {--output=x,a}",
    'git -C /w diff "--output=x"',
    "git -C /w diff \\--output=x",
    "GIT_EXTERNAL_DIFF=x git -C /w diff",
  ]) {
    it(`recusa: ${JSON.stringify(command)}`, () => assert.equal(parseGitRead(command), null));
  }
});

describe("isOwnWorktreeGitRead (#17018)", () => {
  const read = (dir: string, cwd: string) => isOwnWorktreeGitRead(`git -C ${dir} status`, cwd, repo);

  it("aceita o próprio worktree, também de um subdiretório, e o checkout principal no próprio cwd", () => {
    assert.equal(read(worktree, worktree), true);
    assert.equal(read(worktree, `${worktree}/scripts`), true);
    assert.equal(read(repo, repo), true);
  });

  it("recusa outro worktree, o principal visto do worktree, clone aninhado e caminho ausente", () => {
    assert.equal(read(other, worktree), false);
    assert.equal(read(repo, worktree), false);
    assert.equal(read(clone, clone), false);
    assert.equal(read(`${repo}/nao-existe`, worktree), false);
  });

  it("recusa `link/..`, que no texto é o worktree e no disco é outro repo", () => {
    mkdirSync(`${repo}/alheio/sub`, { recursive: true });
    mkdirSync(`${repo}/alheio/.git`);
    symlinkSync(`${repo}/alheio/sub`, `${worktree}/link`, "junction");
    assert.equal(read(`${worktree}/link/..`, worktree), false);
  });

  // No Windows o `..` é colapsado no texto pelo próprio SO.
  it("recusa gitdir cujo `..` sai dos worktrees do repo por symlink", { skip: process.platform === "win32" }, () => {
    const forged = `${repo}/forjado`;
    mkdirSync(`${forged}/fora/sub`, { recursive: true });
    mkdirSync(`${forged}/fora/agent-a`);
    symlinkSync(`${forged}/fora/sub`, `${repo}/.git/worktrees/link`);
    writeFileSync(`${forged}/.git`, `gitdir: ${repo}/.git/worktrees/link/../agent-a\n`);
    assert.equal(read(forged, forged), false);
  });
});

describe("decide: exceção somente-leitura (#17018)", () => {
  const now = Date.now();
  mkdirSync(`${repo}/data/overnight`, { recursive: true });
  writeFileSync(
    `${repo}/data/overnight/.active-session-t.s1.json`,
    JSON.stringify({ session_id: "s1", phase: "autonomous", machineTag: "t", started_at: new Date(now).toISOString() }),
  );
  const behavior = (command: string, session_id = "s1") =>
    decide(
      { session_id, cwd: worktree, tool_name: "Bash", tool_input: { command } },
      { repoRoot: repo, machineTag: "t", now },
    )?.hookSpecificOutput.decision.behavior;

  it("aprova a leitura do próprio worktree e segue negando o resto", () => {
    assert.equal(behavior(`git -C ${worktree} status -sb`), "allow");
    assert.equal(behavior(`git -C ${worktree} diff --stat HEAD`), "allow");
    assert.equal(behavior(`git -C ${worktree} diff --output=x`), "deny");
    assert.equal(behavior(`git -C ${other} status`), "deny");
  });

  it("fora da rodada não emite nada", () => {
    assert.equal(behavior(`git -C ${worktree} status`, "s2"), undefined);
  });
});
