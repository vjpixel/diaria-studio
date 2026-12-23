/**
 * test/antigravity-isolated-home-16382.test.ts (#16382)
 *
 * O CLI de imagem roda com HOME descartável contendo só a credencial dele, e o
 * diretório é apagado em qualquer saída sem tocar no arquivo original.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { AGY_CREDENTIAL_FILES, createIsolatedHome } from "../scripts/lib/antigravity-env.js";
// @ts-expect-error script .js sem declaração de tipos
import { generateWithAntigravity } from "../scripts/antigravity-image.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const sd = { positive: "x", final_width: 200, final_height: 100 };

function fakeHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agy-real-home-"));
  const credential = path.join(home, AGY_CREDENTIAL_FILES[0]);
  fs.mkdirSync(path.dirname(credential), { recursive: true });
  fs.writeFileSync(credential, "isca-credencial");
  fs.writeFileSync(path.join(home, "outro-segredo"), "isca");
  return { home, credential };
}

function listFiles(dir: string): string[] {
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => !e.isDirectory())
    .map((e) => path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep).join("/"));
}

describe("#16382 — HOME isolado para o agy", () => {
  it("só a credencial entra; variáveis de perfil apontam para o isolado", () => {
    const real = fakeHome();
    try {
      const iso = createIsolatedHome({ HOME: real.home, APPDATA: "/real", HOMEDRIVE: "C:", PATH: "/bin" });
      assert.deepEqual(listFiles(iso.home), [AGY_CREDENTIAL_FILES[0]]);
      for (const key of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"]) {
        assert.ok(iso.env[key]!.startsWith(iso.home), key);
      }
      assert.equal(iso.env.HOMEDRIVE, undefined);
      assert.equal(iso.env.PATH, "/bin");
      iso.cleanup();
      assert.equal(fs.existsSync(iso.home), false);
      assert.equal(fs.readFileSync(real.credential, "utf8"), "isca-credencial");
    } finally {
      fs.rmSync(real.home, { recursive: true, force: true });
    }
  });

  it("sem permissão de link: cópia 600, e o original não é reescrito", () => {
    const real = fakeHome();
    try {
      const iso = createIsolatedHome({ HOME: real.home }, { symlink: () => { throw new Error("EPERM"); } });
      const copy = path.join(iso.home, AGY_CREDENTIAL_FILES[0]);
      assert.equal(fs.lstatSync(copy).isSymbolicLink(), false);
      if (process.platform !== "win32") assert.equal(fs.statSync(copy).mode & 0o777, 0o600);
      fs.writeFileSync(copy, "renovado");
      iso.cleanup();
      assert.equal(fs.readFileSync(real.credential, "utf8"), "isca-credencial");
    } finally {
      fs.rmSync(real.home, { recursive: true, force: true });
    }
  });

  it("a geração entrega o ambiente isolado ao CLI e o apaga também em erro", async () => {
    const before = process.env.HOME;
    const real = fakeHome();
    process.env.HOME = real.home;
    try {
      let seen = "";
      await assert.rejects(generateWithAntigravity(sd, "unused.jpg", {}, async (_args: string[], _cwd: string, _ms: number, env: Record<string, string>) => {
        seen = env.HOME;
        assert.notEqual(env.HOME, real.home);
        assert.deepEqual(listFiles(env.HOME), [AGY_CREDENTIAL_FILES[0]]);
        throw new Error("falha simulada");
      }), /falha simulada/);
      assert.ok(seen);
      assert.equal(fs.existsSync(seen), false);
      assert.ok(fs.existsSync(real.credential));
    } finally {
      if (before === undefined) delete process.env.HOME;
      else process.env.HOME = before;
      fs.rmSync(real.home, { recursive: true, force: true });
    }
  });

  it("sinal de término apaga o HOME isolado", { skip: process.platform === "win32" }, () => {
    const code = `
      const { createIsolatedHome } = await import('./scripts/lib/antigravity-env.js');
      const iso = createIsolatedHome({ HOME: '/nao-existe' });
      process.stdout.write(iso.home);
      process.kill(process.pid, 'SIGTERM');
      setTimeout(() => {}, 5000);`;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { cwd: ROOT, encoding: "utf8" });
    assert.equal(r.signal, "SIGTERM", r.stderr);
    assert.ok(r.stdout.includes("agy-home-"));
    assert.equal(fs.existsSync(r.stdout), false);
  });
});
