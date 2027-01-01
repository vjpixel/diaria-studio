/**
 * #18192 — a idade do worktree sai do conteúdo de `logs/HEAD`, não do mtime
 * (a manutenção do git regrava o reflog de todos os worktrees de uma vez).
 * Tudo em repositório temporário.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getWorktreeLastActivityMsSafe,
  parseLastReflogEntryMs,
  selectPushedCleanForRemoval,
} from "../scripts/cleanup-merged-worktrees.ts";
import { gitEnv } from "../scripts/lib/git-env.ts";

const DAY = 24 * 60 * 60 * 1000;
const OLD_S = Math.floor((Date.now() - 20 * DAY) / 1000);

function git(cwd: string, args: string[], extra: NodeJS.ProcessEnv = {}): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...gitEnv(), ...extra } });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

/** Worktree parado há 20 dias cujo `logs/HEAD` foi regravado agora. */
function withIdleWorktree(fn: (wt: string, reflog: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "reflog-18192-"));
  try {
    const repo = join(root, "repo");
    const wt = join(root, "wt");
    mkdirSync(repo);
    const date = `${OLD_S} +0000`;
    const env = { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
    git(repo, ["init", "-q"]);
    git(repo, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x"], env);
    git(repo, ["-c", "user.name=t", "-c", "user.email=t@t", "worktree", "add", "-q", "-b", "b", wt], env);
    const gitDir = git(wt, ["rev-parse", "--absolute-git-dir"]);
    const reflog = join(gitDir, "logs", "HEAD");
    const now = new Date();
    utimesSync(wt, OLD_S, OLD_S);
    utimesSync(join(gitDir, "HEAD"), OLD_S, OLD_S);
    utimesSync(reflog, now, now);
    fn(wt, reflog);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const selected = (wt: string): number =>
  selectPushedCleanForRemoval(
    [{ path: wt, branch: "b", locked: false }],
    [],
    () => true,
    getWorktreeLastActivityMsSafe,
    () => false,
    Date.now(),
  ).length;

describe("getWorktreeLastActivityMsSafe (#18192)", () => {
  it("mtime de agora em logs/HEAD com última entrada antiga conta como parado", () => {
    withIdleWorktree((wt) => {
      assert.equal(getWorktreeLastActivityMsSafe(wt), OLD_S * 1000);
      assert.equal(selected(wt), 1);
    });
  });

  it("última entrada recente mantém o worktree como em uso", () => {
    withIdleWorktree((wt, reflog) => {
      const nowS = Math.floor(Date.now() / 1000);
      const line = readFileSync(reflog, "utf8").trimEnd().split("\n").pop()!.replace(`> ${OLD_S} `, `> ${nowS} `);
      writeFileSync(reflog, `${readFileSync(reflog, "utf8")}${line}\n`);
      utimesSync(wt, OLD_S, OLD_S);
      assert.equal(getWorktreeLastActivityMsSafe(wt), nowS * 1000);
      assert.equal(selected(wt), 0);
    });
  });

  for (const [caso, content] of [
    ["vazio", ""],
    ["sem timestamp", "lixo\n"],
  ]) {
    it(`logs/HEAD ${caso}: idade indeterminada, preserva`, (t) => {
      const warn = t.mock.method(console, "warn", () => {});
      withIdleWorktree((wt, reflog) => {
        writeFileSync(reflog, content);
        assert.equal(getWorktreeLastActivityMsSafe(wt), null);
        assert.match(String(warn.mock.calls[0]?.arguments[0]), new RegExp(`logs/HEAD ${caso}`)); // #18204
        assert.equal(selected(wt), 0);
      });
    });
  }

  it("logs/HEAD ilegível: idade indeterminada, preserva", () => {
    withIdleWorktree((wt, reflog) => {
      rmSync(reflog);
      mkdirSync(reflog); // EISDIR na leitura, vale mesmo como root
      assert.equal(getWorktreeLastActivityMsSafe(wt), null);
    });
  });

  it("parser: usa a última linha, com ou sem mensagem", () => {
    const line = (s: number, msg: string) => `${"0".repeat(40)} ${"1".repeat(40)} A B <a@b> ${s} -0300${msg}`;
    assert.equal(parseLastReflogEntryMs(`${line(1, "\tx")}\n${line(2, "")}\n`), 2000);
    assert.equal(parseLastReflogEntryMs(`${line(1, "\tx")}\ntruncada`), null);
  });
});
