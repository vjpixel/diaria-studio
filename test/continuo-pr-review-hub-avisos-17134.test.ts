/**
 * #17134: com o gate em rc=0 o contínuo descartava `.avisos` (vereditos de hub
 * sem fonte lida). Roda a `try_merge_gate` real com `npx`/`gh`/`git` falsos.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SKIP_WIN32 = process.platform === "win32" && "#11243: executa script bash do continuo/hermes, que só roda no 300 (Linux)";

const SCRIPT = fileURLToPath(new URL("../hermes/scripts/continuo-pr-review.sh", import.meta.url));

function runMergeGate(gate: object, mergeRc: number): string {
  const dir = mkdtempSync(join(tmpdir(), "continuo-avisos-"));
  const log = join(dir, "infra-errors.jsonl");
  const fn = (name: string) => readFileSync(SCRIPT, "utf8").match(new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?^\\}`, "m"))![0];
  const bash = `set -euo pipefail
${fn("log_infra_error")}
${fn("try_merge_gate")}
npx() { printf '%s' "$FAKE_GATE"; }
gh() {
  case "$*" in
    *compare*) printf 'ahead\\t0' ;;
    *"pr merge"*) return ${mergeRc} ;;
    *"pr view"*) printf 'OPEN\\t' ;;
    *) printf 'master' ;;
  esac
}
git() { :; }
acquire_merge_lock_with_retry() { :; }
release_merge_lock() { :; }
register_pending_data_writes() { :; }
INFRA_ERROR_LOG="$LOG"; INFRA_ERRORS=0; INFRA_ERROR_SUMMARY=""; MERGED=0; TARGET_REPO=""
try_merge_gate 42
echo "infra=$INFRA_ERRORS"
echo "resumo=[$INFRA_ERROR_SUMMARY]"`;
  try {
    const out = execFileSync("bash", ["-c", bash], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, LOG: log, FAKE_GATE: JSON.stringify(gate) },
    });
    if (mergeRc === 0) {
      assert.match(out, /infra=0/);
      assert.match(out, /resumo=\[\]/); // #17138
    }
    return existsSync(log) ? readFileSync(log, "utf8") : "";
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const GATE = { action: "merge", details: { reviewedHeadSha: "a".repeat(40) } };

describe("continuo-pr-review.sh: `.avisos` do gate (#17134)", { skip: SKIP_WIN32 }, () => {
  it("PR mergeada grava os avisos no log, sem contar erro de infra nem entrar no resumo (#17138)", () => {
    const log = runMergeGate({ ...GATE, avisos: ["hub-a: 1 veredito(s)", "hub-b: 2 veredito(s)"] }, 0);
    const entry = JSON.parse(log.trim()) as { pr: number; exit_code: string; reason: string };
    assert.deepEqual([entry.pr, entry.exit_code, entry.reason], [42, "hub_source_warning", "hub-a: 1 veredito(s); hub-b: 2 veredito(s)"]);
  });

  it("sem avisos, ou sem merge, não grava aviso", () => {
    assert.equal(runMergeGate(GATE, 0), "");
    assert.doesNotMatch(runMergeGate({ ...GATE, avisos: ["hub-a"] }, 1), /hub_source_warning/);
  });
});
