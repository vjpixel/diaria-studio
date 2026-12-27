/**
 * #17162: ocorrências de rotina (lock negado, base que andou, CI do HEAD novo
 * sem verde, review não transportado) entravam no resumo do Telegram como
 * causa de erro de infra. Roda as funções reais com `npx`/`gh`/`git` falsos.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { mergeLockAcquireOutcome } from "../scripts/lib/sessions/merge-lock.ts";

const SKIP_WIN32 = process.platform === "win32" && "#11243: executa script bash do continuo/hermes, que só roda no 300 (Linux)";

const SCRIPT = fileURLToPath(new URL("../hermes/scripts/continuo-pr-review.sh", import.meta.url));
const fn = (name: string) => readFileSync(SCRIPT, "utf8").match(new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?^\\}`, "m"))![0];

/** Roda `call` e devolve o código gravado no log e o resumo entregue. */
function run(funcName: string, call: string, fakes: string): { code: string; summary: string } {
  const dir = mkdtempSync(join(tmpdir(), "continuo-so-log-"));
  const log = join(dir, "infra-errors.jsonl");
  const bash = `set -euo pipefail
${fn("log_infra_error")}
${fn(funcName)}
git() { :; }
release_merge_lock() { :; }
INFRA_ERROR_LOG="$LOG"; INFRA_ERRORS=0; INFRA_ERROR_SUMMARY=""; TARGET_REPO=""; LOCK_BLOCKED=0; MERGE_LOCK_MAX_RETRIES=1
${fakes}
${call}
printf '%s' "$INFRA_ERROR_SUMMARY"`;
  try {
    const summary = execFileSync("bash", ["-c", bash], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, LOG: log },
    });
    const entry = JSON.parse(readFileSync(log, "utf8").trim()) as { exit_code: string };
    return { code: entry.exit_code, summary };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const GATE = `npx() { printf '{"details":{"reviewedHeadSha":"${"a".repeat(40)}"}}'; }`;

const lock = (output: string) =>
  run("try_merge_gate", "try_merge_gate 42", `${GATE}
acquire_merge_lock_with_retry() { LOCK_ACQUIRE_LAST_OUTPUT='${output}'; return 1; }`);

const base = (compare: string) =>
  run("try_merge_gate", "try_merge_gate 42", `npx() {
  case "$*" in
    *update-branch*) return 0 ;;
    *) printf '{"details":{"reviewedHeadSha":"${"a".repeat(40)}"}}' ;;
  esac
}
acquire_merge_lock_with_retry() { :; }
gh() { case "$*" in *compare*) ${compare} ;; *) printf 'master' ;; esac; }`);

const VERDICT_FAIL = "[check-pr-checks-gate] PR #42: verdict=fail — 1 check reprovado";

const retry = (ciRc: number, staleRc: number, ciOut = ciRc === 1 ? VERDICT_FAIL : "") =>
  run("retry_merge_after_base_refresh", "retry_merge_after_base_refresh 42 abc123", `BASE_REFRESH_WAIT_S=1; BASE_REFRESH_WAIT_BUDGET_S=1; BASE_REFRESH_POLL_S=1
npx() {
  case "$*" in
    *check-pr-checks-gate*) printf '%s\\n' '${ciOut}' >&2; return ${ciRc} ;;
    *) return ${staleRc} ;;
  esac
}`);

describe("continuo-pr-review.sh: rotina fica fora do resumo de erro (#17162)", { skip: SKIP_WIN32 }, () => {
  it("lock negado por outra sessão: só log; erro do registry: entra no resumo", () => {
    assert.deepEqual(lock("session-registry: merge-lock-acquire denied (held by another session)"), { code: "lock_blocked", summary: "" });
    assert.match(lock("session-registry: erro — ENOENT").summary, /lock_blocked.*ENOENT/);
  });

  it("#17203: lock já detido pela própria sessão entra no resumo", () => {
    const out = `session-registry: merge-lock-acquire ${mergeLockAcquireOutcome(false, "s1", { heldBy: "s1", acquiredAt: "2026-12-27T10:00:00Z" })}`;
    assert.match(lock(out).summary, /lock_blocked.*por esta sess/);
    const other = `session-registry: merge-lock-acquire ${mergeLockAcquireOutcome(false, "s1", { heldBy: "s2", acquiredAt: "2026-12-27T10:00:00Z" })}`;
    assert.equal(lock(other).summary, "");
  });

  it("base que andou: só log; compare ilegível: entra no resumo", () => {
    assert.deepEqual(base("printf 'behind\\t3'"), { code: "base_not_fresh", summary: "" });
    assert.match(base("return 1").summary, /base_not_fresh/);
  });

  it("volta no mesmo tick: CI do HEAD novo vermelho/pendente/conflito é só log; erro do gate entra", () => {
    for (const rc of [1, 2, 4]) assert.deepEqual(retry(rc, 0), { code: `base_refresh_ci_rc=${rc}`, summary: "" });
    assert.match(retry(3, 0).summary, /base_refresh_ci_rc=3/);
  });

  it("#17210: rc=1 sem a linha de veredito é crash do checker e entra no resumo", () => {
    assert.match(retry(1, 0, "TypeError: x is not a function").summary, /base_refresh_ci_rc=1.*TypeError/);
    assert.match(retry(1, 0, "").summary, /base_refresh_ci_rc=1/);
  });

  it("volta no mesmo tick: review não transportado (rc 0) é só log; checker falhando entra", () => {
    assert.deepEqual(retry(0, 0), { code: "base_refresh_no_carry_rc=0", summary: "" });
    assert.match(retry(0, 3).summary, /base_refresh_no_carry_rc=3/);
  });
});
