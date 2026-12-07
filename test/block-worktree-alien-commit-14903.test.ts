/**
 * #14903 — regressão do #14870 no guard de commit alheio
 * (`.claude/hooks/block-worktree-alien-commit.mjs`): desde que o
 * `tokenizeShell` consome o `${ … }` sem aspas inteiro (`skipParamExpansion`),
 * só os `$( … )` e crases do nível de cima da expansão eram reportados. O
 * ramo de aspas duplas chamava `skipDoubleQuoted` sem callback, e em
 * `echo ${x:-"$(git -C ../wt commit -m a)"}` (com `x` indefinido o bash
 * executa o commit em `../wt`) o hook não via `git commit` nenhum.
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

const base = resolve(tmpdir(), "base-14903");
const wt = [resolve(base, "../wt")];
const C = "git -C ../wt commit -m a";

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function denyReason(command: string, cwd: string, sessionId: string): string | undefined {
  const res = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, session_id: sessionId, cwd }),
    encoding: "utf8",
  });
  const out = (res.stdout ?? "").trim();
  return out ? JSON.parse(out).hookSpecificOutput?.permissionDecisionReason : undefined;
}

function assertCommitAt(c: string, dirs: string[]): void {
  assert.equal(commandHasGitCommit(c), true, JSON.stringify(c));
  assert.deepEqual(commitTargetDirs(c, base), dirs, JSON.stringify(c));
}

describe("#14903: `$( … )` e crase entre aspas dentro de `${ … }`", () => {
  it("formas da issue: aspas duplas dentro de `${…}` sem aspas", () => {
    assertCommitAt(`echo \${x:-"$(${C})"}`, wt);
    assertCommitAt(`echo \${x:-"\`${C}\`"}`, wt);
  });

  it("variantes: texto em volta, outros operadores, `${` aninhado", () => {
    assertCommitAt(`echo \${x:-"a $(${C}) b"}`, wt);
    assertCommitAt(`echo \${x:+"$(${C})"}`, wt);
    assertCommitAt(`echo \${x:="$(${C})"}`, wt);
    assertCommitAt(`echo \${x:-"\${y:-$(${C})}"}`, wt);
    assertCommitAt(`echo \${x:-"a" "$(${C})"}`, wt);
    // Crase com aspas duplas próprias dentro.
    assertCommitAt(`echo \${x:-"\`git -C "../wt" commit -m a\`"}`, wt);
    // Crase entre aspas duplas: `\"` perde a barra (`backtickBody(…, true)`).
    assertCommitAt(`echo \${x:-"\`git -C \\"../wt\\" commit -m a\`"}`, wt);
    // O `cd` de dentro da substituição vale para o commit de dentro.
    assertCommitAt(`echo \${x:-"$(cd ../wt; git commit -m a)"}`, wt);
  });

  it("variantes: dentro de `\"…\"` e dentro de `$( … )`", () => {
    assertCommitAt(`echo "\${x:-"$(${C})"}"`, wt);
    assertCommitAt(`echo "\${x:-"\`${C}\`"}"`, wt);
    // Em `"${…}"` o `'` é literal (F1 da PR #14883): a substituição roda.
    assertCommitAt(`echo "\${x:-'$(${C})'}"`, wt);
    assertCommitAt(`echo "\${x:-'\`${C}\`'}"`, wt);
    assertCommitAt(`echo "$(echo \${x:-"$(${C})"})"`, wt);
    assertCommitAt(`y=$(echo \${x:-"$(${C})"})`, wt);
    assertCommitAt(`(cd ../wt; echo \${x:-"$(git commit -m a)"})`, wt);
  });

  it("controles: aspas simples fora de `\"…\"` não expandem", () => {
    for (const c of [
      `echo \${x:-'$(${C})'}`,
      `echo \${x:-'\`${C}\`'}`,
      `echo \${x:-"\\$(${C})"}`,
      `echo \${x:-"git commit"}`,
      `echo \${x:-"$((1+2))"}`,
    ]) {
      assert.equal(commandHasGitCommit(c), false, JSON.stringify(c));
    }
  });

  it("controles: o que a #14870 cobre segue igual", () => {
    assertCommitAt(`echo \${x:-$(${C})}`, wt);
    assertCommitAt(`echo \${x:-\`${C}\`}`, wt);
    assertCommitAt(`echo \${y#)}; ${C}`, wt);
    assertCommitAt(`echo \${x:-"a)"}; ${C}`, wt);
    assertCommitAt(`echo "\${MSG:-don't}" ; ${C}`, wt);
    assertCommitAt("git commit -m ${MSG:-x}", [base]);
    assertCommitAt('git commit -m "${MSG:-"$(echo a)"}"', [base]);
  });

  it("custo linear com muitas aspas aninhadas em `${`", () => {
    for (const c of [
      "echo " + '${x:-"'.repeat(5000) + `; ${C}`,
      "echo " + '${x:-"$(a)"}'.repeat(5000) + `; ${C}`,
    ]) {
      const t0 = performance.now();
      commandHasGitCommit(c);
      const ms = performance.now() - t0;
      assert.ok(ms < 1000, `${ms.toFixed(0)} ms`);
    }
  });

  it("hook: a forma da issue com commit no worktree alheio é negada", () => {
    const tmp = mkdtempSync(join(tmpdir(), "alien-commit-14903-"));
    try {
      const mainRepo = join(tmp, "main");
      const wtDir = join(tmp, "wt");
      mkdirSync(mainRepo, { recursive: true });
      git(["init", "-q"], mainRepo);
      git(["config", "user.email", "test@example.com"], mainRepo);
      git(["config", "user.name", "Test"], mainRepo);
      writeFileSync(join(mainRepo, "README.md"), "x");
      git(["add", "."], mainRepo);
      git(["commit", "-q", "-m", "init"], mainRepo);
      git(["branch", "develop/fix-14903"], mainRepo);
      git(["worktree", "add", "-q", wtDir, "develop/fix-14903"], mainRepo);
      const toplevel = resolve(git(["rev-parse", "--show-toplevel"], wtDir));
      claimWorktree(toplevel, "sessao-dona", mainRepo, "develop/fix-14903");
      const cases = [
        `echo \${x:-"$(git -C '${wtDir}' commit -m x)"}`,
        `echo \${x:-"\`git -C '${wtDir}' commit -m x\`"}`,
      ];
      for (const c of cases) {
        assert.equal(denyReason(c, mainRepo, "outra-sessao"), BLOCK_REASON_CLAIM, c);
        assert.equal(denyReason(c, mainRepo, "sessao-dona"), undefined, c);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
