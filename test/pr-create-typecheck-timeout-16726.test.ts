/**
 * #16726 — o `tsc` passava do teto do hook no Zen e a PR saía sem typecheck.
 * Agora o estouro nega, e só o comprovante da conferência à mão deste commit e
 * desta árvore libera a nova tentativa.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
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
    assert.match(reason, /cd "\/wt" && npx tsx scripts\/check-pr-create-typecheck\.ts\n/);
    assert.match(reason, /Só repita o gh pr create .*"comprovante gravado"/);
    assert.match(reason, new RegExp(`${TSC_PR_GUARD_BYPASS_ENV}=1`));
  });

  it("branch sem o script recebe o caminho do checkout do hook", () => {
    const out = handlePayload(payload, deps({ exists: () => false })) as Out;
    assert.match(out.hookSpecificOutput!.permissionDecisionReason!, /npx tsx "[^"]*studio\/scripts\/check-pr-create-typecheck\.ts"/);
  });

  it("com comprovante, deixa passar; git ilegível nega", () => {
    const ok = handlePayload(payload, deps({ readReceiptFn: () => ({ at: 0, warn: [] }) })) as Out;
    assert.equal(ok.hookSpecificOutput, undefined);
    assert.match(ok.systemMessage!, /saiu limpa/);
    const blind = handlePayload(payload, deps({ receiptInputFn: () => null, readReceiptFn: () => ({ at: 0, warn: [] }) })) as Out;
    assert.equal(blind.hookSpecificOutput?.permissionDecision, "deny");
  });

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
