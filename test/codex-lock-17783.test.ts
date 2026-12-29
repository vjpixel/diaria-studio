/**
 * test/codex-lock-17783.test.ts (#17783)
 *
 * Toda geração pelo Codex pega vaga; a que antecede a API paga roda sozinha.
 * O Codex aqui é um executável falso no PATH (ou uma função): nada é gerado.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import {
  codexLockArgs,
  parseCodexLockArgs,
  runCodexLocked,
  withCodexSlot,
  withCodexSolo,
  withCodexSoloRetry,
} from "../scripts/lib/codex-solo-lock.ts";
import { lockHostId } from "../scripts/lib/file-lock.ts";
import { runImageScript } from "../scripts/lib/run-image-script.ts";
import { runWithImageFallback } from "../scripts/lib/image-backends.ts";
import { eiaSoloWaitS } from "../scripts/eia-compose.ts";
import { generateCarouselImage } from "../scripts/carrossel-narrativo.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(ROOT, "scripts", "codex-image.js");
const posix = { skip: process.platform === "win32" && "o Codex falso é um script com shebang" };
const tmp = () => mkdtempSync(join(tmpdir(), "codex-lock-"));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 1500; i++) {
    if (cond()) return;
    await sleep(10);
  }
  assert.fail(`não aconteceu: ${what}`);
}

/** Ocupa uma vaga (ou o que `lock` pegar) até `release()`. */
async function hold(lock: (fn: () => Promise<void>) => Promise<void>) {
  let release!: () => void;
  let entered = false;
  const done = lock(() => new Promise<void>((r) => { entered = true; release = r; }));
  await until(() => entered, "trava tomada");
  return { release: async () => { release(); await done; } };
}

/**
 * Ambiente do CLI real: HOME temporário (é onde a trava mora) e um `codex` falso
 * que marca `started`, espera o arquivo `go` e grava uma imagem.
 */
