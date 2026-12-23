// #15083: no overnight agendado o dev-fixer, despachado sem `isolation` para o
// worktree do implementador, aplicava a correção e não conseguia commitar nem
// dar push. Trava (1) a conferência mecânica do coordenador antes do Gate 2 e
// (2) a prosa que manda despachar o fixer com `isolation: "worktree"`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { evaluateFixerPush, readWorktree, runCheck, HEAD_REREAD_DELAYS_MS } from "../scripts/check-fixer-pushed.ts";
import { readCoordinatorRules } from "./_helpers/dispatch-rules-text.ts";

const ROOT = resolve(import.meta.dirname, "..");
const A = "a".repeat(40);
const B = "b".repeat(40);

test("cenário da rodada 261208: findings aplicados, HEAD da PR inalterado e worktree sujo reprovam", () => {
  const v = evaluateFixerPush({
    applied: 2,
    headBefore: A,
    remoteHead: A,
    worktree: { dirty: [" M scripts/x.ts"], localHead: A, localContainedInRemote: true },
  });
  assert.equal(v.ok, false);
  assert.equal(v.reasons.length, 2);
  assert.match(v.reasons.join("\n"), /sem commit/);
  assert.match(v.reasons.join("\n"), /HEAD da PR não mudou/);
});

test("commit local sem push reprova mesmo com worktree limpo", () => {
  const v = evaluateFixerPush({
    applied: 1,
    headBefore: A,
    remoteHead: A,
    worktree: { dirty: [], localHead: B, localContainedInRemote: false },
  });
  assert.equal(v.ok, false);
  assert.match(v.reasons.join("\n"), /commit sem push/);
});

test("HEAD da PR inalterado reprova sem worktree informado, se houve finding aplicado", () => {
  assert.equal(evaluateFixerPush({ applied: 1, headBefore: A, remoteHead: A.toUpperCase() }).ok, false);
});

test("correção enviada passa", () => {
  const v = evaluateFixerPush({
    applied: 3,
    headBefore: A,
    remoteHead: B,
    worktree: { dirty: [], localHead: B, localContainedInRemote: true },
  });
  assert.deepEqual(v, { ok: true, reasons: [] });
});

test("fixer sem finding aplicado (todos recusados) não exige HEAD novo", () => {
  assert.equal(evaluateFixerPush({ applied: 0, headBefore: A, remoteHead: A }).ok, true);
});

