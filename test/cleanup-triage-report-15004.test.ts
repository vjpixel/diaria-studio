/**
 * #15004 — a triagem dos preservados era um 2º comando no fim da Fase 2 e ficou
 * sem rodar (261206d). Agora sai do próprio CLI do cleanup.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const repo = fileURLToPath(new URL("..", import.meta.url));

test("CLI do cleanup imprime a triagem dos preservados, sem descartar", () => {
  const root = mkdtempSync(join(tmpdir(), "triage-15004-"));
  try {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
    git("init", "-q");
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "x");
    const wt = join(root, ".claude", "worktrees", "sujo");
    git("worktree", "add", "-q", "--detach", wt);
    writeFileSync(join(wt, "novo.txt"), "trabalho não commitado");

    const out = execFileSync(
      process.execPath,
      ["--import", "tsx", "scripts/cleanup-merged-worktrees.ts", "--root", root],
      { cwd: repo, encoding: "utf8", stdio: "pipe" },
    );

    assert.match(out, /# Triagem de worktrees preservados/);
    assert.match(out, /\| sujo \| \(detached\) \|/);
    assert.ok(existsSync(join(wt, "novo.txt")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