async function fakeCodexEnv({ fail = false, gated = false } = {}) {
  const dir = tmp();
  const bin = join(dir, "bin");
  const home = join(dir, "home");
  mkdirSync(bin, { recursive: true });
  mkdirSync(home, { recursive: true });
  await sharp({ create: { width: 64, height: 64, channels: 3, background: "#00a0a0" } }).png().toFile(join(dir, "src.png"));
  writeFileSync(join(bin, "codex"), `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path");
const dir = ${JSON.stringify(dir)};
const id = "11111111-2222-3333-4444-555555555555";
fs.writeFileSync(path.join(dir, "started"), "1");
const born = Date.now();
const timer = setInterval(() => {
  if (Date.now() - born > 20000) process.exit(9); // teste que falhou não deixa processo órfão
  if (${gated} && !fs.existsSync(path.join(dir, "go"))) return;
  clearInterval(timer);
  if (${fail}) { console.error("429"); process.exit(1); }
  const out = path.join(dir, "home", ".codex", "generated_images", id);
  fs.mkdirSync(out, { recursive: true });
  fs.copyFileSync(path.join(dir, "src.png"), path.join(out, "a.png"));
  fs.copyFileSync(path.join(dir, "src.png"), "image.png");
  console.log(JSON.stringify({ type: "thread.started", thread_id: id }));
  console.log(JSON.stringify({ type: "turn.completed" }));
}, 10);
`);
  chmodSync(join(bin, "codex"), 0o755);
  writeFileSync(join(dir, "platform.config.json"), "{}");
  writeFileSync(join(dir, "p.json"), JSON.stringify({ positive: "p" }));
  const lockDir = join(home, ".cache", "diaria-codex-lock");
  const run = (...flags: string[]) => {
    const child = spawn(process.execPath, [CLI, "p.json", "out.jpg", ...flags], {
      cwd: dir,
      env: { PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, CODEX_HOME: join(home, ".codex") },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (c) => (stderr += c));
    return new Promise<{ code: number | null; stderr: string }>((r) => child.on("close", (code) => r({ code, stderr })));
  };
  return {
    dir,
    lockDir,
    run,
    started: () => existsSync(join(dir, "started")),
    go: () => writeFileSync(join(dir, "go"), "1"),
    output: () => existsSync(join(dir, "out.jpg")),
  };
}

describe("#17783: CLI do codex-image.js (Etapa 3 e É IA?)", posix, () => {
  it("com a vaga da Etapa 3 ocupada, a repetição do carrossel espera", async () => {
    const env = await fakeCodexEnv({ gated: true });
    const stage3 = env.run();
    await until(env.started, "Codex da Etapa 3 em voo");

    const ed = join(tmp(), "261230");
    const carouselDir = join(ed, "_internal", "carrossel", "d1-desenho");
    mkdirSync(carouselDir, { recursive: true });
    let calls = 0;
    const carousel = generateCarouselImage("p", join(carouselDir, "a.jpg"), [], [1728, 2160], carouselDir, {
      config: { image_generator: "codex", image_generator_last_resort: "gemini" },
      lock: { dir: env.lockDir, pollMs: 5, waitMs: 20_000 },
      codex: async () => {
        if (++calls === 1) throw new Error("429");
        assert.equal(env.output(), true, "repetição rodou com a Etapa 3 em voo");
      },
      gemini: async () => assert.fail("API paga não devia rodar"),
    });
    await sleep(100);
    assert.equal(calls, 1);
    env.go();
    assert.equal((await stage3).code, 0);
    await carousel;
    assert.equal(calls, 2);
  });

  it("inverso: com a vaga do carrossel ocupada, a repetição da Etapa 3 (--solo) espera", async () => {
    const env = await fakeCodexEnv();
    const carousel = await hold((fn) => withCodexSlot(fn, { dir: env.lockDir }));
    const retry = env.run("--solo");
    await until(() => existsSync(join(env.lockDir, "gate.lock")), "repetição segurando o portão");
    await sleep(100);
    assert.equal(env.started(), false);
    await carousel.release();
    const { code, stderr } = await retry;
    assert.equal(code, 0, stderr);
    assert.equal(env.output(), true);
  });

  it("prazo vencido: não gera e a API paga não é usada (exit 75 atravessa o processo)", async () => {
    const env = await fakeCodexEnv();
    const carousel = await hold((fn) => withCodexSlot(fn, { dir: env.lockDir }));
    const { code, stderr } = await env.run("--solo", "--lock-wait", "0.1");
    await carousel.release();
    assert.equal(code, 75, stderr);
    assert.match(stderr, /não veio no prazo/);
    assert.equal(env.started(), false);
  });

  it("edição sozinha: gera sem esperar e não deixa vaga para trás", async () => {
    for (const flags of [[], ["--solo"]]) {
      const env = await fakeCodexEnv();
      const { code, stderr } = await env.run(...flags, "--lock-wait", "0");
      assert.equal(code, 0, stderr);
      assert.doesNotMatch(stderr, /aviso: gerando sem/);
      assert.deepEqual(readdirSync(join(env.lockDir, "slots")), []);
      assert.equal(existsSync(join(env.lockDir, "gate.lock")), false);
    }
  });

  it("vaga que não vem (repetição solo em curso): gera assim mesmo, com aviso", async () => {
    const env = await fakeCodexEnv();
    mkdirSync(env.lockDir, { recursive: true });
    // Dono vivo (este processo) segurando o portão.
    writeFileSync(join(env.lockDir, "gate.lock"), JSON.stringify({ pid: process.pid, host: lockHostId(), ts: 0, token: "t" }));
    const { code, stderr } = await env.run("--lock-wait", "0.1");
    assert.equal(code, 0, stderr);
    assert.match(stderr, /gerando sem vaga do Codex/);
  });

  it("pasta de trava inacessível: gera; se falhar, a falha não autoriza a API", async () => {
    for (const fail of [false, true]) {
      for (const flags of [[], ["--solo"]]) {
        const env = await fakeCodexEnv({ fail });
        writeFileSync(join(env.dir, "home", ".cache"), "não é pasta");
        const { code, stderr } = await env.run(...flags);
        assert.equal(env.started(), true, stderr);
        assert.equal(code, !fail ? 0 : flags.length ? 75 : 1, stderr);
      }
    }
  });
});

describe("#17783: dono morto, repetição e ligações", () => {
  it("vaga e portão de dono morto contam como livres, sem espera", async () => {
    const dir = tmp();
    mkdirSync(join(dir, "slots"), { recursive: true });
    const dead = JSON.stringify({ pid: 2 ** 30, host: lockHostId(), ts: 0, token: "t" });
    writeFileSync(join(dir, "gate.lock"), dead);
    writeFileSync(join(dir, "slots", "morto.lock"), dead);
    assert.equal(await runCodexLocked("solo", 0, async () => "ok", { dir }), "ok");
  });

  it("retry-solo: falha rápida repete sozinha; falha demorada sobe sem repetir", async () => {
    let calls = 0;
    const dir = tmp();
    const ok = await withCodexSoloRetry(async () => {
      if (++calls === 1) throw new Error("429");
      return "ok";
    }, { dir }, { maxFailureMs: 1000 });
    assert.deepEqual([ok, calls], ["ok", 2]);

    let clock = 0;
    let slow = 0;
    await assert.rejects(withCodexSoloRetry(async () => {
      slow++;
      clock += 5000;
      throw new Error("CODEX_TIMEOUT");
    }, { dir }, { maxFailureMs: 1000, now: () => clock }), /CODEX_TIMEOUT/);
    assert.equal(slow, 1);
  });

  it("image-generate: exit 75 do filho bloqueia a API paga", async () => {
    const script = join(tmp(), "falha.cjs");
    writeFileSync(script, "process.exit(75)");
    let paid = 0;
    await assert.rejects(runWithImageFallback({
      generator: "codex",
      fallback: undefined,
      runPrimary: () => runImageScript(script, [], ROOT),
      lastResort: "gemini",
      runLastResort: () => { paid++; },
    }), /exit 75/);
    assert.equal(paid, 0);
  });

  it("flags de trava só vão para o codex-image.js, e o CLI as separa", () => {
    assert.deepEqual(codexLockArgs("antigravity-image.js", "solo"), []);
    assert.deepEqual(codexLockArgs("codex-image.js", undefined), []);
    assert.deepEqual(codexLockArgs("scripts/codex-image.js", "retry-solo", 40), ["--retry-solo", "--lock-wait", "40"]);
    assert.deepEqual(parseCodexLockArgs(["a", "b", "--solo", "--ref", "r", "--lock-wait", "3"]), {
      rest: ["a", "b", "--ref", "r"], mode: "solo", waitS: 3,
    });
    assert.throws(() => parseCodexLockArgs(["--lock-wait"]), /--lock-wait/);
  });

  it("É IA?: a espera solo encolhe com o tempo já gasto da janela de 10 min", () => {
    assert.equal(eiaSoloWaitS(10, 300), 180);
    assert.equal(eiaSoloWaitS(200, 300), 70);
    assert.equal(eiaSoloWaitS(400, 300), 15);
  });
});

describe("#17783: quem chama o Codex pede a trava", () => {
  it("carrossel sem último recurso pega vaga: espera a repetição solo de outro", async () => {
    const dir = tmp();
    const solo = await hold((fn) => withCodexSolo(fn, { dir }));
    const ed = join(tmp(), "261230", "_internal", "carrossel", "d1-desenho");
    mkdirSync(ed, { recursive: true });
    let calls = 0;
    const carousel = generateCarouselImage("p", join(ed, "a.jpg"), [], [1728, 2160], ed, {
      config: { image_generator: "codex" },
      lock: { dir, pollMs: 5, waitMs: 20_000 },
      codex: async () => { calls++; },
    });
    await sleep(60);
    assert.equal(calls, 0);
    await solo.release();
    await carousel;
    assert.equal(calls, 1);
  });

  // Rodar esses dois de ponta a ponta chamaria o gerador principal de verdade.
  it("image-generate e eia-compose passam as flags de trava ao gerador", () => {
    const source = (f: string) => readFileSync(join(ROOT, "scripts", f), "utf8");
    assert.match(source("image-generate.ts"), /codexLockArgs\(script, lastResort \? "solo" : undefined\)[\s\S]*\.\.\.lockArgs/);
    const eia = source("eia-compose.ts");
    assert.match(eia, /codexLockArgs\(script, lastResort \? "retry-solo" : undefined/);
    assert.equal(eia.match(/\.\.\.lockArgs\(/g)?.length, 2);
  });
});
