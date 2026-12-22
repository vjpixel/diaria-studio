/**
 * #16210 — `spawnGhSync` sem `maxBuffer` (padrão do Node: 1 MiB) matava o
 * `gh issue list` do alarme de marcador de roteamento com `ENOBUFS`, e o log
 * culpava timeout. O binário aqui é o próprio node (parâmetro `bin`): nenhum
 * `gh` é chamado.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { GH_SPAWN_MAX_BUFFER, spawnGhSync, type GhSpawnResult } from "../scripts/lib/shared/gh-run.ts";
import { describeGhFailure, spawnGhWithRetry } from "../scripts/route-marker-staleness-alarm.ts";

const BYTES = 2 * 1024 * 1024;
const writeBig = ["-e", `process.stdout.write("x".repeat(${BYTES}))`];

test("#16210: stdout acima de 1 MiB chega inteiro com o maxBuffer default", () => {
  const res = spawnGhSync(writeBig, process.cwd(), 30_000, process.execPath);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout.length, BYTES);
  assert.equal(res.errorCode, undefined);
  assert.ok(GH_SPAWN_MAX_BUFFER > BYTES);
});

test("#16210: estouro do maxBuffer é falha marcada como ENOBUFS, não timeout", () => {
  const res = spawnGhSync(writeBig, process.cwd(), 30_000, process.execPath, undefined, 1024);
  assert.equal(res.status, null);
  assert.equal(res.errorCode, "ENOBUFS");
  assert.match(res.stderr, /ENOBUFS.*1024 bytes/);
  const msg = describeGhFailure(res, 60_000);
  assert.match(msg, /ENOBUFS/);
  assert.doesNotMatch(msg, /timeout de/);
});

test("#16210: timeout continua descrito como timeout", () => {
  const res = spawnGhSync(["-e", "setTimeout(() => {}, 30000)"], process.cwd(), 200, process.execPath);
  assert.equal(res.errorCode, "ETIMEDOUT");
  assert.match(describeGhFailure(res, 200), /timeout de 200ms/);
});

test("#16210: ENOBUFS é determinístico e não é retentado", () => {
  const enobufs: GhSpawnResult = { status: null, stdout: "", stderr: "", errorCode: "ENOBUFS" };
  let calls = 0;
  const { attempts } = spawnGhWithRetry(["issue", "list"], process.cwd(), 1_000, {
    spawn: () => {
      calls++;
      return enobufs;
    },
    sleep: () => assert.fail("não deve esperar para retentar"),
  });
  assert.equal(attempts, 1);
  assert.equal(calls, 1);
});
