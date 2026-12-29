/**
 * #17448: a cópia do trem de merge vai para o disco, não para o `/tmp` (tmpfs
 * com cota no `300`), e sai no sucesso, na falha e depois de processo morto.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import {
  buildIntegrationBranch,
  cleanupIntegrationBranch,
  createRealTrainRunner,
  runMergeTrain,
  type TrainRunner,
} from "../scripts/lib/merge-train-live.ts";
import { makeTrainCopyDir, sweepOrphanTrainCopies } from "../scripts/lib/merge-train-copies.ts";
import type { TrainPrInfo } from "../scripts/lib/merge-train.ts";
import { gitEnv } from "../scripts/lib/git-env.ts";

const infos: TrainPrInfo[] = [
  { pr: 2, headRefName: "pr-b", title: "b", issueNumbers: [] },
  { pr: 3, headRefName: "pr-c", title: "c", issueNumbers: [] },
];

/** Repo com origin e duas branches de PR sem colisão; `copies` é a área das cópias. */
function withRepo(fn: (r: { main: string; copies: string; git: (...a: string[]) => string }) => void | Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "trem-17448-"));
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
  const commit = (file: string): void => {
    writeFileSync(join(main, file), `${file}\n`);
    git("add", "-A");
    git("commit", "-q", "-m", file);
  };
  git("checkout", "-q", "-B", "master");
  commit("base.txt");
  git("push", "-q", "origin", "master");
  for (const branch of ["pr-b", "pr-c"]) {
    git("checkout", "-q", "-b", branch, "master");
    commit(`${branch}.txt`);
    git("push", "-q", "origin", branch);
  }
  git("checkout", "-q", "master");
  return Promise.resolve(fn({ main, copies: join(root, "copias"), git })).finally(() => rmSync(root, { recursive: true, force: true }));
}

const runnerFor = (main: string, copies: string): TrainRunner & { warnings: string[] } => {
  const real = createRealTrainRunner(main, process.platform, spawnSync, copies);
  const warnings: string[] = [];
  return { ...real, warnings, warn: (m) => void warnings.push(m) };
};

const listCopies = (copies: string): string[] => (existsSync(copies) ? readdirSync(copies) : []);

