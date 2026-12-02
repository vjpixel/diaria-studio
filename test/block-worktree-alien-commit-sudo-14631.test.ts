/**
 * #14631 — spec de opções do `sudo` em `LOCAL_GIT_WRAPPERS`
 * (`.claude/hooks/block-worktree-alien-commit.mjs`).
 *
 * Antes: `-c class` (e `-a type`) não constavam como opções com valor, e `-h`
 * constava como se sempre consumisse a palavra seguinte. Em
 * `sudo -c x git -C <wt> commit` o `x` era lido como o comando repassado e o
 * commit alheio passava (fail-open). No getopt do sudo 1.9
 * ("+Aa:BbC:c:D:Eeg:Hh::iKklNnPp:R:r:SsT:t:U:u:Vv"), `-h` tem valor opcional e
 * só colado (`-hhost`): `sudo -h` sozinho é o help.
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
// Import dinâmico por URL: o hook é `.mjs` sem declaração de tipos (TS7016).
const hookModule: {
  commandHasGitCommit: (command: string) => boolean;
  commitTargetDirs: (command: string, baseCwd: string, platform?: string) => string[];
  BLOCK_REASON_CLAIM: string;
} = await import(pathToFileURL(HOOK).href);
const { commandHasGitCommit, commitTargetDirs, BLOCK_REASON_CLAIM } = hookModule;

const base = resolve(tmpdir(), "base-14631");
const wt = [resolve(base, "../wt")];

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function setup(): { tmp: string; mainRepo: string; wt: string; toplevel: string } {
  const tmp = mkdtempSync(join(tmpdir(), "alien-commit-14631-"));
  const mainRepo = join(tmp, "main");
  const wtDir = join(tmp, "wt");
  mkdirSync(mainRepo, { recursive: true });
  git(["init", "-q"], mainRepo);
  git(["config", "user.email", "test@example.com"], mainRepo);
  git(["config", "user.name", "Test"], mainRepo);
  writeFileSync(join(mainRepo, "README.md"), "x");
  git(["add", "."], mainRepo);
  git(["commit", "-q", "-m", "init"], mainRepo);
  git(["branch", "develop/fix-14631"], mainRepo);
  git(["worktree", "add", "-q", wtDir, "develop/fix-14631"], mainRepo);
  const toplevel = resolve(git(["rev-parse", "--show-toplevel"], wtDir));
  return { tmp, mainRepo, wt: wtDir, toplevel };
}

function denyReason(command: string, cwd: string, sessionId: string): string | undefined {
  const res = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, session_id: sessionId, cwd }),
    encoding: "utf8",
  });
  const out = (res.stdout ?? "").trim();
  return out ? JSON.parse(out).hookSpecificOutput?.permissionDecisionReason : undefined;
}

describe("#14631: opções do sudo que levam valor", () => {
  it("`sudo -c class` e `-a type` consomem o valor antes do git", () => {
    for (const c of [
      "sudo -c x git -C ../wt commit -m x",
      "sudo -cx git -C ../wt commit -m x",
      "sudo --login-class x git -C ../wt commit -m x",
      "sudo --login-class=x git -C ../wt commit -m x",
      "sudo -a x git -C ../wt commit -m x",
      "sudo --auth-type x git -C ../wt commit -m x",
      "sudo -u root -c x git -C ../wt commit -m x",
      "npx tsx scripts/x.ts -- sudo -c x git -C ../wt commit -m x",
    ]) {
      assert.equal(commandHasGitCommit(c), true, c);
      assert.deepEqual(commitTargetDirs(c, base), wt, c);
    }
  });

  it("`sudo -h` sozinho é help: não consome a palavra seguinte nem quebra", () => {
    assert.equal(commandHasGitCommit("sudo -h"), false);
    assert.deepEqual(commitTargetDirs("sudo -h", base), []);
    // `-h` sem valor colado: o git logo depois segue sendo o comando.
    assert.equal(commandHasGitCommit("sudo -h git -C ../wt commit -m x"), true);
    assert.deepEqual(commitTargetDirs("sudo -h git -C ../wt commit -m x", base), wt);
    // `-hhost`: o valor vem colado, e o `t` de "host" não é lido como `-t type`.
    assert.equal(commandHasGitCommit("sudo -hhost git -C ../wt commit -m x"), true);
    assert.deepEqual(commitTargetDirs("sudo -hhost git -C ../wt commit -m x", base), wt);
    // Forma longa leva valor obrigatório.
    assert.deepEqual(commitTargetDirs("sudo --host h git -C ../wt commit -m x", base), wt);
  });

  it("hook: `sudo -c x git -C <wt-alheio> commit` é negado", () => {
    const { tmp, mainRepo, wt: wtDir, toplevel } = setup();
    try {
      claimWorktree(toplevel, "sessao-dona", mainRepo, "develop/fix-14631");
      for (const c of [`sudo -c x git -C "${wtDir}" commit -m x`, `sudo -a x git -C "${wtDir}" commit -m x`]) {
        assert.equal(denyReason(c, mainRepo, "outra-sessao"), BLOCK_REASON_CLAIM, c);
        assert.equal(denyReason(c, mainRepo, "sessao-dona"), undefined, c);
      }
      // `sudo -h` sozinho não é commit: nada a negar, e o hook não quebra.
      assert.equal(denyReason("sudo -h", mainRepo, "outra-sessao"), undefined);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
