/**
 * #16107 — o harness trava o worktree de cada subagente (`claude agent agent-X (pid N start M)`)
 * e a trava sobra depois que ele termina. O cleanup nunca examinava worktree travado. Agora a
 * trava de subagente só cai com a ENTREGA provada (PR mergeada com head == HEAD, ou unidade
 * fechada pelo trem), worktree limpo e sem PR aberta. O pid da razão é o da sessão do Claude
 * Code (aberta por dias), então pid vivo/morto não entra na decisão.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifyLockedWorktree,
  gitWorktreeLockOp,
  parseWorktreePorcelain,
  removeWorktreeSafe,
  renderPreservedLockedTable,
  runMainWithCheckers,
  type LockedWorktreeChecks,
  type WorktreeEntry,
} from "../scripts/cleanup-merged-worktrees.ts";

const SHA = "a".repeat(40);
const LOCK = "claude agent agent-a320275e2e0fd4870 (pid 2728 start 1765900000)";
const locked = (over: Partial<WorktreeEntry> = {}): WorktreeEntry => ({
  path: "/repo/.claude/worktrees/agent-a320",
  branch: "overnight/fix-16095-x",
  locked: true,
  lockReason: LOCK,
  ...over,
});
const checks = (over: Partial<LockedWorktreeChecks> = {}): LockedWorktreeChecks => ({
  isDirty: () => false,
  headSha: () => SHA,
  hasOpenPr: () => false,
  mergedPrHeadMatches: () => true,
  isTrainClosedUnit: () => false,
  ...over,
});

test("#16107 — parseWorktreePorcelain guarda a razão da trava", () => {
  const out = ["worktree /r/w", "branch refs/heads/x", `locked ${LOCK}`, "", "worktree /r/v", "branch refs/heads/y", "locked", ""].join("\n");
  const [a, b] = parseWorktreePorcelain(out);
  assert.equal(a.lockReason, LOCK);
  assert.equal(b.locked, true);
  assert.equal(b.lockReason, undefined);
});

test("#16107 — entrega provada por PR mergeada com head == HEAD libera, mesmo com pid vivo", () => {
  assert.deepEqual(classifyLockedWorktree(locked(), checks()), { release: true, proof: "merged-pr" });
});

test("#16107 — unidade fechada pelo trem libera", () => {
  const d = classifyLockedWorktree(locked(), checks({ mergedPrHeadMatches: () => false, isTrainClosedUnit: () => true }));
  assert.deepEqual(d, { release: true, proof: "train-closed" });
});

test("#16107 — subagente em curso continua protegido (cada sinal de trabalho vivo preserva)", () => {
  const cases: Array<[string, WorktreeEntry, Partial<LockedWorktreeChecks>, RegExp]> = [
    ["PR só aberta", locked(), { hasOpenPr: () => true }, /PR aberta/],
    ["sem PR nenhuma", locked(), { mergedPrHeadMatches: () => false }, /entrega não provada/],
    ["PR fechada sem merge nem trem", locked(), { mergedPrHeadMatches: () => false, isTrainClosedUnit: () => false }, /entrega não provada/],
    ["HEAD diferente do head da PR (agente retomado)", locked(), { mergedPrHeadMatches: () => false }, /head igual ao HEAD/],
    ["arquivo sem commit", locked(), { isDirty: () => true }, /sem commit/],
    ["git status falhou", locked(), { isDirty: () => null }, /git status falhou/],
    ["HEAD ilegível", locked(), { headSha: () => null }, /HEAD ilegível/],
    ["gh falhou", locked(), { mergedPrHeadMatches: () => null }, /consulta.*falhou/],
    ["trava com outro motivo", locked({ lockReason: "manual do editor" }), {}, /outro motivo/],
    ["trava sem razão", locked({ lockReason: undefined }), {}, /outro motivo/],
    ["branch do editor", locked({ branch: "meu-experimento" }), {}, /fora das rodadas/],
    ["HEAD destacado", locked({ branch: null }), {}, /fora das rodadas/],
  ];
  for (const [nome, entry, over, re] of cases) {
    const d = classifyLockedWorktree(entry, checks(over));
    assert.equal(d.release, false, nome);
    if (!d.release) assert.match(d.reason, re, nome);
  }
});

function run(entry: WorktreeEntry, over: Record<string, unknown> = {}) {
  const calls: string[] = [];
  const logs: string[] = [];
  const origLog = console.log;
  const origWarn = console.warn;
  console.log = (l: string) => logs.push(String(l));
  console.warn = (l: string) => logs.push(String(l));
  let preserved;
  try {
    preserved = runMainWithCheckers(over.args ? (over.args as Record<string, string>) : {}, "/repo", {
      isMerged: () => false,
      hasOpenPr: () => false,
      branchExistsLocally: () => true,
      issueClosedAtMs: () => null,
      listWorktrees: () => [{ path: "/repo", branch: "master", locked: false }, entry],
      listActiveSessions: () => ({ sessions: [], readable: true }),
      listProcesses: () => [],
      isWorktreeDirty: () => false,
      headSha: () => SHA,
      mergedPrHeadMatches: () => true,
      unlockWorktree: (p: string) => (calls.push(`unlock ${p}`), { ok: true }),
      relockWorktree: (p: string, r: string | undefined) => (calls.push(`relock ${p} ${r}`), { ok: true }),
      removeWorktree: (p: string) => (calls.push(`remove ${p}`), { ok: true }),
      removeWorktreeDir: () => ({ dirRemoved: true, errors: [] }),
      findHusks: () => [],
      ...over,
    } as Parameters<typeof runMainWithCheckers>[2]);
  } finally {
    console.log = origLog;
    console.warn = origWarn;
  }
  return { calls, logs, preserved: preserved ?? [] };
}

test("#16107 — main: trava de subagente encerrado é destravada e o worktree removido", () => {
  const e = locked();
  const r = run(e);
  assert.deepEqual(r.calls, [`unlock ${e.path}`, `remove ${e.path}`]);
  assert.deepEqual(r.preserved, []);
});

test("#16107 — main: dry-run não destrava nem remove", () => {
  const r = run(locked(), { args: { "dry-run": "true" } });
  assert.deepEqual(r.calls, []);
  assert.ok(r.logs.some((l) => l.includes("destravaria e removeria")), r.logs.join("\n"));
});

test("#16107 — main: subagente em curso (PR aberta) fica travado e entra nos preservados com o motivo", () => {
  const r = run(locked(), { hasOpenPr: () => true });
  assert.deepEqual(r.calls, []);
  assert.equal(r.preserved.length, 1);
  assert.match(r.preserved[0].reason, /PR aberta/);
  assert.equal(r.preserved[0].lockReason, LOCK);
  assert.match(renderPreservedLockedTable(r.preserved), /agent-a320 \| overnight\/fix-16095-x \| claude agent .*\| PR aberta/);
});

test("#16107 — main: sem os checkers novos, o travado segue preservado (comportamento anterior)", () => {
  const r = run(locked(), { mergedPrHeadMatches: undefined, unlockWorktree: undefined, relockWorktree: undefined });
  assert.deepEqual(r.calls, []);
  assert.equal(r.preserved.length, 1);
});

test("#16107 — main: unlock que falha preserva; remoção que falha devolve a trava original", () => {
  const e = locked();
  const a = run(e, { unlockWorktree: () => ({ ok: false, error: "boom" }) });
  assert.deepEqual(a.calls, []);
  assert.match(a.preserved[0].reason, /unlock falhou: boom/);

  const b = run(e, { removeWorktree: (p: string) => ({ ok: false, error: "ocupado" }) });
  // o path do mock não existe no disco: sem relock, mas a falha é reportada
  assert.match(b.preserved[0].reason, /remoção falhou: ocupado/);
});

test("#16107 — main: sessão viva no worktree continua prioridade (não examina a trava)", () => {
  const e = locked();
  const r = run(e, {
    listActiveSessions: () => ({
      sessions: [{ session_id: "s", kind: "overnight", touched_paths: [e.path], dirty_paths: [], last_heartbeat: new Date().toISOString() }],
      readable: true,
    }),
  });
  assert.deepEqual(r.calls, []);
});

// ── git real, só em repositório temporário ──

function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=master", ...args], {
    cwd,
    encoding: "utf8",
  });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}

test("#16107 — git real (repo temporário): trava do harness cai e o worktree sai; subagente com arquivo novo fica", () => {
  const base = mkdtempSync(join(tmpdir(), "cmw-16107-"));
  try {
    const repo = join(base, "repo");
    git(base, "init", repo);
    writeFileSync(join(repo, "a.txt"), "a\n");
    git(repo, "add", "a.txt");
    git(repo, "commit", "-m", "base");
    const done = join(base, "wt-done");
    const busy = join(base, "wt-busy");
    git(repo, "worktree", "add", "-b", "overnight/fix-1-done", done);
    git(repo, "worktree", "add", "-b", "overnight/fix-2-busy", busy);
    git(repo, "worktree", "lock", "--reason", LOCK, done);
    git(repo, "worktree", "lock", "--reason", LOCK, busy);
    writeFileSync(join(busy, "novo.txt"), "trabalho\n");

    const out = git(repo, "worktree", "list", "--porcelain");
    const entries = parseWorktreePorcelain(out);
    assert.equal(entries.filter((e) => e.locked && e.lockReason === LOCK).length, 2);

    const removedPaths: string[] = [];
    const preserved = runMainWithCheckers({}, repo, {
      isMerged: () => false,
      hasOpenPr: () => false,
      branchExistsLocally: () => true,
      issueClosedAtMs: () => null,
      listWorktrees: () => parseWorktreePorcelain(git(repo, "worktree", "list", "--porcelain")),
      listActiveSessions: () => ({ sessions: [], readable: true }),
      listProcesses: () => [],
      isWorktreeDirty: (p) => git(p, "status", "--porcelain").trim().length > 0,
      headSha: (p) => git(p, "rev-parse", "HEAD").trim(),
      mergedPrHeadMatches: () => true,
      unlockWorktree: (p) => gitWorktreeLockOp("unlock", p, repo),
      relockWorktree: (p, r) => gitWorktreeLockOp("lock", p, repo, r),
      removeWorktree: (p) => {
        removedPaths.push(p);
        return removeWorktreeSafe(p, repo, []);
      },
      removeWorktreeDir: () => ({ dirRemoved: true, errors: [] }),
      findHusks: () => [],
    });
    assert.equal(removedPaths.length, 1);
    assert.ok(removedPaths[0].endsWith("wt-done"));
    assert.equal(existsSync(done), false);
    assert.equal(existsSync(busy), true);
    assert.equal(preserved.length, 1);
    assert.match(preserved[0].reason, /sem commit/);
    assert.match(git(repo, "worktree", "list", "--porcelain"), /locked claude agent/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