describe("destino da cópia do trem (#17448)", () => {
  it("por padrão é ~/.cache/diaria-rodadas/merge-train, com o PID no nome", () => {
    const home = mkdtempSync(join(tmpdir(), "home-17448-"));
    const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    try {
      const dir = createRealTrainRunner(home).mkTempDir("merge-train-");
      assert.equal(dirname(dir), join(home, ".cache", "diaria-rodadas", "merge-train"));
      assert.match(basename(dir), new RegExp(`^merge-train-${process.pid}-.{6}$`));
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("limpeza da cópia do trem (#17448)", () => {
  const opts = (main: string) => ({ baseBranch: "master", branchName: "merge-train/lote-1-2-3", mainCwd: main });

  it("sucesso: a cópia é montada na área e sai no fechamento", () =>
    withRepo(({ main, copies }) => {
      const runner = runnerFor(main, copies);
      const res = buildIntegrationBranch(runner, { prs: [2, 3] }, infos, opts(main));
      assert.equal(res.ok, true, res.error);
      assert.equal(dirname(res.worktreePath), copies);
      assert.ok(existsSync(join(res.worktreePath, "pr-c.txt")));
      cleanupIntegrationBranch(runner, res.branchName, res.worktreePath, main);
      assert.deepEqual(listCopies(copies), []);
    }));

  it("falha antes do worktree add: a pasta vazia também sai", () =>
    withRepo(({ main, copies }) => {
      const runner = runnerFor(main, copies);
      const res = buildIntegrationBranch(runner, { prs: [2] }, infos, { ...opts(main), baseBranch: "nao-existe" });
      assert.equal(res.ok, false);
      cleanupIntegrationBranch(runner, res.branchName, res.worktreePath, main);
      assert.deepEqual(listCopies(copies), []);
    }));

  it("exceção no meio do lote: runMergeTrain remove a cópia e propaga o erro", () =>
    withRepo(async ({ main, copies, git }) => {
      const real = runnerFor(main, copies);
      let opened = false;
      const runner: TrainRunner = {
        ...real,
        exec(cmd, args, cwd) {
          if (cmd === "git") return real.exec(cmd, args, cwd);
          if (opened) throw new Error("gh explodiu");
          if (cmd === "gh" && args[1] === "create") {
            opened = true;
            assert.equal(listCopies(copies).length, 1);
            return { ok: true, stdout: "https://github.com/x/y/pull/9\n", stderr: "" };
          }
          return { ok: false, stdout: "", stderr: "fake" };
        },
      };
      await assert.rejects(runMergeTrain(runner, { prs: [2, 3] }, infos, { sessionId: "s", kind: "develop", mainCwd: main }), /gh explodiu/);
      assert.equal(opened, true);
      assert.deepEqual(listCopies(copies), []);
      assert.equal(git("branch", "--list", "merge-train/*").trim(), "");
    }));

  it("processo morto no meio: a varredura remove só a cópia do PID morto, com a branch local", () =>
    withRepo(({ main, copies, git }) => {
      const dead = spawnSync(process.execPath, ["-e", ""]).pid;
      const orphan = makeTrainCopyDir("merge-train-", copies, dead);
      git("worktree", "add", "-q", orphan, "-b", "merge-train/lote-1-2", "master");
      const emptyOrphan = makeTrainCopyDir("merge-train-", copies, dead);
      const mine = makeTrainCopyDir("merge-train-", copies);
      git("worktree", "add", "-q", mine, "-b", "merge-train/lote-1-3", "master");
      const foreign = join(copies, "outra-coisa");
      mkdirSync(foreign);

      const removed = sweepOrphanTrainCopies(runnerFor(main, copies), main, copies);

      assert.deepEqual(removed.sort(), [orphan, emptyOrphan].sort());
      assert.deepEqual(listCopies(copies).sort(), [basename(mine), "outra-coisa"].sort());
      assert.equal(git("branch", "--list", "--format=%(refname:short)", "merge-train/*").trim(), "merge-train/lote-1-3");
      assert.ok(!git("worktree", "list").includes(basename(orphan)));
    }));

  it("área que ainda não existe: nada a varrer, sem aviso", () => {
    const runner = runnerFor(tmpdir(), join(tmpdir(), "nao-existe-17448"));
    assert.deepEqual(sweepOrphanTrainCopies(runner, tmpdir(), join(tmpdir(), "nao-existe-17448")), []);
    assert.deepEqual(runner.warnings, []);
  });
});

describe("cleanupIntegrationBranch de dentro de um worktree (#17873)", () => {
  it("remoção parcial resgata para o data/ do checkout principal, não do worktree", () =>
    withRepo(({ main, copies, git }) => {
      const linked = join(copies, "..", "linked");
      git("worktree", "add", "-q", "--detach", linked);
      mkdirSync(join(main, "data"));
      mkdirSync(join(linked, "data"));
      // Sobra da remoção parcial: sem `.git`, com um arquivo que o repo não tem.
      const leftover = join(copies, "merge-train-parcial");
      mkdirSync(leftover, { recursive: true });
      writeFileSync(join(leftover, "so-aqui.txt"), "conteúdo fora do repositório\n");

      const warnings: string[] = [];
      const runner: TrainRunner = {
        ...createRealTrainRunner(main),
        exec: (_cmd, args) =>
          args[0] === "worktree" && args[1] === "remove"
            ? { ok: false, stdout: "", stderr: "falha parcial" }
            : { ok: true, stdout: "", stderr: "" },
        warn: (m) => void warnings.push(m),
      };

      const previous = process.cwd();
      process.chdir(linked);
      try {
        const res = cleanupIntegrationBranch(runner, "merge-train/x", leftover, process.cwd());
        assert.equal(res.ok, true, warnings.join("\n"));
      } finally {
        process.chdir(previous);
      }

      const rescueRoot = join(main, "data", "worktree-rescue");
      assert.equal(existsSync(rescueRoot), true, warnings.join("\n"));
      const saved = readdirSync(rescueRoot, { recursive: true }).map(String);
      assert.ok(saved.some((f) => basename(f) === "so-aqui.txt"), saved.join(", "));
      assert.equal(existsSync(join(linked, "data", "worktree-rescue")), false);
      assert.equal(existsSync(leftover), false);
    }));
});
