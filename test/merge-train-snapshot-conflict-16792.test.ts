/**
 * #16792: duas PRs no mesmo playbook conflitam só no snapshot do orchestrator.
 * O trem regenera o arquivo e segue. Git real num repositório temporário.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gitEnv } from "../scripts/lib/git-env.ts";
import { buildIntegrationBranch, createRealTrainRunner } from "../scripts/lib/merge-train-live.ts";
import type { TrainPrInfo } from "../scripts/lib/merge-train.ts";
import { orchestratorFileRepoPath } from "../scripts/lib/orchestrator-files.ts";
import {
  buildSnapshot,
  parseSnapshot,
  playbooksTouched,
  regenerateSnapshot,
  serializeSnapshot,
  SNAPSHOT_REPO_PATH,
} from "../scripts/lib/orchestrator-snapshot.ts";
import { printPlan } from "../scripts/plan-merge-train.ts";

const FILE = "orchestrator-stage-2.md";
const PLAYBOOK = orchestratorFileRepoPath(FILE);
const BASE = Array.from({ length: 12 }, (_, i) => `linha ${i}`).join("\n") + "\n";
const snapshotOf = (content: string): string => serializeSnapshot([FILE], buildSnapshot([FILE], { [FILE]: content }));

/** Repo com origin, `master` já contendo a mudança de A, e a branch `pr-b`. */
function makeRepo(extra: { conflictingFile?: boolean } = {}): { root: string; main: string; git: (...a: string[]) => string } {
  const root = mkdtempSync(join(tmpdir(), "snap-16792-"));
  const origin = join(root, "origin.git");
  const main = join(root, "main");
  const run = (cwd: string, args: string[]): string => {
    const r = spawnSync("git", args, { cwd, encoding: "utf8", env: gitEnv() });
    assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout;
  };
  run(root, ["init", "-q", "--bare", "-b", "master", origin]);
  run(root, ["clone", "-q", origin, main]);
  const git = (...a: string[]): string => run(main, a);
  git("config", "user.name", "Trem Teste");
  git("config", "user.email", "trem@diar.ia.br");
  git("config", "commit.gpgsign", "false");
  git("config", "core.autocrlf", "false");
  mkdirSync(dirname(join(main, PLAYBOOK)), { recursive: true });
  mkdirSync(dirname(join(main, SNAPSHOT_REPO_PATH)), { recursive: true });
  const commit = (playbook: string, message: string): void => {
    writeFileSync(join(main, PLAYBOOK), playbook);
    writeFileSync(join(main, SNAPSHOT_REPO_PATH), snapshotOf(playbook));
    if (extra.conflictingFile) writeFileSync(join(main, "codigo.txt"), `${message}\n`);
    git("add", "-A");
    git("commit", "-q", "-m", message);
  };
  git("checkout", "-q", "-B", "master");
  commit(BASE, "base");
  git("push", "-q", "origin", "master");
  git("checkout", "-q", "-b", "pr-b");
  commit(BASE.replace("linha 10", "linha 10 B"), "pr b");
  git("push", "-q", "origin", "pr-b");
  git("checkout", "-q", "master");
  commit(BASE.replace("linha 1\n", "linha 1 A\n"), "pr a");
  git("push", "-q", "origin", "master");
  return { root, main, git };
}

const info = { pr: 2, headRefName: "pr-b", title: "b", issueNumbers: [] } as TrainPrInfo;

describe("trem de merge: conflito no snapshot do orchestrator (#16792)", () => {
  it("conflito só no snapshot: regenera a partir do playbook mergeado e segue", () => {
    const { root, main, git } = makeRepo();
    try {
      const res = buildIntegrationBranch(createRealTrainRunner(main, process.platform, spawnSync, join(root, "copias")), { prs: [2] }, [info], { baseBranch: "master", branchName: "merge-train/x", mainCwd: main });
      assert.equal(res.ok, true, res.error);
      const merged = git("show", `merge-train/x:${PLAYBOOK}`);
      assert.ok(merged.includes("linha 1 A") && merged.includes("linha 10 B"));
      assert.equal(git("show", `merge-train/x:${SNAPSHOT_REPO_PATH}`), snapshotOf(merged));
      git("worktree", "remove", "--force", res.worktreePath);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("conflito também em outro arquivo: continua sendo conflito da PR", () => {
    const { root, main, git } = makeRepo({ conflictingFile: true });
    try {
      const res = buildIntegrationBranch(createRealTrainRunner(main, process.platform, spawnSync, join(root, "copias")), { prs: [2] }, [info], { baseBranch: "master", branchName: "merge-train/y", mainCwd: main });
      assert.equal(res.ok, false);
      assert.equal(res.conflictOnPr, 2);
      git("worktree", "remove", "--force", res.worktreePath);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("regenerateSnapshot / colisão de playbook (#16792)", () => {
  it("une as chaves dos dois lados, omite playbook apagado e recusa lado ilegível", () => {
    const novo = "orchestrator-stage-novo.md";
    const theirs = serializeSnapshot([FILE, novo], buildSnapshot([FILE, novo], { [FILE]: "x\n", [novo]: "n\n" }));
    const read = (p: string): string | null => (p === PLAYBOOK ? "final\n" : null);
    assert.deepEqual(Object.keys(parseSnapshot(regenerateSnapshot(snapshotOf("y\n"), theirs, read) ?? "")), [FILE]);
    const all = regenerateSnapshot(snapshotOf("y\n"), theirs, () => "final\n") ?? "";
    assert.deepEqual(Object.keys(parseSnapshot(all)), [FILE, novo]);
    assert.equal(regenerateSnapshot("<<<<<<< lixo", theirs, read), null);
  });

  it("duas PRs no mesmo playbook ficam em lotes separados e o plano diz qual", () => {
    const files = [PLAYBOOK, SNAPSHOT_REPO_PATH];
    assert.deepEqual(playbooksTouched(files), [FILE]);
    const out = printPlan([{ pr: 1, files }, { pr: 2, files }], 3);
    assert.match(out, /2 lote\(s\) composto/);
    assert.match(out, new RegExp(`colisão de playbook ${FILE}: PRs #1, #2`));
  });
});
