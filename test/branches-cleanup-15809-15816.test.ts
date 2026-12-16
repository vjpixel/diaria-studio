/**
 * test/branches-cleanup-15809-15816.test.ts (#15809, #15816)
 *
 * #15809: worktree de unidade que o trem fechou (branch remota já apagada pelo #15729) sai da
 *         limpeza de worktrees pelo critério `train-closed`, não pelo piso de 14 dias.
 * #15816: (1) branch que é base de PR aberta (empilhada) nunca é apagada; (2) "stale info" do
 *         `--force-with-lease` com a ref ausente conta como já apagada, com prova do `ls-remote`.
 *
 * Tudo com executor injetado ou remoto git LOCAL (bare em diretório temporário): nenhum `gh` nem
 * remoto real, nenhuma deleção real.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkTrainClosedUnit,
  deleteTrainUnitBranch,
  isRemoteRefAbsent,
  trainClosedComment,
} from "../scripts/lib/merge-train-branch-delete.ts";
import type { ExecResult, TrainRunner } from "../scripts/lib/merge-train-live.ts";
import {
  classifyBranches,
  deleteInBatches,
  fetchOpenHeads,
  fetchOpenPrRefs,
  revalidateCandidates,
  summarize,
  type Decision,
  type PrRecord,
} from "../scripts/cleanup-merged-branches.ts";
import {
  runMainWithCheckers,
  selectTrainClosedForRemoval,
  type WorktreeEntry,
} from "../scripts/cleanup-merged-worktrees.ts";

const SHA = "a".repeat(40);
const TRAIN_HEAD = "b".repeat(40);
const OTHER = "c".repeat(40);

const ok = (stdout = ""): ExecResult => ({ ok: true, stdout, stderr: "" });
const fail = (stderr: string): ExecResult => ({ ok: false, stdout: "", stderr });

// ─── #15816 item 1: base de PR aberta ────────────────────────────────────

const openB: PrRecord = { number: 20, state: "OPEN", headRefName: "feat/b", headRefOid: OTHER, baseRefName: "feat/a", isCrossRepository: false };
const mergedA: PrRecord = { number: 10, state: "MERGED", headRefName: "feat/a", headRefOid: SHA, baseRefName: "master", isCrossRepository: false };

test("#15816 classifyBranches: branch mergeada que é base de PR aberta fica (base-of-open)", () => {
  const [d] = classifyBranches([{ name: "feat/a", sha: SHA }], [mergedA, openB]);
  assert.equal(d.action, "keep");
  assert.equal(d.category, "base-of-open");
  assert.match(d.reason, /#20/);
});

test("#15816 classifyBranches: sem PR dependente aberta, a mergeada continua apagável (regressão)", () => {
  const [d] = classifyBranches([{ name: "feat/a", sha: SHA }], [mergedA]);
  assert.equal(d.action, "delete");
  assert.equal(d.category, "merged");
});

test("#15816 classifyBranches: PR dependente já fechada não segura a base", () => {
  const closedB: PrRecord = { ...openB, state: "CLOSED" };
  const [d] = classifyBranches([{ name: "feat/a", sha: SHA }], [mergedA, closedB]);
  assert.equal(d.action, "delete");
});

test("#15816 classifyBranches: PR aberta de fork com base na branch também segura (a base é daqui)", () => {
  const fork: PrRecord = { ...openB, isCrossRepository: true };
  const [d] = classifyBranches([{ name: "feat/a", sha: SHA }], [mergedA, fork]);
  assert.equal(d.category, "base-of-open");
});

test("#15816 classifyBranches: train-closed que é base de PR aberta também fica", () => {
  const closedTrain: PrRecord = { ...mergedA, state: "CLOSED", trainClosed: true, trainPr: 99 };
  const [d] = classifyBranches([{ name: "feat/a", sha: SHA }], [closedTrain, openB]);
  assert.equal(d.category, "base-of-open");
});

test("#15816 revalidateCandidates: base de PR aberta vira base-of-open; sem openBases segue como antes", () => {
  const cand: Decision = { branch: "feat/a", sha: SHA, action: "delete", category: "merged", reason: "x" };
  const cur = [{ name: "feat/a", sha: SHA }];
  const kept = revalidateCandidates([cand], cur, { protectedBranches: [], openHeads: new Set(), openBases: new Set(["feat/a"]) });
  assert.equal(kept.decisions[0].category, "base-of-open");
  const legacy = revalidateCandidates([cand], cur, { protectedBranches: [], openHeads: new Set() });
  assert.equal(legacy.decisions[0].action, "delete");
});

test("#15816 fetchOpenPrRefs devolve heads e bases; fetchOpenHeads segue só com os heads; limite lança", () => {
  const payload = JSON.stringify([
    { headRefName: "feat/b", baseRefName: "feat/a" },
    { headRefName: "fix/c", baseRefName: "master" },
  ]);
  const asked: string[][] = [];
  const runner = { gh: (a: string[]) => (asked.push(a), payload) };
  const r = fetchOpenPrRefs(runner, 100);
  assert.deepEqual([...r.heads].sort(), ["feat/b", "fix/c"]);
  assert.deepEqual([...r.bases].sort(), ["feat/a", "master"]);
  assert.ok(asked[0].join(" ").includes("headRefName,baseRefName"));
  assert.deepEqual([...fetchOpenHeads(runner, 100)].sort(), ["feat/b", "fix/c"]);
  assert.throws(() => fetchOpenPrRefs(runner, 2), /limite/);
});

test("#15816 summarize conta base-of-open", () => {
  const [d] = classifyBranches([{ name: "feat/a", sha: SHA }], [mergedA, openB]);
  assert.equal(summarize([d])["base-of-open"], 1);
});

// ─── trem: deleteTrainUnitBranch ─────────────────────────────────────────

function trainRunner(over: { dependents?: ExecResult; push?: ExecResult; lsRemote?: ExecResult }) {
  const calls: { cmd: string; args: string[] }[] = [];
  const runner: TrainRunner = {
    exec(cmd, args) {
      calls.push({ cmd, args });
      if (cmd === "gh" && args[0] === "api") return ok(JSON.stringify({ status: "ahead" }));
      if (cmd === "gh" && args[1] === "view") {
        return ok(JSON.stringify({ headRefName: "feat/a", headRefOid: SHA, state: "CLOSED", isCrossRepository: false }));
      }
      if (cmd === "gh" && args[1] === "list") return args.includes("--base") ? (over.dependents ?? ok("[]")) : ok("[]");
      if (cmd === "git" && args[0] === "ls-remote") return over.lsRemote ?? ok("");
      if (cmd === "git" && args[0] === "push") return over.push ?? ok();
      throw new Error(`não roteirizada: ${cmd} ${args.join(" ")}`);
    },
    async sleep() {},
    now: () => 0,
    mkTempDir: (p) => `/tmp/${p}`,
    warn() {},
  };
  return { runner, calls };
}
const INTEGRATED = { integratedSha: SHA, trainHeadSha: TRAIN_HEAD };

test("#15816 trem: base de PR aberta não é apagada e nenhum push sai", () => {
  const { runner, calls } = trainRunner({ dependents: ok(JSON.stringify([{ number: 20 }])) });
  const r = deleteTrainUnitBranch(runner, 10, INTEGRATED);
  assert.equal(r.deleted, false);
  assert.match(r.reason ?? "", /base de PR aberta/);
  assert.ok(!calls.some((c) => c.cmd === "git" && c.args[0] === "push"));
});

test("#15816 trem: falha ao conferir PR dependente preserva (fail-closed)", () => {
  const { runner, calls } = trainRunner({ dependents: fail("rate limit") });
  assert.equal(deleteTrainUnitBranch(runner, 10, INTEGRATED).deleted, false);
  assert.ok(!calls.some((c) => c.cmd === "git" && c.args[0] === "push"));
});

test("#15816 trem: sem dependente, apaga com lease (regressão)", () => {
  const { runner, calls } = trainRunner({});
  assert.deepEqual(deleteTrainUnitBranch(runner, 10, INTEGRATED), { deleted: true });
  assert.deepEqual(calls.find((c) => c.cmd === "git" && c.args[0] === "push")?.args, [
    "push", `--force-with-lease=refs/heads/feat/a:${SHA}`, "origin", ":refs/heads/feat/a",
  ]);
});

const STALE = " ! [rejected]        feat/a (stale info)\nerror: failed to push some refs";

test("#15816 trem: 'stale info' com ls-remote vazio = já não existe (não é falha)", () => {
  const { runner } = trainRunner({ push: fail(STALE), lsRemote: ok("") });
  const r = deleteTrainUnitBranch(runner, 10, INTEGRATED);
  assert.equal(r.deleted, false);
  assert.match(r.reason ?? "", /já não existe/);
});

test("#15816 trem: 'stale info' com a ref ainda no remoto é falha de verdade (push concorrente)", () => {
  const { runner } = trainRunner({ push: fail(STALE), lsRemote: ok(`${OTHER}\trefs/heads/feat/a\n`) });
  const r = deleteTrainUnitBranch(runner, 10, INTEGRATED);
  assert.doesNotMatch(r.reason ?? "", /já não existe/);
  assert.match(r.reason ?? "", /falhou/);
});

test("#15816 trem: 'stale info' com ls-remote falhando não vira 'já apagada'", () => {
  const { runner } = trainRunner({ push: fail(STALE), lsRemote: fail("rede") });
  assert.doesNotMatch(deleteTrainUnitBranch(runner, 10, INTEGRATED).reason ?? "", /já não existe/);
});

// ─── cleanup em lote: deleteInBatches ────────────────────────────────────

test("#15816 deleteInBatches: 'stale info' + ls-remote confirma ausência = já apagada, sem falha", async () => {
  const deps = {
    pushDelete: () => ({ ok: false, error: STALE }),
    remoteRefAbsent: () => true as boolean | null,
    sleep: async () => {},
  };
  const rep = await deleteInBatches([{ branch: "feat/a", sha: SHA }], deps, { pauseMs: 0 });
  assert.deepEqual(rep.deleted, ["feat/a"]);
  assert.deepEqual(rep.failed, []);
});

test("#15816 deleteInBatches: 'stale info' com a ref presente, ls-remote nulo ou sem dep = falha", async () => {
  for (const remoteRefAbsent of [() => false, () => null, undefined] as const) {
    const deps = { pushDelete: () => ({ ok: false, error: STALE }), remoteRefAbsent, sleep: async () => {} };
    const rep = await deleteInBatches([{ branch: "feat/a", sha: SHA }], deps, { pauseMs: 0 });
    assert.deepEqual(rep.deleted, []);
    assert.equal(rep.failed.length, 1);
  }
});

test("#15816 deleteInBatches: o texto clássico 'remote ref does not exist' segue valendo", async () => {
  const deps = {
    pushDelete: () => ({ ok: false, error: "error: unable to delete 'feat/a': remote ref does not exist" }),
    sleep: async () => {},
  };
  const rep = await deleteInBatches([{ branch: "feat/a", sha: SHA }], deps, { pauseMs: 0 });
  assert.deepEqual(rep.deleted, ["feat/a"]);
});

// ─── #15816 item 2 com git REAL (remoto bare local) ──────────────────────

function git(cwd: string, ...args: string[]): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=master", ...args], { cwd, encoding: "utf8" });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}
function gitOk(cwd: string, ...args: string[]): string {
  const r = git(cwd, ...args);
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}

test("#15816 git real: ref apagada por outro + lease devolve stale info, e isRemoteRefAbsent o prova", () => {
  const base = mkdtempSync(join(tmpdir(), "cmb-15816-"));
  try {
    const origin = join(base, "origin.git");
    const a = join(base, "a");
    const b = join(base, "b");
    gitOk(base, "init", "--bare", origin);
    gitOk(base, "clone", origin, a);
    writeFileSync(join(a, "f.txt"), "1\n");
    gitOk(a, "add", "f.txt");
    gitOk(a, "commit", "-m", "base");
    gitOk(a, "push", "origin", "HEAD:master");
    gitOk(a, "push", "origin", "HEAD:refs/heads/feat/a");
    const sha = gitOk(a, "rev-parse", "HEAD").trim();
    gitOk(a, "fetch", "origin");
    // Outra sessão apaga a ref depois que `a` leu o SHA.
    gitOk(base, "clone", origin, b);
    gitOk(b, "push", "origin", ":refs/heads/feat/a");

    const del = git(a, "push", `--force-with-lease=refs/heads/feat/a:${sha}`, "origin", ":refs/heads/feat/a");
    assert.notEqual(del.status, 0);
    // A premissa do #15816: a recusa NÃO é a do texto clássico, que as regexes antigas esperavam.
    assert.doesNotMatch(del.stderr, /remote ref does not exist/i);

    const real: Pick<TrainRunner, "exec"> = {
      exec(cmd, args) {
        const r = spawnSync(cmd, args, { cwd: a, encoding: "utf8" });
        return { ok: r.status === 0, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
      },
    };
    assert.equal(isRemoteRefAbsent(real, "feat/a"), true);
    assert.equal(isRemoteRefAbsent(real, "master"), false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// ─── #15809: checkTrainClosedUnit ────────────────────────────────────────

const TRAIN_AUTHOR = "vjpixel";
function unitList(over: Partial<{ state: string; headRefOid: string; isCrossRepository: boolean; body: string; author: string }> = {}): string {
  return JSON.stringify([
    {
      number: 7,
      state: over.state ?? "CLOSED",
      headRefOid: over.headRefOid ?? SHA,
      isCrossRepository: over.isCrossRepository ?? false,
      comments: [{ body: over.body ?? trainClosedComment(50, "fix: x (#7)"), author: { login: over.author ?? TRAIN_AUTHOR } }],
    },
  ]);
}
function checkRunner(o: { list?: ExecResult; view?: ExecResult; compare?: ExecResult } = {}): Pick<TrainRunner, "exec"> {
  return {
    exec(cmd, args) {
      if (cmd === "gh" && args[0] === "api") return o.compare ?? ok(JSON.stringify({ status: "ahead" }));
      if (cmd === "gh" && args[1] === "view") return o.view ?? ok(JSON.stringify({ headRefOid: TRAIN_HEAD, state: "MERGED", mergedAt: "2026-12-15T10:00:00Z" }));
      if (cmd === "gh" && args[1] === "list") return o.list ?? ok(unitList());
      throw new Error(`não roteirizada: ${cmd} ${args.join(" ")}`);
    },
  };
}
const check = (r: Pick<TrainRunner, "exec">, sha = SHA, authors = [TRAIN_AUTHOR]) => checkTrainClosedUnit(r, "overnight/fix-7-x", sha, authors);

test("#15809 checkTrainClosedUnit: PR fechada pelo trem, head == HEAD, trem mergeado e ancestral = ok", () => {
  assert.deepEqual(check(checkRunner()), { ok: true });
});

test("#15809 checkTrainClosedUnit: commit novo no worktree (HEAD != head da PR) preserva", () => {
  const r = check(checkRunner(), OTHER);
  assert.equal(r.ok, false);
  assert.match(r.reason ?? "", /head igual ao HEAD/);
});

test("#15809 checkTrainClosedUnit: PR aberta no mesmo nome, mesmo com uma fechada pelo trem, preserva", () => {
  const both = JSON.stringify([...JSON.parse(unitList()), { number: 8, state: "OPEN", headRefOid: OTHER, isCrossRepository: false, comments: [] }]);
  assert.equal(check(checkRunner({ list: ok(both) })).ok, false);
});

test("#15809 checkTrainClosedUnit: fechada SEM o marcador, ou com marcador de outro autor/no meio do corpo, preserva", () => {
  assert.equal(check(checkRunner({ list: ok(unitList({ body: "fechei na mão" })) })).ok, false);
  assert.equal(check(checkRunner({ list: ok(unitList({ author: "intruso" })) })).ok, false);
  assert.equal(check(checkRunner({ list: ok(unitList({ body: `oi\n${trainClosedComment(50, "x")}` })) })).ok, false);
  assert.equal(check(checkRunner(), SHA, []).ok, false); // sem autor do trem conhecido
});

test("#15809 checkTrainClosedUnit: PR de fork não conta", () => {
  assert.equal(check(checkRunner({ list: ok(unitList({ isCrossRepository: true })) })).ok, false);
});

test("#15809 checkTrainClosedUnit: PR-trem não mergeado, ilegível ou sem ancestralidade preserva", () => {
  const notMerged = ok(JSON.stringify({ headRefOid: TRAIN_HEAD, state: "OPEN", mergedAt: null }));
  assert.equal(check(checkRunner({ view: notMerged })).ok, false);
  assert.equal(check(checkRunner({ view: fail("404") })).ok, false);
  assert.equal(check(checkRunner({ compare: ok(JSON.stringify({ status: "diverged" })) })).ok, false);
  assert.equal(check(checkRunner({ compare: fail("rede") })).ok, false);
});

test("#15809 checkTrainClosedUnit: gh falhando, JSON ruim, lista truncada ou SHA ilegível preservam", () => {
  assert.equal(check(checkRunner({ list: fail("rede") })).ok, false);
  assert.equal(check(checkRunner({ list: ok("{nao-json") })).ok, false);
  assert.equal(check(checkRunner({ list: ok(JSON.stringify(Array.from({ length: 100 }, () => ({ state: "MERGED" })))) })).ok, false);
  assert.equal(check(checkRunner(), "HEAD").ok, false);
  assert.equal(checkTrainClosedUnit(checkRunner(), "master", SHA, [TRAIN_AUTHOR]).ok, false);
});

// ─── #15809: seletor e laço principal ────────────────────────────────────

const mainWt: WorktreeEntry = { path: "/repo", branch: "master", locked: false };
const unitWt: WorktreeEntry = { path: "/repo/.claude/worktrees/agent-1", branch: "overnight/fix-7-x", locked: false };
const manualWt: WorktreeEntry = { path: "/repo/.claude/worktrees/manual", branch: "feat/manual", locked: false };

test("#15809 selectTrainClosedForRemoval: só autônomo, sem PR aberta, HEAD legível e checagem ok", () => {
  const sel = (entries: WorktreeEntry[], over: { sha?: string | null; check?: boolean; open?: boolean; already?: WorktreeEntry[] } = {}) =>
    selectTrainClosedForRemoval(
      entries,
      over.already ?? [],
      () => (over.sha === undefined ? SHA : over.sha),
      () => over.check ?? true,
      () => over.open ?? false,
    );
  assert.deepEqual(sel([unitWt]), [unitWt]);
  assert.deepEqual(sel([manualWt]), [], "branch do editor (feat/...) nunca");
  assert.deepEqual(sel([{ ...unitWt, branch: null }]), []);
  assert.deepEqual(sel([unitWt], { sha: null }), []);
  assert.deepEqual(sel([unitWt], { check: false }), []);
  assert.deepEqual(sel([unitWt], { open: true }), []);
  assert.deepEqual(sel([unitWt], { already: [unitWt] }), []);
});

function runMain(over: { train?: boolean; dirty?: boolean; trainOk?: boolean }): { removed: string[]; logs: string[] } {
  const removed: string[] = [];
  const logs: string[] = [];
  const origLog = console.log;
  const origWarn = console.warn;
  console.log = (m: string) => logs.push(m);
  console.warn = (m: string) => logs.push(m);
  try {
    runMainWithCheckers({}, "/repo", {
      // O cenário do #15809: a PR da unidade está CLOSED (não MERGED), a branch remota sumiu
      // (nada contém o HEAD), a branch local existe e a issue segue aberta.
      isMerged: () => false,
      hasOpenPr: () => false,
      branchExistsLocally: () => true,
      issueClosedAtMs: () => null,
      listWorktrees: () => [mainWt, unitWt],
      listActiveSessions: () => ({ sessions: [], readable: true }),
      listProcesses: () => [],
      isWorktreeDirty: () => over.dirty ?? false,
      remoteBranchesContainingHead: () => [],
      isHeadOnRemote: () => false,
      lastActivityMs: () => 0,
      nowMs: 1_000_000_000,
      ...(over.train === false ? {} : { headSha: () => SHA, isTrainClosedUnit: () => over.trainOk ?? true }),
      removeWorktree: (p) => {
        removed.push(p);
        return { ok: true };
      },
      removeWorktreeDir: () => ({ dirRemoved: true, errors: [] }),
      findHusks: () => [],
    });
  } finally {
    console.log = origLog;
    console.warn = origWarn;
  }
  return { removed, logs };
}

test("#15809 main: a unidade fechada pelo trem sai na hora, sem esperar o piso de 14 dias", () => {
  const { removed, logs } = runMain({});
  assert.deepEqual(removed, [unitWt.path]);
  assert.ok(logs.some((l) => l.includes("unidade fechada pelo trem de merge (#15809)")), logs.join("\n"));
});

test("#15809 main: sem os checkers do trem o worktree fica (comportamento anterior, prova do bug)", () => {
  assert.deepEqual(runMain({ train: false }).removed, []);
});

test("#15809 main: checagem do trem negativa, ou worktree sujo, preserva", () => {
  assert.deepEqual(runMain({ trainOk: false }).removed, []);
  assert.deepEqual(runMain({ dirty: true }).removed, []);
});
