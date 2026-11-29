/**
 * #14448 — `shellEntries` do guard `.claude/hooks/block-worktree-alien-commit.mjs`
 * não tratava heredoc:
 *
 * 1. um apóstrofo no corpo (`fix: don't break X`) abria uma aspa sem par que
 *    engolia o resto do comando, inclusive o `git commit -F` seguinte, e o
 *    commit alheio passava (`appliesTo` devolvia `false`);
 * 2. uma linha do corpo como `cd X` ou `git -C ../wt commit` era lida como
 *    comando e gerava alvo fantasma (deny falso possível).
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
  appliesTo: (payload: unknown) => boolean;
  splitHeredocCloseParen: (command: string) => string;
  BLOCK_REASON_CLAIM: string;
} = await import(pathToFileURL(HOOK).href);
const { commandHasGitCommit, commitTargetDirs, appliesTo, splitHeredocCloseParen, BLOCK_REASON_CLAIM } = hookModule;

const INCIDENT = "cat > /tmp/msg <<'EOF'\nfix: don't break X\nEOF\ngit commit -F /tmp/msg";

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function setup(): { tmp: string; mainRepo: string; wt: string; toplevel: string } {
  const tmp = mkdtempSync(join(tmpdir(), "alien-commit-14448-"));
  const mainRepo = join(tmp, "main");
  const wt = join(tmp, "wt");
  mkdirSync(mainRepo, { recursive: true });
  git(["init", "-q"], mainRepo);
  git(["config", "user.email", "test@example.com"], mainRepo);
  git(["config", "user.name", "Test"], mainRepo);
  writeFileSync(join(mainRepo, "README.md"), "x");
  git(["add", "."], mainRepo);
  git(["commit", "-q", "-m", "init"], mainRepo);
  git(["branch", "develop/fix-14448"], mainRepo);
  git(["worktree", "add", "-q", wt, "develop/fix-14448"], mainRepo);
  const toplevel = resolve(git(["rev-parse", "--show-toplevel"], wt));
  return { tmp, mainRepo, wt, toplevel };
}

function hook(command: string, cwd: string, sessionId: string): string {
  const res = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, session_id: sessionId, cwd }),
    encoding: "utf8",
  });
  return (res.stdout ?? "").trim();
}

function denyReason(out: string): string | undefined {
  return out ? JSON.parse(out).hookSpecificOutput?.permissionDecisionReason : undefined;
}

describe("#14448: corpo de heredoc não esconde o git commit seguinte", () => {
  it("apóstrofo no corpo não engole o git commit -F", () => {
    assert.equal(commandHasGitCommit(INCIDENT), true);
    assert.equal(appliesTo({ tool_name: "Bash", tool_input: { command: INCIDENT } }), true);
    // Variante <<- com corpo indentado e delimitador sem aspas.
    assert.equal(commandHasGitCommit("cat > m <<-EOF\n\tit's done\n\tEOF\ngit commit -F m"), true);
  });

  it("git commit -m \"$(cat <<'EOF' … don't … EOF )\" continua detectado (review)", () => {
    assert.equal(commandHasGitCommit("git commit -m \"$(cat <<'EOF'\nfix: don't break X\nEOF\n)\""), true);
  });

  it("fim do heredoc colado no ) da substituição (EOF)) não apaga o git commit seguinte (review)", () => {
    const base = resolve(tmpdir(), "base-14448");
    const cmd = "x=$(cat <<EOF\nbody don't\nEOF)\ngit -C ../wt commit -m x";
    assert.equal(commandHasGitCommit(cmd), true);
    assert.deepEqual(commitTargetDirs(cmd, base), [resolve(base, "../wt")]);
    // Variante <<- com o fim indentado.
    assert.equal(commandHasGitCommit("x=$(cat <<-EOF\n\tbody\n\tEOF)\ngit commit -m x"), true);
    // A linha EOF) separa só o fim: o corpo segue fora da leitura.
    assert.equal(splitHeredocCloseParen("x=$(cat <<EOF\nbody\nEOF)\nls"), "x=$(cat <<EOF\nbody\nEOF\n)\nls");
  });

  it("git commit só dentro do corpo de heredoc não é comando", () => {
    assert.equal(commandHasGitCommit("cat > notas.md <<'EOF'\ngit commit -m x\nEOF"), false);
  });

  it("hook: heredoc com apóstrofo + git commit -F num worktree de outra sessão é negado", () => {
    const { tmp, mainRepo, wt, toplevel } = setup();
    try {
      claimWorktree(toplevel, "sessao-dona", mainRepo, "develop/fix-14448");
      assert.equal(denyReason(hook(INCIDENT, wt, "outra-sessao")), BLOCK_REASON_CLAIM);
      assert.equal(hook(INCIDENT, wt, "sessao-dona"), "", "a dona commita");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("#14448: linha do corpo de heredoc não gera alvo fantasma", () => {
  it("cd X e git -C ../wt commit dentro do corpo não mudam o alvo", () => {
    const base = resolve(tmpdir(), "base-14448");
    const body = "cat > /tmp/msg <<'EOF'\ncd /outro/lugar\ngit -C ../wt commit -m y\nEOF\ngit commit -F /tmp/msg";
    assert.deepEqual(commitTargetDirs(body, base), [base]);
  });

  it("hook: corpo citando git -C <wt> commit, rodado do checkout principal, não é negado", () => {
    const { tmp, mainRepo, wt, toplevel } = setup();
    try {
      claimWorktree(toplevel, "sessao-dona", mainRepo, "develop/fix-14448");
      const cmd = `cat > /tmp/notas <<'EOF'\ncd "${wt}"\ngit -C "${wt}" commit -m y\nEOF\ngit commit -m z`;
      assert.equal(hook(cmd, mainRepo, "outra-sessao"), "");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
