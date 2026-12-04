/**
 * test/continuo-pr-review-same-tick-retry-14773-wrapper.test.ts (#14773)
 *
 * 1. Executa `test/continuo-pr-review-same-tick-retry-14773.test.sh` sob
 *    `node --test` (o `run-tests.ts` só varre `*.test.ts`, #7129): depois do
 *    update-branch do #13641, a mesma rodada espera o CI do HEAD novo,
 *    transporta o approve e roda o portão de novo, em vez de deixar o merge
 *    pro tick seguinte, quando a base já andou de novo (#14721).
 * 2. `check-continuo-review-stale.ts --carry-over-only` não consome tentativa
 *    de re-review quando o approve não transporta: a volta no mesmo tick não
 *    roda sessão de review, então gastar a tentativa ali levaria a PR ao
 *    `re-review-esgotado` do #8445 sem review nenhum.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fakeGhEnv, writeFakeGh } from "./_helpers/fake-gh.ts";

/** #11243: pulado só no Windows (Neo); no CI Linux e no `300` roda normal. */
const SKIP_WIN32 = process.platform === "win32" && "#11243: executa script bash do continuo/hermes, que só roda no 300 (Linux); no Git Bash do Windows symlink, chmod e jq não se comportam igual";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT_PATH = join(ROOT, "test/continuo-pr-review-same-tick-retry-14773.test.sh");
const STALE_CLI = join(ROOT, "scripts/check-continuo-review-stale.ts");

describe("continuo-pr-review.sh — volta ao portão no mesmo tick depois do update-branch (#14773)", { skip: SKIP_WIN32 }, () => {
  it("bash test/continuo-pr-review-same-tick-retry-14773.test.sh sai com exit 0", () => {
    let out = "";
    try {
      out = execFileSync("bash", [SCRIPT_PATH], { encoding: "utf8" });
    } catch (e) {
      const err = e as { stdout?: string; stderr?: string; message?: string };
      assert.fail(
        `continuo-pr-review-same-tick-retry-14773.test.sh falhou (regressão do #14773?) — stdout: ${err.stdout ?? ""} stderr: ${err.stderr ?? err.message ?? ""}`,
      );
    }
    assert.match(out, /TODOS OS TESTES PASSARAM/);
  });
});

describe("check-continuo-review-stale.ts --carry-over-only (#14773)", { skip: SKIP_WIN32 }, () => {
  const R = "8fc461e4d9961b366c78c858c6811cf0445c9fb0";
  const H = "1e5886e888455d86a67dac05e5fadb2b4c2bb051";

  function runStale(extra: string[]): { status: number | null; stdout: string; attemptsWritten: boolean } {
    const dir = mkdtempSync(join(tmpdir(), "stale-14773-"));
    try {
      const payload = JSON.stringify({
        headRefOid: H,
        baseRefName: "master",
        comments: [
          {
            authorAssociation: "OWNER",
            body: `Review automatizado (1 agente, effort low): approve\n<!-- continuo-review: run=1-2-3 at=2026-12-04T08:00:00Z verdict=approve head=${R} -->`,
          },
        ],
      });
      writeFileSync(join(dir, "payload.json"), payload);
      // #11487: gh falso só via helper (sonda + credencial neutralizada).
      writeFakeGh(dir, `#!/usr/bin/env bash\ncat "${join(dir, "payload.json")}"\n`);
      const attempts = join(dir, "attempts.json");
      // `--git-cwd` num diretório sem git: patch-id nulo, o approve não transporta.
      const r = spawnSync(
        process.execPath,
        ["--import", "tsx", STALE_CLI, "--pr", "7", "--git-cwd", dir, "--attempts-file", attempts, ...extra],
        { cwd: ROOT, encoding: "utf8", env: fakeGhEnv(dir) },
      );
      return { status: r.status, stdout: r.stdout, attemptsWritten: existsSync(attempts) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("sem a flag: stale sem transporte consome tentativa e sai 10 (controle)", () => {
    const r = runStale([]);
    assert.equal(r.status, 10, r.stdout);
    assert.equal(r.attemptsWritten, true);
  });

  it("com a flag: sai 0, carryOver=false e o arquivo de tentativas fica intocado", () => {
    const r = runStale(["--carry-over-only"]);
    assert.equal(r.status, 0, r.stdout);
    assert.equal(r.attemptsWritten, false);
    assert.equal(JSON.parse(r.stdout.trim()).carryOver, false);
  });
});
