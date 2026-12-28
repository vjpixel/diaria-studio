/**
 * test/antigravity-cleanup-16501.test.ts (#16501, pontos do comentário 1)
 *
 * Limpeza das pastas temporárias do agy: sinal durante trecho síncrono, saída
 * com pasta presa e a pasta de trabalho da geração.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createIsolatedHome, trackTempDir } from "../scripts/lib/antigravity-env.js";
// @ts-expect-error script .js sem declaração de tipos
import { generateWithAntigravity } from "../scripts/antigravity-image.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

const nextImmediate = () => new Promise((resolve) => setImmediate(resolve));

function runModule(code: string) {
  return spawnSync(process.execPath, ["--input-type=module", "-e", code], { cwd: ROOT, encoding: "utf8", timeout: 30_000 });
}

describe("#16501 — sinal durante trecho síncrono", () => {
  it("os listeners de sinal só saem depois de o event loop girar", async () => {
    await nextImmediate();
    await nextImmediate();
    const before = process.listenerCount("SIGTERM");
    const iso = createIsolatedHome({ HOME: "/nao-existe" });
    assert.equal(iso.cleanup(), true);
    assert.equal(process.listenerCount("SIGTERM"), before + 1, "removido cedo demais, o sinal pendente se perde");
    await nextImmediate();
    await nextImmediate();
    await nextImmediate();
    assert.equal(process.listenerCount("SIGTERM"), before);
  });

  // No Windows, `process.kill` no próprio processo o encerra sem passar pelo handler.
  it("SIGTERM recebido antes da limpeza síncrona ainda encerra o processo", { skip: process.platform === "win32" }, () => {
    const r = runModule(`
      const { createIsolatedHome } = await import('./scripts/lib/antigravity-env.js');
      const iso = createIsolatedHome({ HOME: '/nao-existe' });
      process.kill(process.pid, 'SIGTERM');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
      iso.cleanup();
      setTimeout(() => process.stdout.write('sobreviveu'), 500);`);
    assert.equal(r.signal, "SIGTERM", r.stderr);
    assert.equal(r.stdout, "");
  });
});

describe("#16501 — pasta presa", () => {
  it("a nova tentativa não repete o prazo inteiro", (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-presa-"));
    let locked = true;
    const cleanup = trackTempDir(dir, {
      retryMs: 1500,
      rm: (d: string, o: fs.RmOptions) => {
        if (locked) throw new Error("EPERM simulado");
        fs.rmSync(d, o);
      },
    });
    t.mock.method(console, "error", () => {});
    try {
      assert.equal(cleanup(), false);
      const start = Date.now();
      assert.equal(cleanup(), false);
      assert.ok(Date.now() - start < 1000, `${Date.now() - start} ms`);
    } finally {
      locked = false;
      cleanup();
    }
    assert.equal(fs.existsSync(dir), false);
  });
});

describe("#16501 — pasta de trabalho da geração", () => {
  it("presa no fim da geração, é apagada na saída do processo", () => {
    const r = runModule(`
      import fs from 'node:fs';
      const { generateWithAntigravity } = await import('./scripts/antigravity-image.js');
      let locked = true;
      let tmp = '';
      const rm = (d, o) => { if (locked) throw new Error('EPERM simulado'); fs.rmSync(d, o); };
      await generateWithAntigravity({ positive: 'x' }, 'unused.jpg', {},
        async (_a, cwd) => { tmp = cwd; return { status: 1, stderr: 'falha' }; },
        { rm, retryMs: 0 }).catch(() => {});
      process.stdout.write(tmp);
      locked = false;`);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /antigravity-img-/);
    assert.equal(fs.existsSync(r.stdout), false, r.stdout);
  });

  it("um sinal durante a geração apaga a pasta de trabalho", () => {
    const r = runModule(`
      const { generateWithAntigravity } = await import('./scripts/antigravity-image.js');
      await generateWithAntigravity({ positive: 'x' }, 'unused.jpg', {}, async (_a, cwd) => {
        process.stdout.write(cwd);
        process.emit('SIGTERM', 'SIGTERM');
        await new Promise((resolve) => setTimeout(resolve, 5000));
        return { status: 1 };
      });`);
    const tmp = r.stdout;
    assert.match(tmp, /antigravity-img-/, r.stderr);
    assert.equal(fs.existsSync(tmp), false, tmp);
  });

  it("num sinal, o HOME com a credencial é apagado antes da pasta de trabalho presa", () => {
    const r = runModule(`
      import fs from 'node:fs';
      import path from 'node:path';
      const { generateWithAntigravity } = await import('./scripts/antigravity-image.js');
      const rm = (d, o) => {
        fs.writeSync(1, d + '\\n');
        if (path.basename(d).startsWith('antigravity-img-')) throw new Error('EPERM simulado');
        fs.rmSync(d, o);
      };
      await generateWithAntigravity({ positive: 'x' }, 'unused.jpg', {}, async () => {
        process.emit('SIGTERM', 'SIGTERM');
        await new Promise((resolve) => setTimeout(resolve, 5000));
        return { status: 1 };
      }, { rm, retryMs: 0 });`);
    const attempts = r.stdout.split("\n").filter(Boolean);
    const stuck = attempts.find((d) => path.basename(d).startsWith("antigravity-img-"));
    try {
      assert.ok(attempts.length >= 2, r.stderr);
      assert.match(path.basename(attempts[0]), /^agy-home-/);
      assert.equal(fs.existsSync(attempts[0]), false, attempts[0]);
    } finally {
      if (stuck) fs.rmSync(stuck, { recursive: true, force: true });
    }
  });

  it("falha na geração continua sendo o erro devolvido", async () => {
    await assert.rejects(
      generateWithAntigravity({ positive: "x" }, "unused.jpg", {}, async () => ({ status: 1, stderr: "causa real" })),
      /ANTIGRAVITY_FAILED exit=1: causa real/,
    );
  });
});
