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
import sharp from "sharp";
import { AGY_CREDENTIAL_FILES, createIsolatedHome } from "../scripts/lib/antigravity-env.js";
// @ts-expect-error script .js sem declaração de tipos
import { buildAntigravityArgs, buildAntigravityPrompt, closestRatio, generateWithAntigravity } from "../scripts/antigravity-image.js";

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

/** Simula o `agy` 1.6.3 com shell e leitura negados: a imagem só existe no brain/ do HOME isolado. */
function fakeAgy(write: (brain: string) => Promise<void> | void, response = "done") {
  return async (_args: string[], _cwd: string, _ms: number, env: Record<string, string>) => {
    const brain = path.join(env.HOME, ".gemini", "antigravity-cli", "brain");
    fs.mkdirSync(brain, { recursive: true });
    await write(brain);
    return { status: 0, stdout: JSON.stringify({ status: "SUCCESS", response }) };
  };
}

async function jpg(brain: string, id: string, width = 1344, height = 756) {
  fs.mkdirSync(path.join(brain, id), { recursive: true });
  const file = path.join(brain, id, `${id}.jpg`);
  await sharp({ create: { width, height, channels: 3, background: "red" } }).jpeg().toFile(file);
  return file;
}

async function withOut(fn: (out: string) => Promise<void>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-out-"));
  try {
    await fn(path.join(dir, "out.jpg"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("#16382 — sem pular permissões, imagem recolhida do brain/", () => {
  const wide = { positive: "x", final_width: 1600, final_height: 800 };

  it("os argumentos não têm a opção e negam leitura e shell", () => {
    const args: string[] = buildAntigravityArgs({ model: "m", timeout_seconds: 90 }, "p");
    assert.equal(args.includes("--dangerously-skip-permissions"), false);
    const { permissions } = JSON.parse(args[args.indexOf("--settings") + 1]);
    assert.deepEqual(permissions.allow, []);
    for (const rule of ["read_file(*)", "command(*)"]) assert.ok(permissions.deny.includes(rule), rule);
    assert.ok(args.includes("--sandbox"));
  });

  it("o prompt não pede para salvar e usa uma proporção que o gerador tem", () => {
    const prompt: string = buildAntigravityPrompt(wide);
    assert.match(prompt, /Aspect ratio: 16:9\./);
    assert.doesNotMatch(prompt, /save it as|image\.png/);
    assert.deepEqual([[800, 450], [1080, 1350], [1024, 1024]].map(([w, h]) => closestRatio(w, h)), ["16:9", "3:4", "1:1"]);
  });

  it("usa a imagem do brain/, cortada para 2:1", () => withOut(async (out) => {
    await generateWithAntigravity(wide, out, {}, fakeAgy(async (brain) => { await jpg(brain, "abc"); }));
    const meta = await sharp(out).metadata();
    assert.deepEqual([meta.width, meta.height], [1600, 800]);
  }));

  it("nenhuma imagem: NO_IMAGE_FILE com a causa; caminho citado na resposta é ignorado", () => withOut(async (out) => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "agy-fora-"));
    try {
      const file = await jpg(outside, "fora");
      await assert.rejects(
        generateWithAntigravity(wide, out, {}, fakeAgy(() => {}, `429 RESOURCE_EXHAUSTED ${file}`)),
        /NO_IMAGE_FILE.*RESOURCE_EXHAUSTED/,
      );
      assert.equal(fs.existsSync(out), false);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  }));

  it("duas imagens: erro", () => withOut(async (out) => {
    await assert.rejects(
      generateWithAntigravity(wide, out, {}, fakeAgy(async (brain) => { await jpg(brain, "a"); await jpg(brain, "b"); })),
      /ANTIGRAVITY_AMBIGUOUS_IMAGE/,
    );
    assert.equal(fs.existsSync(out), false);
  }));

  it("symlink no brain/ é recusado", () => withOut(async (out) => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "agy-alvo-"));
    try {
      await assert.rejects(
        generateWithAntigravity(wide, out, {}, fakeAgy((brain) => {
          fs.mkdirSync(path.join(brain, "a"));
          // Junction dispensa privilégio no Windows; nos demais o tipo é ignorado.
          fs.symlinkSync(outside, path.join(brain, "a", "a.jpg"), "junction");
        })),
        /ANTIGRAVITY_INVALID_FILE/,
      );
      assert.equal(fs.existsSync(out), false);
      assert.ok(fs.existsSync(outside));
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  }));
});
