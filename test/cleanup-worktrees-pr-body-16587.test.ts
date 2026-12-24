import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isWorktreeDirtySafe,
  runMainWithCheckers,
  type WorktreeEntry,
} from "../scripts/cleanup-merged-worktrees.ts";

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
    assert.equal(isWorktreeDirtySafe(dir, { ignorePrBody: true }), false);
    assert.equal(isWorktreeDirtySafe(dir), true, "sem prova de entrega, preserva");
  });

  it("outro arquivo não rastreado, mesmo junto de um pr-body, preserva", () => {
    for (const outro of ["notas.md", "pr-body-1.txt", "meu-pr-body.md"]) {
      const dir = repo();
      writeFileSync(join(dir, "pr-body-1.md"), "x");
      writeFileSync(join(dir, outro), "x");
      assert.equal(isWorktreeDirtySafe(dir, { ignorePrBody: true }), true, outro);
    }
  });

  it("pr-body fora da raiz preserva", () => {
    const dir = repo();
    mkdirSync(join(dir, "docs"));
    writeFileSync(join(dir, "docs", "pr-body-1.md"), "x");
    assert.equal(isWorktreeDirtySafe(dir, { ignorePrBody: true }), true);
  });

  it("pr-body rastreado e modificado, ou só no índice, preserva", () => {
    const dir = repo(["pr-body-1.md"]);
    writeFileSync(join(dir, "pr-body-1.md"), "2\n");
    assert.equal(isWorktreeDirtySafe(dir, { ignorePrBody: true }), true);
    const staged = repo();
    writeFileSync(join(staged, "pr-body-2.md"), "x");
    execFileSync("git", ["add", "pr-body-2.md"], { cwd: staged });
    assert.equal(isWorktreeDirtySafe(staged, { ignorePrBody: true }), true);
  });
});

describe("#16587 — a exceção do pr-body só vale com a entrega provada", () => {
  const branch = "overnight/fix-1-x";
  const run = (kind: "merged" | "train" | "pushed") => {
    const root = repo();
    const wt = repo();
    writeFileSync(join(wt, "pr-body-1.md"), "x");
    const removed: string[] = [];
    const entry = (path: string, b: string): WorktreeEntry => ({ path, branch: b, locked: false });
    runMainWithCheckers({}, root, {
      isMerged: () => kind === "merged",
      hasOpenPr: () => false,
      branchExistsLocally: () => true,
      issueClosedAtMs: () => null,
      listWorktrees: () => [entry(root, "master"), entry(wt, branch)],
      listActiveSessions: () => ({ sessions: [], readable: true }),
      listProcesses: () => [],
      isWorktreeDirty: (p, o) => isWorktreeDirtySafe(p, o),
      isHeadOnRemote: () => true,
      lastActivityMs: () => 0,
      headSha: () => "a".repeat(40),
      isTrainClosedUnit: () => kind === "train",
      removeWorktree: (p) => {
        removed.push(p);
        return { ok: true };
      },
      removeWorktreeDir: () => ({ dirRemoved: true, errors: [] }),
      findHusks: () => [],
    });
    return removed.length;
  };

  it("mergeado ou fechado pelo trem: removido", () => {
    assert.equal(run("merged"), 1);
    assert.equal(run("train"), 1);
  });

  it("só HEAD no remoto e parado (selectPushedCleanForRemoval): preservado", () => {
    assert.equal(run("pushed"), 0);
  });
});
