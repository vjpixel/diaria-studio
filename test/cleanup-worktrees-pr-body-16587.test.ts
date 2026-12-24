import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isWorktreeDirtySafe } from "../scripts/cleanup-merged-worktrees.ts";

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function repo(tracked: string[] = []): string {
  const dir = mkdtempSync(join(tmpdir(), "wt-16587-"));
  dirs.push(dir);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  for (const f of ["a.txt", ...tracked]) writeFileSync(join(dir, f), "1\n");
  git("add", ".");
  git("commit", "-q", "--no-gpg-sign", "-m", "init");
  return dir;
}

describe("#16587 — pr-body esquecido na raiz não é trabalho pendente", () => {
  it("só pr-body*.md não rastreado na raiz → limpo", () => {
    const dir = repo();
    writeFileSync(join(dir, "pr-body-16382-7421.md"), "x");
    writeFileSync(join(dir, "pr-body.md"), "x");
    assert.equal(isWorktreeDirtySafe(dir), false);
  });

  it("outro arquivo não rastreado, mesmo junto de um pr-body, preserva", () => {
    for (const outro of ["notas.md", "pr-body-1.txt", "meu-pr-body.md"]) {
      const dir = repo();
      writeFileSync(join(dir, "pr-body-1.md"), "x");
      writeFileSync(join(dir, outro), "x");
      assert.equal(isWorktreeDirtySafe(dir), true, outro);
    }
  });

  it("pr-body fora da raiz preserva", () => {
    const dir = repo();
    mkdirSync(join(dir, "docs"));
    writeFileSync(join(dir, "docs", "pr-body-1.md"), "x");
    assert.equal(isWorktreeDirtySafe(dir), true);
  });

  it("pr-body rastreado e modificado, ou só no índice, preserva", () => {
    const dir = repo(["pr-body-1.md"]);
    writeFileSync(join(dir, "pr-body-1.md"), "2\n");
    assert.equal(isWorktreeDirtySafe(dir), true);
    const staged = repo();
    writeFileSync(join(staged, "pr-body-2.md"), "x");
    execFileSync("git", ["add", "pr-body-2.md"], { cwd: staged });
    assert.equal(isWorktreeDirtySafe(staged), true);
  });
});
