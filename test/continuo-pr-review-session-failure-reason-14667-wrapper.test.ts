/**
 * test/continuo-pr-review-session-failure-reason-14667-wrapper.test.ts (#14667)
 *
 * Executa `test/continuo-pr-review-session-failure-reason-14667.test.sh` sob
 * `node --test`, pra rodar em CI (mesmo padrão do wrapper do #6910).
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** #11243: pulado só no Windows (Neo); no CI Linux e no `300` roda normal. */
const SKIP_WIN32 = process.platform === "win32" && "#11243: executa script bash do continuo/hermes, que só roda no 300 (Linux); no Git Bash do Windows symlink, chmod e jq não se comportam igual";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT_PATH = join(ROOT, "test/continuo-pr-review-session-failure-reason-14667.test.sh");

describe("continuo-pr-review.sh — falha da sessão de review preserva o motivo (#14667)", { skip: SKIP_WIN32 }, () => {
  it("bash test/continuo-pr-review-session-failure-reason-14667.test.sh sai com exit 0", () => {
    let out = "";
    try {
      out = execFileSync("bash", [SCRIPT_PATH], { encoding: "utf8" });
    } catch (e) {
      const err = e as { stdout?: string; stderr?: string; message?: string };
      assert.fail(
        `continuo-pr-review-session-failure-reason-14667.test.sh falhou (regressão do #14667?) — stdout: ${err.stdout ?? ""} stderr: ${err.stderr ?? err.message ?? ""}`,
      );
    }
    assert.match(out, /TODOS OS TESTES PASSARAM/);
  });
});