test("skill do overnight: fixer com isolation worktree e conferência antes do Gate 2", () => {
  const skill = readFileSync(resolve(ROOT, ".claude/skills/diaria-overnight/SKILL.md"), "utf8");
  const start = skill.indexOf("**Agente fixer (fluxo de 2 agentes por unidade)**");
  assert.ok(start >= 0, "bloco do fixer ausente");
  const block = skill.slice(start, skill.indexOf("**Review leve antes do merge**", start));
  assert.match(block, /isolation: "worktree"` \(#15083\)/);
  assert.match(block, /npx tsx scripts\/check-fixer-pushed\.ts --pr \{N\} --head-before \{head_before\}/);
  assert.match(block, /Nunca seguir ao Gate 2 com `exit 1`/);
  assert.doesNotMatch(block, /mesmo worktree do implementador/);
});

test("item 38 do coordenador e dev-fixer citam o caminho do #15083", () => {
  assert.match(readCoordinatorRules(), /isolation: "worktree"` e branch auxiliar\s+\(#15083\)/);
  const fixer = readFileSync(resolve(ROOT, ".claude/agents/dev-fixer.md"), "utf8");
  assert.match(fixer, /CORREÇÃO NÃO ENVIADA À PR/);
});

// Review da PR #15097: worktree ausente, untracked e readWorktree com repo real.

function sh(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function makeRepos() {
  const base = mkdtempSync(join(tmpdir(), "fixer15083-"));
  const origin = join(base, "origin.git");
  const wt = join(base, "wt");
  mkdirSync(origin);
  sh(origin, "init", "--bare", "-b", "main");
  sh(base, "clone", origin, "wt");
  sh(wt, "config", "user.email", "t@t");
  sh(wt, "config", "user.name", "t");
  writeFileSync(join(wt, "a.txt"), "1");
  sh(wt, "add", "a.txt");
  sh(wt, "commit", "-m", "c1");
  sh(wt, "push", "origin", "main");
  return { base, wt };
}

test("readWorktree: diretório inexistente devolve null (nada local a conferir)", () => {
  assert.equal(readWorktree(join(tmpdir(), "fixer15083-nao-existe-xyz"), "main", A), null);
});

test("readWorktree com repo temporário: untracked não é dirty; modificado rastreado é; commit sem push reprova", () => {
  const { base, wt } = makeRepos();
  try {
    const head = sh(wt, "rev-parse", "HEAD");
    writeFileSync(join(wt, "rascunho.txt"), "x");
    let st = readWorktree(wt, "main", head)!;
    assert.deepEqual(st.dirty, []);
    assert.deepEqual(st.untracked, ["rascunho.txt"]);
    assert.equal(evaluateFixerPush({ applied: 0, headBefore: head, remoteHead: head, worktree: st }).ok, true);

    writeFileSync(join(wt, "a.txt"), "2");
    st = readWorktree(wt, "main", head)!;
    assert.equal(st.dirty.length, 1);
    assert.equal(st.localContainedInRemote, true);

    sh(wt, "commit", "-am", "c2");
    st = readWorktree(wt, "main", head)!;
    assert.equal(st.localContainedInRemote, false);
    sh(wt, "push", "origin", "main");
    const pushed = sh(wt, "rev-parse", "HEAD");
    st = readWorktree(wt, "main", pushed)!;
    assert.equal(st.localContainedInRemote, true);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("--head-before abreviado (7 chars) compara por prefixo", () => {
  const v = evaluateFixerPush({ applied: 1, headBefore: A.slice(0, 7), remoteHead: A });
  assert.equal(v.ok, false);
  assert.match(v.reasons.join(" | "), /HEAD da PR não mudou/);
  assert.equal(evaluateFixerPush({ applied: 1, headBefore: A.slice(0, 7), remoteHead: B }).ok, true);
});

test("applied > 0: untracked em caminho versionado reprova; fora deles só aviso; applied 0 não reprova", () => {
  const wt = (untracked: string[]) => ({ dirty: [], untracked, localHead: B, localContainedInRemote: true });
  const bad = evaluateFixerPush({ applied: 1, headBefore: A, remoteHead: B, worktree: wt(["scripts/novo.ts"]) });
  assert.equal(bad.ok, false);
  assert.match(bad.reasons.join(" | "), /NOVO\(S\) sem git add/);
  assert.equal(evaluateFixerPush({ applied: 1, headBefore: A, remoteHead: B, worktree: wt(["tmp/x.txt"]) }).ok, true);
  assert.equal(evaluateFixerPush({ applied: 0, headBefore: A, remoteHead: B, worktree: wt(["test/n.test.ts"]) }).ok, true);
});

test("CLI: --worktree sem valor sai com exit 3 (uso)", () => {
  const r = spawnSync("npx", ["tsx", "scripts/check-fixer-pushed.ts", "--pr", "1", "--head-before", A, "--worktree"], {
    cwd: ROOT, encoding: "utf8", shell: true,
  });
  assert.equal(r.status, 3);
  assert.match(r.stderr, /--worktree exige/);
});

// #16228: a API de PR devolve o HEAD anterior por alguns segundos depois do push.

function fakeDeps(heads: string[]) {
  const sleeps: number[] = [];
  let reads = 0;
  return {
    sleeps,
    reads: () => reads,
    deps: {
      run: () => {
        const headRefOid = heads[Math.min(reads++, heads.length - 1)];
        return { status: 0, stdout: JSON.stringify({ headRefOid, headRefName: "main" }), stderr: "" };
      },
      sleep: async (ms: number) => void sleeps.push(ms),
    },
  };
}

test("#16228: HEAD velho na 1a leitura e novo na 2a sai 0", async () => {
  const f = fakeDeps([A, B]);
  assert.equal(await runCheck(["--pr", "16215", "--head-before", A], f.deps), 0);
  assert.equal(f.reads(), 2);
  assert.deepEqual(f.sleeps, [HEAD_REREAD_DELAYS_MS[0]]);
});

test("#16228: push que falta de fato segue exit 1, depois de esgotar as releituras", async () => {
  const f = fakeDeps([A]);
  assert.equal(await runCheck(["--pr", "16215", "--head-before", A], f.deps), 1);
  assert.equal(f.reads(), HEAD_REREAD_DELAYS_MS.length + 1);
  assert.deepEqual(f.sleeps, HEAD_REREAD_DELAYS_MS);
});

test("#16228: com worktree, HEAD local ainda fora do remoto defasado é relido e passa", async () => {
  const { base, wt } = makeRepos();
  try {
    const before = sh(wt, "rev-parse", "HEAD");
    writeFileSync(join(wt, "a.txt"), "2");
    sh(wt, "commit", "-am", "c2");
    sh(wt, "push", "origin", "main");
    const after = sh(wt, "rev-parse", "HEAD");
    const f = fakeDeps([before, after]);
    assert.equal(await runCheck(["--pr", "1", "--head-before", before, "--worktree", wt], f.deps), 0);
    assert.equal(f.reads(), 2);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("#16228: aprovado ou sem finding aplicado não relê", async () => {
  for (const [heads, applied] of [[[B], "1"], [[A], "0"]] as const) {
    const f = fakeDeps([...heads]);
    assert.equal(await runCheck(["--pr", "1", "--head-before", A, "--applied", applied], f.deps), 0);
    assert.equal(f.reads(), 1);
  }
});
