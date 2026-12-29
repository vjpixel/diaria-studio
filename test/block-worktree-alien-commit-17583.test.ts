/**
 * #17583 — com tag e branch de mesmo nome, `git rev-parse --abbrev-ref HEAD`
 * devolve `heads/<branch>`: o guard de commit alheio negava o commit da própria
 * dona da claim, e o resultado mudava conforme o git estourasse o prazo.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { claimWorktree } from "../scripts/lib/session-registry.ts";

const REPO = resolve(fileURLToPath(new URL("..", import.meta.url)));
const HOOK = join(REPO, ".claude", "hooks", "block-worktree-alien-commit.mjs");
const { getHeadState }: { getHeadState: (root: string) => { kind: string; name?: string } } = await import(
  pathToFileURL(HOOK).href
);

const BRANCH = "develop/fix-17583";

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function withWorktree(run: (wt: string, mainRepo: string) => void): void {
  const tmp = mkdtempSync(join(tmpdir(), "alien-commit-17583-"));
  try {
    const mainRepo = join(tmp, "main");
    const wt = join(tmp, "wt");
    mkdirSync(mainRepo, { recursive: true });
    git(["init", "-q"], mainRepo);
    git(["config", "user.email", "test@example.com"], mainRepo);
    git(["config", "user.name", "Test"], mainRepo);
    git(["config", "commit.gpgsign", "false"], mainRepo);
    git(["config", "tag.gpgsign", "false"], mainRepo);
    writeFileSync(join(mainRepo, "README.md"), "x");
    git(["add", "."], mainRepo);
    git(["commit", "-q", "-m", "init"], mainRepo);
    git(["branch", BRANCH], mainRepo);
    git(["worktree", "add", "-q", wt, BRANCH], mainRepo);
    git(["tag", BRANCH], mainRepo);
    run(wt, mainRepo);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

describe("#17583: tag homônima da branch", () => {
  it("getHeadState devolve a branch sem `heads/`; destacado segue destacado", () => {
    withWorktree((wt) => {
      assert.deepEqual(getHeadState(wt), { kind: "branch", name: BRANCH });
      git(["checkout", "-q", "--detach"], wt);
      assert.deepEqual(getHeadState(wt), { kind: "detached" });
    });
  });

  it("o hook não nega o commit da dona da claim", () => {
    withWorktree((wt, mainRepo) => {
      claimWorktree(resolve(git(["rev-parse", "--show-toplevel"], wt)), "sessao-dona", mainRepo, BRANCH);
      const res = spawnSync(process.execPath, [HOOK], {
        input: JSON.stringify({
          tool_name: "Bash",
          tool_input: { command: "git commit -m x" },
          session_id: "sessao-dona",
          cwd: wt,
        }),
        encoding: "utf8",
      });
      assert.equal(res.status, 0, res.stderr);
      assert.equal((res.stdout ?? "").trim(), "");
    });
  });

  it("claim-worktree grava a branch sem `heads/`", () => {
    withWorktree((wt, mainRepo) => {
      const cli = join(REPO, "scripts", "lib", "session-registry.ts");
      const res = spawnSync(
        process.execPath,
        ["--import", import.meta.resolve("tsx"), cli, "claim-worktree", "--path", wt, "--session-id", "sessao-dona"],
        { cwd: mainRepo, encoding: "utf8" },
      );
      assert.equal(res.status, 0, res.stdout + res.stderr);
      assert.match(res.stdout, new RegExp(`branch=${BRANCH}\\s*$`, "m"));
    });
  });
});
