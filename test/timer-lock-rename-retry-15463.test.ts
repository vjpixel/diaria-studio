/**
 * #15463: no Windows a renovação do lock (temporário + rename, #12157) falha com
 * EPERM quando outro processo lê o lock no mesmo instante. Antes a renovação só
 * voltava no ciclo seguinte (10 min); agora o rename refaz algumas vezes em poucos
 * ms. Os testes injetam um rename que falha com EPERM, sem depender de Windows.
 */
import { it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireTimerLock, TIMER_LOCK_RENAME_RETRY_MS, writeTimerLockAtomic, type RenameFn } from "../scripts/lib/diaria/timer-lock.ts";

function eperm(): NodeJS.ErrnoException {
  const e = new Error("EPERM: operation not permitted, rename") as NodeJS.ErrnoException;
  e.code = "EPERM";
  return e;
}

/** Rename que falha com `code` nas primeiras `failures` chamadas e depois renomeia de verdade. */
function flakyRename(failures: number, code = "EPERM"): { fn: RenameFn; calls: () => number } {
  let n = 0;
  return {
    fn: (src, dst) => {
      n++;
      if (n <= failures) {
        const e = eperm();
        e.code = code;
        throw e;
      }
      renameSync(src, dst);
    },
    calls: () => n,
  };
}

function tmpLock(): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), "timer-lock-15463-"));
  return { dir, path: join(dir, ".shorts-corte-timer.lock") };
}

it("#15463 writeTimerLockAtomic: EPERM uma ou duas vezes e depois o rename passa", () => {
  for (const failures of [1, 2]) {
    const { dir, path } = tmpLock();
    try {
      const rn = flakyRename(failures);
      writeTimerLockAtomic(path, "corpo novo\n", rn.fn);
      assert.equal(readFileSync(path, "utf8"), "corpo novo\n");
      assert.equal(rn.calls(), failures + 1);
      assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith(".tmp")), [], "temporário não sobra");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

it("#15463 writeTimerLockAtomic: esgotadas as tentativas, propaga o EPERM e não sobra temporário", () => {
  const { dir, path } = tmpLock();
  try {
    writeTimerLockAtomic(path, "antigo\n");
    const rn = flakyRename(Number.POSITIVE_INFINITY);
    assert.throws(() => writeTimerLockAtomic(path, "novo\n", rn.fn), (e: NodeJS.ErrnoException) => e.code === "EPERM");
    assert.equal(rn.calls(), TIMER_LOCK_RENAME_RETRY_MS.length);
    assert.equal(readFileSync(path, "utf8"), "antigo\n", "o lock fica como estava");
    assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith(".tmp")), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("#15463 writeTimerLockAtomic: erro que não é transitório não ganha retry", () => {
  const { dir, path } = tmpLock();
  try {
    const rn = flakyRename(Number.POSITIVE_INFINITY, "ENOENT");
    assert.throws(() => writeTimerLockAtomic(path, "x\n", rn.fn), (e: NodeJS.ErrnoException) => e.code === "ENOENT");
    assert.equal(rn.calls(), 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("#15463 retry é curto: poucas tentativas, poucos ms no total", () => {
  assert.ok(TIMER_LOCK_RENAME_RETRY_MS.length >= 3 && TIMER_LOCK_RENAME_RETRY_MS.length <= 6);
  const total = TIMER_LOCK_RENAME_RETRY_MS.reduce((a, b) => a + b, 0);
  assert.ok(total <= 200, `espera total ${total} ms`);
});

async function waitFor(cond: () => boolean, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 5));
  }
}

it("#15463 renovação com EPERM transitório renova no MESMO ciclo, sem log de falha", async () => {
  const { dir, path } = tmpLock();
  const errors: string[] = [];
  const orig = console.error;
  console.error = (...a: unknown[]) => void errors.push(a.join(" "));
  // 2 falhas e depois passa: a 1ª renovação tem que sair já com o beat_at.
  const rn = flakyRename(2);
  // 200 ms: o 1º ciclo (com as esperas do retry) termina bem antes do 2º, e a contagem não pega 2 ciclos.
  const release = acquireTimerLock(path, Date.now(), { heartbeatMs: 200, renameFn: rn.fn });
  try {
    assert.ok(release);
    await waitFor(() => rn.calls() >= 3);
    const body = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(typeof body.beat_at, "string", "lock renovado já no 1º ciclo");
    assert.equal(rn.calls(), 3, "um ciclo só: 2 EPERM + 1 rename que passou");
    assert.deepEqual(errors.filter((l) => l.includes("[timer-lock]")), []);
  } finally {
    release?.();
    console.error = orig;
    rmSync(dir, { recursive: true, force: true });
  }
});

it("#15463 renovação com EPERM persistente: falha segue visível no stderr e o lock fica de pé", async () => {
  const { dir, path } = tmpLock();
  const errors: string[] = [];
  const orig = console.error;
  console.error = (...a: unknown[]) => void errors.push(a.join(" "));
  const rn = flakyRename(Number.POSITIVE_INFINITY);
  const release = acquireTimerLock(path, Date.now(), { heartbeatMs: 20, renameFn: rn.fn });
  try {
    assert.ok(release);
    const before = readFileSync(path, "utf8");
    await waitFor(() => errors.some((l) => l.includes("[timer-lock]")));
    const line = errors.find((l) => l.includes("[timer-lock]"))!;
    assert.match(line, /renovação de .* falhou/);
    assert.match(line, /EPERM/);
    assert.equal(readFileSync(path, "utf8"), before, "lock antigo intacto");
    assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith(".tmp")), []);
  } finally {
    release?.();
    console.error = orig;
    rmSync(dir, { recursive: true, force: true });
  }
});
