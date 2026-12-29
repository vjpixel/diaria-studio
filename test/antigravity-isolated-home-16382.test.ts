/**
 * test/antigravity-isolated-home-16382.test.ts (#16382)
 *
 * O CLI de imagem roda com HOME descartável contendo só a credencial dele, e o
 * diretório é apagado em qualquer saída sem tocar no arquivo original.
 */
import { describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { AGY_CREDENTIAL_FILES, AGY_SESSION_MARKER, createIsolatedHome, removeDirBestEffort } from "../scripts/lib/antigravity-env.js";
import { runAgyUsageStatus } from "../scripts/lib/preflight-external-locks.ts";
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

  it("#16604: o marcador de sessão entra vazio, sem copiar conteúdo do perfil", () => {
    const real = fakeHome();
    try {
      fs.writeFileSync(path.join(real.home, AGY_SESSION_MARKER), "conteúdo que não pode vazar");
      const iso = createIsolatedHome({ HOME: real.home });
      assert.deepEqual(listFiles(iso.home).sort(), [AGY_CREDENTIAL_FILES[0], AGY_SESSION_MARKER].sort());
      assert.equal(fs.readFileSync(path.join(iso.home, AGY_SESSION_MARKER), "utf8"), "");
      iso.cleanup();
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

  it("sinal de término apaga todos os HOMEs isolados do processo", () => {
    // `emit` dispara o handler também no Windows, onde não há sinal entre processos.
    const code = `
      const { createIsolatedHome } = await import('./scripts/lib/antigravity-env.js');
      const a = createIsolatedHome({ HOME: '/nao-existe' });
      const b = createIsolatedHome({ HOME: '/nao-existe' });
      process.stdout.write(a.home + '\\n' + b.home);
      process.emit('SIGTERM', 'SIGTERM');
      setTimeout(() => {}, 5000);`;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { cwd: ROOT, encoding: "utf8", timeout: 30_000 });
    if (process.platform !== "win32") assert.equal(r.signal, "SIGTERM", r.stderr);
    const homes = r.stdout.split("\n");
    assert.equal(homes.length, 2, r.stderr);
    for (const home of homes) assert.equal(fs.existsSync(home), false, home);
  });
});

/** `rm` que falha com EPERM enquanto `locked`, como uma pasta em uso no Windows. */
function lockableRm() {
  const state = { locked: true, calls: 0 };
  const rm = (dir: string, options: { recursive: boolean; force: boolean }) => {
    state.calls++;
    if (state.locked) throw new Error("EPERM simulado");
    fs.rmSync(dir, options);
  };
  return { state, rm };
}

describe("#16382 — falha de limpeza não troca o resultado", () => {
  it("cleanup não lança, mantém os listeners e apaga numa nova tentativa", (t) => {
    const before = process.listenerCount("exit");
    const { state, rm } = lockableRm();
    const iso = createIsolatedHome({ HOME: "/nao-existe" }, { rm, retryMs: 150 });
    const warn = t.mock.method(console, "error", () => {});
    assert.equal(iso.cleanup(), false);
    assert.equal(iso.cleanup(), false);
    assert.equal(warn.mock.callCount(), 1, "o aviso não se repete");
    assert.ok(state.calls > 1, "tentou mais de uma vez");
    assert.equal(process.listenerCount("exit"), before + 1);
    state.locked = false;
    assert.equal(iso.cleanup(), true);
    assert.equal(process.listenerCount("exit"), before);
    assert.equal(fs.existsSync(iso.home), false);
  });

  it("geração com sucesso fica de pé e o erro real não é escondido", () => withOut(async (out) => {
    const { state, rm } = lockableRm();
    let tmpDir = "";
    let home = "";
    const run = (response: string, image: boolean) => async (args: string[], cwd: string, ms: number, env: Record<string, string>) => {
      tmpDir = cwd;
      home = env.HOME;
      return fakeAgy(async (brain) => { if (image) await jpg(brain, "abc"); }, response)(args, cwd, ms, env);
    };
    const leftovers: string[] = [];
    try {
      await generateWithAntigravity(sd, out, {}, run("done", true), { rm, retryMs: 0 });
      leftovers.push(tmpDir, home);
      assert.ok(fs.existsSync(out));
      await assert.rejects(generateWithAntigravity(sd, out, {}, run("429 RESOURCE_EXHAUSTED", false), { rm, retryMs: 0 }), /NO_IMAGE_FILE.*RESOURCE_EXHAUSTED/);
      leftovers.push(tmpDir, home);
      assert.equal(state.calls, 4, "as duas pastas são tentadas em cada geração");
    } finally {
      state.locked = false; // a saída do processo apaga os HOMEs que ficaram
      for (const dir of leftovers) fs.rmSync(dir, { recursive: true, force: true });
    }
  }));

  it("a sonda do preflight devolve o resultado do agy mesmo sem conseguir limpar", () => {
    const { state, rm } = lockableRm();
    let home = "";
    try {
      const r = runAgyUsageStatus(((_c: string, _a: string[], o: { env: NodeJS.ProcessEnv }) => {
        home = o.env.HOME!;
        return { status: 0, stdout: "ok", stderr: "" };
      }) as unknown as typeof spawnSync, { rm, retryMs: 0 });
      assert.equal(r.status, 0);
      assert.equal(r.stdout, "ok");
    } finally {
      state.locked = false;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("espera um processo soltar a pasta (EPERM real no Windows)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-lock-"));
    const child = spawn(process.execPath, ["-e", "process.stdout.write('ok'); setTimeout(() => {}, 700)"], { cwd: dir, stdio: ["ignore", "pipe", "ignore"] });
    try {
      await new Promise((resolve) => child.stdout.once("data", resolve));
      assert.equal(removeDirBestEffort(dir, { retryMs: 5000 }), true);
      assert.equal(fs.existsSync(dir), false);
    } finally {
      child.kill();
    }
  });
});

/**
 * Simula o `agy` 1.6.3 com shell e leitura negados: a imagem só existe em
 * `brain/{id}/*.jpg` do HOME isolado, layout medido no Neo (comentário de
 * medição de 23/12/2026 na #16382), 1344x756.
 */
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
    assert.deepEqual(permissions.deny, ["read_file(*)", "command(*)", "read_url(*)", "execute_url(*)", "mcp(*)"]);
    assert.ok(args.includes("--sandbox"));
  });

  it("o prompt não pede para salvar e usa uma proporção que o gerador tem", () => {
    const prompt: string = buildAntigravityPrompt(wide);
    assert.match(prompt, /Aspect ratio: 16:9\./);
    assert.doesNotMatch(prompt, /save it as|image\.png/);
    assert.match(prompt, /cropped afterwards to the final 2:1 proportion/);
    assert.doesNotMatch(buildAntigravityPrompt({ positive: "x", final_width: 800, final_height: 450 }), /cropped afterwards/);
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

  it("duas cópias idênticas são aceitas", () => withOut(async (out) => {
    await generateWithAntigravity(wide, out, {}, fakeAgy(async (brain) => {
      const first = await jpg(brain, "a");
      fs.mkdirSync(path.join(brain, "b"));
      fs.copyFileSync(first, path.join(brain, "b", "b.jpg"));
    }));
    assert.ok(fs.existsSync(out));
  }));

  it("a lista do brain/ não empurra a causa para fora dos 400 caracteres do run-log", () => withOut(async (out) => {
    const response = `429 RESOURCE_EXHAUSTED ${"x".repeat(600)}`;
    await assert.rejects(generateWithAntigravity(wide, out, {}, fakeAgy((brain) => {
      for (let i = 0; i < 8; i++) fs.writeFileSync(path.join(brain, `arquivo-de-registro-${i}.json`), "{}");
    }, response)), (e: Error) => e.message.slice(-400).includes("429 RESOURCE_EXHAUSTED"));
  }));

  it("sem imagem, o erro lista o que havia no brain/", () => withOut(async (out) => {
    await assert.rejects(generateWithAntigravity(wide, out, {}, fakeAgy((brain) => {
      fs.mkdirSync(path.join(brain, "a"));
      fs.writeFileSync(path.join(brain, "a", "saida.webp"), "x");
    })), /NO_IMAGE_FILE.*\[brain\/: saida\.webp\]/);
  }));

  /** #17590: `older` é a mais antiga; o caminho dela vem DEPOIS na ordem alfabética. */
  async function twoImages(brain: string, olderName: string, newerName: string) {
    for (const [dir, name, background] of [["a", newerName, "blue"], ["b", olderName, "red"]]) {
      fs.mkdirSync(path.join(brain, dir), { recursive: true });
      await sharp({ create: { width: 1344, height: 756, channels: 3, background } }).jpeg().toFile(path.join(brain, dir, name));
    }
    return { older: path.join(brain, "b", olderName), newer: path.join(brain, "a", newerName) };
  }

  async function capturingStderr(fn: () => Promise<void>) {
    const lines: string[] = [];
    const spy = mock.method(console, "error", (...args: unknown[]) => { lines.push(args.join(" ")); });
    try {
      await fn();
    } finally {
      spy.mock.restore();
    }
    return lines.join("\n");
  }

  async function assertRed(out: string) {
    const { data } = await sharp(out).raw().toBuffer({ resolveWithObject: true });
    assert.ok(data[0] > 200 && data[2] < 60, `esperava a imagem vermelha (mais antiga), veio rgb(${data[0]},${data[1]},${data[2]})`);
  }

  it("#17590: imagens diferentes: usa a mais antiga pelo carimbo do nome e avisa", () => withOut(async (out) => {
    const stderr = await capturingStderr(() => generateWithAntigravity(wide, out, {}, fakeAgy(async (brain) => {
      // Nomes reais do agy numa mesma chamada, 28/12/2026 (#17308).
      const { older, newer } = await twoImages(brain, "copper_robots_impasto_1798502422719.jpg", "copper_robots_vangogh_v2_1798502444866.jpg");
      // mtime invertido: o carimbo do nome manda.
      fs.utimesSync(older, new Date(2_000_000), new Date(2_000_000));
      fs.utimesSync(newer, new Date(1_000_000), new Date(1_000_000));
    })));
    await assertRed(out);
    assert.match(stderr, /ANTIGRAVITY_MULTIPLE_IMAGES: 2 imagens.*copper_robots_impasto_1798502422719\.jpg/);
  }));

  it("#17590: sem carimbo no nome, vale o mtime mais antigo", () => withOut(async (out) => {
    const stderr = await capturingStderr(() => generateWithAntigravity(wide, out, {}, fakeAgy(async (brain) => {
      const { older, newer } = await twoImages(brain, "img.jpg", "img_v2.jpg");
      fs.utimesSync(older, new Date(1_000_000), new Date(1_000_000));
      fs.utimesSync(newer, new Date(2_000_000), new Date(2_000_000));
    })));
    await assertRed(out);
    assert.match(stderr, /usando a mais antiga com proporção válida, img\.jpg/);
  }));

  it("#17590: mais antiga com proporção errada: usa a próxima que passa", () => withOut(async (out) => {
    const stderr = await capturingStderr(() => generateWithAntigravity(wide, out, {}, fakeAgy(async (brain) => {
      await jpg(brain, "quadrada_1790000000000", 1024, 1024);
      await jpg(brain, "larga_1790000009999");
    })));
    assert.equal(fs.existsSync(out), true);
    assert.match(stderr, /proporção válida, larga_1790000009999\.jpg/);
  }));

  it("#17590: nenhuma com a proporção certa: erro", () => withOut(async (out) => {
    await assert.rejects(
      generateWithAntigravity(wide, out, {}, fakeAgy(async (brain) => {
        await jpg(brain, "a_1790000000000", 1024, 1024);
        await jpg(brain, "b_1790000009999", 800, 1000);
      })),
      /ANTIGRAVITY_/,
    );
    assert.equal(fs.existsSync(out), false);
  }));

  it("#17590: candidata não regular que não seria escolhida também é recusada", () => withOut(async (out) => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "agy-alvo-"));
    try {
      await assert.rejects(
        generateWithAntigravity(wide, out, {}, fakeAgy(async (brain) => {
          await jpg(brain, "a_1000000000000");
          fs.mkdirSync(path.join(brain, "b"));
          fs.symlinkSync(outside, path.join(brain, "b", "b_1790000000000.jpg"), "junction");
        })),
        /ANTIGRAVITY_INVALID_FILE/,
      );
      assert.equal(fs.existsSync(out), false);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  }));

  it("symlink no brain/ é recusado", () => withOut(async (out) => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "agy-alvo-"));
    const target = path.join(outside, "alvo.txt");
    fs.writeFileSync(target, "isca");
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
      assert.equal(fs.readFileSync(target, "utf8"), "isca");
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  }));
});
