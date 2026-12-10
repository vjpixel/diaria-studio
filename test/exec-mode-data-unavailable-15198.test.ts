/**
 * #15198 — o preflight `exec-mode.ts --require-shared-issue-registry` acusava
 * "cloud" numa sessão local quando o link `data/` (Google Drive) ficava
 * indisponível por instantes: qualquer erro de `stat` virava cloud.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import {
  diagnoseSharedIssueRegistry,
  requireSharedIssueRegistry,
} from "../scripts/lib/exec-mode.ts";

const statFails = () => {
  throw Object.assign(new Error("EIO"), { code: "EIO" });
};
const lstatOk = () => ({});
const lstatFails = () => {
  throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
};
const dir = { isDirectory: () => true };

test("link data/ presente com stat falhando não é cloud: data-unavailable", () => {
  const sleeps: number[] = [];
  const d = diagnoseSharedIssueRegistry(
    { statFn: statFails, lstatFn: lstatOk, sleepFn: (ms) => sleeps.push(ms), retryDelayMs: 50 },
    {},
  );
  assert.equal(d, "data-unavailable");
  assert.deepEqual(sleeps, [50, 50], "2 retries antes de desistir");
  assert.throws(
    () => requireSharedIssueRegistry({ statFn: statFails, lstatFn: lstatOk, sleepFn: () => {} }, {}),
    (err: Error) => /#15198/.test(err.message) && !/bloqueada no cloud/.test(err.message) && !/deixe a fila/.test(err.message),
  );
});

test("indisponibilidade transitória: retry recupera e o preflight passa", () => {
  let calls = 0;
  const statFlaky = () => {
    calls++;
    if (calls === 1) throw new Error("EIO");
    return dir;
  };
  assert.equal(
    diagnoseSharedIssueRegistry({ statFn: statFlaky, lstatFn: lstatOk, sleepFn: () => {} }, {}),
    "local",
  );
  assert.doesNotThrow(() => {
    calls = 0;
    requireSharedIssueRegistry({ statFn: statFlaky, lstatFn: lstatOk, sleepFn: () => {} }, {});
  });
});

test("sem entrada data/ segue cloud, sem retry", () => {
  let slept = 0;
  assert.equal(
    diagnoseSharedIssueRegistry({ statFn: statFails, lstatFn: lstatFails, sleepFn: () => { slept++; } }, {}),
    "cloud",
  );
  assert.equal(slept, 0);
});

test("CLAUDE_CODE_REMOTE=true vence mesmo com data/ ok", () => {
  assert.equal(diagnoseSharedIssueRegistry({ statFn: () => dir, lstatFn: lstatOk }, { CLAUDE_CODE_REMOTE: "true" }), "cloud");
});

test("CLI: symlink data/ quebrado de verdade sai 1 com a mensagem do #15198, não a de cloud", { skip: process.platform === "win32" }, () => {
  const root = mkdtempSync(join(tmpdir(), "exec-mode-15198-"));
  try {
    symlinkSync(join(root, "alvo-que-nao-existe"), join(root, "data"));
    const tsx = resolve("node_modules/tsx/dist/cli.mjs");
    const cli = resolve("scripts/lib/exec-mode.ts");
    const r = spawnSync(process.execPath, [tsx, cli, "--require-shared-issue-registry"], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, CLAUDE_CODE_REMOTE: "false" },
    });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /#15198/);
    assert.doesNotMatch(r.stderr, /bloqueada no cloud/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
