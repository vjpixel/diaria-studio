/**
 * #16726 — o `tsc` passava do teto do hook no Zen e a PR saía sem typecheck.
 * Agora o estouro nega, e só o comprovante da conferência à mão deste commit e
 * desta árvore libera a nova tentativa.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  HOOK_TYPECHECK_DEADLINE_MS,
  TSC_PR_GUARD_BYPASS_ENV,
  TYPECHECK_TIMEOUT_MS,
  handlePayload,
  runTypecheck,
  typecheckTimeoutMs,
  // @ts-expect-error hook .mjs sem .d.mts
} from "../.claude/hooks/block-pr-create-tsc-failure.mjs";
import { GUARDS } from "../.claude/hooks/pretooluse-bash-dispatch.mjs";
import { checkTypecheck, type TypecheckDeps } from "../scripts/check-pr-create-typecheck.ts";
import { readReceipt, writeReceipt, RECEIPT_TTL_MS } from "../scripts/lib/pr-preflight-receipt.mjs";
import { typecheckReceiptInput } from "../scripts/lib/pr-typecheck-receipt.mjs";

type Out = { systemMessage?: string; hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };

const timedOut = () => ({ infra: true, timedOut: true, ok: false, output: "timeout" });
const payload = { tool_name: "Bash", cwd: "/wt", tool_input: { command: "gh pr create --fill" } };
const input = { root: "/wt", head: "abc", base: "tsc --noEmit", body: "arvore" };
const deps = (over: Record<string, unknown> = {}) =>
  ({
    env: {},
    hookDir: "/studio/.claude/hooks",
    resolveRepoRoot: () => "/wt",
    isForeignRepo: () => false,
    isStudio: () => true,
    resolveLogRoot: () => "/wt",
    logFn: () => {},
    hasTsconfigFn: () => true,
    diffTouchesTypecheckFn: () => true,
    checkTscAvailableFn: () => true,
    runTypecheckFn: timedOut,
    receiptInputFn: () => input,
    readReceiptFn: () => null,
    exists: () => true,
    ...over,
  }) as never;

/** Repo git com um commit, e um diretório próprio para os comprovantes. */
function withRepo(fn: (repo: string, dir: string) => void) {
  const repo = mkdtempSync(join(tmpdir(), "tsc-receipt-repo-"));
  const dir = mkdtempSync(join(tmpdir(), "tsc-receipt-dir-"));
  const git = (...args: string[]) => assert.equal(spawnSync("git", args, { cwd: repo, windowsHide: true }).status, 0, args.join(" "));
  try {
    git("init", "-q");
    writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
    git("add", "a.ts");
    git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "a");
    fn(repo, dir);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("#16726: estouro do teto do typecheck", () => {
  it("ETIMEDOUT e status null viram timedOut; outra falha de spawn segue infra sem negar", () => {
    const run = (r: object) => runTypecheck("/wt", (() => r) as never) as { infra: boolean; timedOut?: boolean };
    const err = (code: string) => Object.assign(new Error(code), { code });
    assert.equal(run({ error: err("ETIMEDOUT"), status: null }).timedOut, true);
    assert.equal(run({ status: null }).timedOut, true);
    const enoent = run({ error: err("ENOENT"), status: null });
    assert.deepEqual([enoent.infra, enoent.timedOut], [true, undefined]);
    assert.equal(handlePayload(payload, deps({ runTypecheckFn: () => enoent })), undefined);
  });

  it("nega, com o comando de conferir à mão e quando repetir", () => {
    const out = handlePayload(payload, deps()) as Out;
    assert.equal(out.hookSpecificOutput?.permissionDecision, "deny");
    const reason = out.hookSpecificOutput!.permissionDecisionReason!;
    // Forma principal sem `cd`; o encadeado só como alternativa.
    assert.match(reason, /com o cwd em "\/wt".*\n {2}npx tsx scripts\/check-pr-create-typecheck\.ts\n/);
    assert.match(reason, /Fora do checkout: cd "\/wt" && npx tsx/);
    assert.match(reason, /Só repita o gh pr create .*"comprovante gravado"/);
    assert.match(reason, new RegExp(`${TSC_PR_GUARD_BYPASS_ENV}=1`));
  });

  it("branch sem o script manda trazer o master; o script do hook é só alternativa", () => {
    const out = handlePayload(payload, deps({ exists: () => false })) as Out;
    const reason = out.hookSpecificOutput!.permissionDecisionReason!;
    assert.match(reason, /git merge origin\/master/);
    assert.match(reason, /\n {2}npx tsx scripts\/check-pr-create-typecheck\.ts\n/);
    assert.match(reason, /Sem poder trazer o master.*npx tsx "[^"]*studio\/scripts\/check-pr-create-typecheck\.ts"/);
  });

  it("comprovante válido dispensa o tsc; git ilegível nega no estouro", () => {
    let runs = 0;
    const runTypecheckFn = () => (runs++, timedOut());
    const ok = handlePayload(payload, deps({ readReceiptFn: () => ({ at: 0, warn: [] }), runTypecheckFn })) as Out;
    assert.equal(ok.hookSpecificOutput, undefined);
    assert.match(ok.systemMessage!, /saiu limpa/);
    assert.equal(runs, 0);
    const blind = handlePayload(payload, deps({ receiptInputFn: () => null, readReceiptFn: () => ({ at: 0, warn: [] }), runTypecheckFn })) as Out;
    assert.equal(blind.hookSpecificOutput?.permissionDecision, "deny");
    assert.equal(runs, 1);
  });

  it("o tempo do git sai do prazo do tsc: nada consome a folga depois do estouro", () => {
    let clock = 0;
    let tscTimeout = 0;
    const spawn = (_c: string, _a: string[], o: { timeout: number }) => {
      tscTimeout = o.timeout;
      clock += o.timeout;
      return { status: null };
    };
    const out = handlePayload(
      payload,
      deps({
        receiptInputFn: () => ((clock += 15_000), input), // três chamadas git no teto
        runTypecheckFn: (cwd: string) => runTypecheck(cwd, spawn as never, () => clock),
      }),
    ) as Out;
    assert.equal(out.hookSpecificOutput?.permissionDecision, "deny");
    assert.equal(tscTimeout, HOOK_TYPECHECK_DEADLINE_MS - 15_000);
    assert.ok(clock <= HOOK_TYPECHECK_DEADLINE_MS, `decidiu em ${clock} ms`);
  });

  it("runTypecheck passa ao spawn o teto descontado do uptime", () => {
    let timeout = 0;
    const spawn = (_c: string, _a: string[], o: { timeout: number }) => {
      timeout = o.timeout;
      return { status: 0, stdout: "", stderr: "" };
    };
    runTypecheck("/wt", spawn as never, () => 30_000.5);
    assert.equal(timeout, 49_999);
  });

  it("ciclo completo: o script grava de uma subpasta, o hook lê com a chave real; árvore alterada volta ao tsc", () =>
    withRepo((repo) => {
      const sub = join(repo, "sub");
      mkdirSync(sub);
      const real: TypecheckDeps = {
        root: (cwd) => spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", windowsHide: true }).stdout.trim(),
        state: (cwd) => typecheckReceiptInput(cwd),
        tsc: () => ({ status: 0, output: "" }),
        write: (i) => writeReceipt(i),
      };
      const done = checkTypecheck(sub, real);
      assert.equal(done.code, 0, done.message);
      assert.match(done.message, /comprovante gravado .* para [0-9a-f]{40} em /);
      let runs = 0;
      const hook = () =>
        handlePayload(
          payload,
          deps({ resolveRepoRoot: () => repo, receiptInputFn: undefined, readReceiptFn: undefined, runTypecheckFn: () => (runs++, timedOut()) }),
        ) as Out;
      assert.match(hook().systemMessage!, /saiu limpa/);
      assert.equal(runs, 0);
      writeFileSync(join(repo, "a.ts"), "export const a = 'mudou';\n");
      assert.equal(hook().hookSpecificOutput?.permissionDecision, "deny");
      assert.equal(runs, 1);
    }));

  it("comprovante vale para o mesmo commit e árvore; não para outro commit, arquivo editado, vencido ou o do preflight", () =>
    withRepo((repo, dir) => {
      const state = () => typecheckReceiptInput(repo)!;
      const now = 1_000_000;
      writeReceipt(state(), { dir, now });
      assert.ok(readReceipt(state(), { dir, now: now + 1 }));
      assert.equal(readReceipt(state(), { dir, now: now + RECEIPT_TTL_MS + 1 }), null);
      assert.equal(readReceipt({ ...state(), head: "outro" }, { dir, now }), null);
      assert.equal(readReceipt({ ...state(), base: "origin/master" }, { dir, now }), null);
      const clean = state().body;
      writeFileSync(join(repo, "a.ts"), "export const a = '2';\n");
      assert.notEqual(state().body, clean);
      assert.equal(readReceipt(state(), { dir, now }), null);
      writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
      writeFileSync(join(repo, "novo.ts"), "x\n");
      const comNovo = state().body;
      assert.notEqual(comNovo, clean);
      writeFileSync(join(repo, "novo.ts"), "y\n");
      assert.notEqual(state().body, comNovo);
    }));

  it("a conferência à mão só grava quando o tsc sai limpo e a árvore não mudou", () => {
    const run = (status: number | null, output: string, after = input) => {
      let calls = 0;
      let written = 0;
      const d: TypecheckDeps = {
        root: () => "/wt",
        state: () => (calls++ === 0 ? input : after),
        tsc: () => ({ status, output }),
        write: () => void written++,
      };
      return [checkTypecheck("/wt", d).code, written];
    };
    assert.deepEqual(run(0, ""), [0, 1]);
    assert.deepEqual(run(2, "x.ts(1,1): error TS2304: y"), [1, 0]);
    assert.deepEqual(run(1, "could not determine executable to run"), [3, 0]);
    assert.deepEqual(run(null, ""), [3, 0]);
    assert.deepEqual(run(0, "", { ...input, body: "outra" }), [3, 0]);
    assert.deepEqual(run(0, "", { ...input, head: "outro" }), [3, 0]);
  });

  it("o teto do tsc desconta o tempo do hook e cabe no despachante, que roda o guard mesmo com o filtro estourado", () => {
    assert.equal(typecheckTimeoutMs(200), 75_000);
    assert.equal(typecheckTimeoutMs(12_345.678), 67_654);
    assert.equal(typecheckTimeoutMs(95_000), 1_000);
    const guard = GUARDS.find((g: { file: string }) => g.file === "block-pr-create-tsc-failure.mjs")!;
    assert.ok(TYPECHECK_TIMEOUT_MS + 10_000 <= guard.timeoutMs);
    assert.equal(guard.onFilterError, "run");
  });
});
