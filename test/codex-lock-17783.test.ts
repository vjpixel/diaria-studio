/**
 * test/codex-lock-17783.test.ts (#17783)
 *
 * Toda geração pelo Codex pega vaga; a que antecede a API paga roda sozinha.
 * O Codex aqui é um executável falso no PATH (ou uma função): nada é gerado.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import {
  codexLockArgs,
  parseCodexLockArgs,
  runCodexLocked,
  GATE_MAX_AGE_MS,
  SLOT_MAX_AGE_MS,
  withCodexSlot,
  withCodexSolo,
  withCodexSoloRetry,
} from "../scripts/lib/codex-solo-lock.ts";
import { lockHostId } from "../scripts/lib/file-lock.ts";
import { runWithImageFallback } from "../scripts/lib/image-backends.ts";
import { eiaCodexLockArgs, eiaImageSteps, eiaSoloWaitS } from "../scripts/eia-compose.ts";
import { generateCarouselImage } from "../scripts/carrossel-narrativo.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// O `image-generate.ts` real grava o run-log a partir do seu ROOT: desviado para o tmp.
const RUN_LOG = join(mkdtempSync(join(tmpdir(), "codex-lock-log-")), "run-log.jsonl");
process.env.DIARIA_RUN_LOG_PATH = RUN_LOG;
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
fs.appendFileSync(path.join(dir, "started"), "1");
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
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout.on("data", (c) => (stdout += c));
    let stderr = "";
    child.stderr.on("data", (c) => (stderr += c));
    return new Promise<{ code: number | null; stdout: string; stderr: string }>((r) => child.on("close", (code) => r({ code, stdout, stderr })));
  };
  return {
    dir,
    lockDir,
    run,
    started: () => existsSync(join(dir, "started")),
    calls: () => (existsSync(join(dir, "started")) ? readFileSync(join(dir, "started"), "utf8").length : 0),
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

  it("prazo vencido: gera uma vez assim mesmo; se falhar, a falha autoriza a API (#17794)", async () => {
    for (const fail of [false, true]) {
      const env = await fakeCodexEnv({ fail });
      const carousel = await hold((fn) => withCodexSlot(fn, { dir: env.lockDir }));
      const { code, stderr } = await env.run("--solo", "--lock-wait", "0.1");
      await carousel.release();
      assert.match(stderr, /gerando sem trava solo/);
      assert.equal(env.calls(), 1);
      assert.equal(code, fail ? 1 : 0, stderr);
    }
  });

  it("stdout do CLI leva só o caminho, mesmo com aviso de trava", async () => {
    const env = await fakeCodexEnv();
    const solo = await hold((fn) => withCodexSolo(fn, { dir: env.lockDir }));
    const { code, stdout, stderr } = await env.run("--lock-wait", "0.1");
    await solo.release();
    assert.equal(code, 0, stderr);
    assert.match(stderr, /gerando sem passar pelo portão/);
    assert.equal(stdout, "out.jpg\n");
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
    assert.match(stderr, /gerando sem passar pelo portão/);
  });

  it("pasta de trava inacessível: gera; se falhar, a falha autoriza a API (#17794)", async () => {
    for (const fail of [false, true]) {
      for (const flags of [[], ["--solo"]]) {
        const env = await fakeCodexEnv({ fail });
        writeFileSync(join(env.dir, "home", ".cache"), "não é pasta");
        const { code, stderr } = await env.run(...flags);
        assert.equal(env.started(), true, stderr);
        assert.equal(code, fail ? 1 : 0, stderr);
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

  it("flags de trava só vão para o codex-image.js, e o CLI as separa", () => {
    assert.deepEqual(codexLockArgs("antigravity-image.js", "solo"), []);
    assert.deepEqual(codexLockArgs("codex-image.js", undefined), []);
    assert.deepEqual(codexLockArgs("scripts/codex-image.js", "retry-solo", 40), ["--retry-solo", "--lock-wait", "40"]);
    assert.deepEqual(parseCodexLockArgs(["a", "b", "--solo", "--ref", "r", "--lock-wait", "3"]), {
      rest: ["a", "b", "--ref", "r"], mode: "solo", waitS: 3,
    });
    assert.throws(() => parseCodexLockArgs(["--lock-wait"]), /--lock-wait/);
  });

  it("É IA?: a espera solo desconta vaga, 1ª tentativa e API; sem tempo, não repete", () => {
    assert.equal(eiaSoloWaitS(0, 100), 150);
    assert.equal(eiaSoloWaitS(10, 300), 125);
    assert.equal(eiaSoloWaitS(90, 300), 45);
    assert.equal(eiaSoloWaitS(135, 300), 0);
    assert.equal(eiaSoloWaitS(136, 300), undefined);
    assert.deepEqual(eiaCodexLockArgs("scripts/codex-image.js", "gemini", 10, 300), ["--retry-solo", "--lock-wait", "125"]);
    assert.deepEqual(eiaCodexLockArgs("scripts/codex-image.js", "gemini", 240, 300), ["--lock-wait", "15"]);
    assert.deepEqual(eiaCodexLockArgs("scripts/codex-image.js", undefined, 10, 300), ["--lock-wait", "15"]);
    assert.deepEqual(eiaCodexLockArgs("scripts/antigravity-image.js", "gemini", 10, 300), []);
  });

  it("É IA? com o Codex de principal: o degrau não repete por fora do CLI", async () => {
    let primary = 0;
    const steps = eiaImageSteps("gemini", "codex", {
      primary: () => { primary++; throw new Error("429"); },
      preparePrompt: async () => {},
      fallback: () => {},
    });
    await assert.rejects(async () => steps.runPrimary(), /429/);
    assert.equal(primary, 1);
  });

  it("trava com PID reaproveitado vence por idade no mesmo host", async () => {
    const dir = tmp();
    mkdirSync(join(dir, "slots"), { recursive: true });
    const alive = JSON.stringify({ pid: process.pid, host: lockHostId(), ts: 0, token: "t" });
    for (const [file, ageMs] of [[join(dir, "gate.lock"), GATE_MAX_AGE_MS], [join(dir, "slots", "velho.lock"), SLOT_MAX_AGE_MS]] as const) {
      writeFileSync(file, alive);
      const old = (Date.now() - ageMs - 60_000) / 1000;
      utimesSync(file, old, old);
    }
    assert.equal(await withCodexSolo(async () => "ok", { dir, pollMs: 2, waitMs: 500 }), "ok");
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
});

/**
 * `image-generate.ts` de ponta a ponta, com `agy` e `codex` falsos no PATH, HOME
 * temporário e sem chave da API: o `agy` falha e o Codex de reserva gera.
 */
async function imageGenerateEnv() {
  const dir = tmp();
  const bin = join(dir, "bin");
  const home = join(dir, "home");
  const edition = join(dir, "991231");
  for (const d of [bin, home, edition]) mkdirSync(d, { recursive: true });
  await sharp({ create: { width: 1600, height: 800, channels: 3, background: "#00a0a0" } }).png().toFile(join(dir, "wide.png"));
  await sharp({ create: { width: 864, height: 1080, channels: 3, background: "#00a0a0" } }).png().toFile(join(dir, "tall.png"));
  writeFileSync(join(bin, "agy"), "#!/usr/bin/env node\nprocess.exit(1);\n");
  writeFileSync(join(bin, "codex"), `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto");
const dir = ${JSON.stringify(dir)};
const prompt = fs.readFileSync(0, "utf8");
const src = path.join(dir, prompt.includes("Format: portrait 4:5") ? "tall.png" : "wide.png");
const id = crypto.randomUUID();
fs.appendFileSync(path.join(dir, "started"), "1");
const born = Date.now();
const timer = setInterval(() => {
  // Só termina quando as duas gerações estão em voo (ou desiste, sem deixar órfão).
  if (fs.readFileSync(path.join(dir, "started"), "utf8").length < 2) {
    if (Date.now() - born > 20000) process.exit(9);
    return;
  }
  clearInterval(timer);
  const out = path.join(dir, "home", ".codex", "generated_images", id);
  fs.mkdirSync(out, { recursive: true });
  fs.copyFileSync(src, path.join(out, "a.png"));
  fs.copyFileSync(src, "image.png");
  console.log(JSON.stringify({ type: "thread.started", thread_id: id }));
  console.log(JSON.stringify({ type: "turn.completed" }));
}, 10);
`);
  for (const f of ["agy", "codex"]) chmodSync(join(bin, f), 0o755);
  writeFileSync(join(dir, "02-d1-prompt.md"), "Uma cena de teste.");
  const run = (...flags: string[]) => {
    const child = spawn(process.execPath, [
      "--import", "tsx", join(ROOT, "scripts", "image-generate.ts"),
      "--editorial", join(dir, "02-d1-prompt.md"), "--out-dir", `${edition}/`, "--destaque", "d1", ...flags,
    ], {
      cwd: ROOT,
      env: { ...process.env, PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, CODEX_HOME: join(home, ".codex"), GEMINI_API_KEY: "" },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (c) => (stderr += c));
    return new Promise<{ code: number | null; stderr: string }>((r) => child.on("close", (code) => r({ code, stderr })));
  };
  return { dir, edition, run };
}

describe("#17783: gate 4 com o agy fora", posix, () => {
  it("2x1 e 4x5 do mesmo destaque, ao mesmo tempo, geram os dois pelo Codex", async () => {
    const env = await imageGenerateEnv();
    const results = await Promise.all([env.run("--keep-4x5-nativo"), env.run("--ratio", "4x5", "--force")]);
    for (const r of results) assert.equal(r.code, 0, r.stderr);
    assert.equal(readFileSync(join(env.dir, "started"), "utf8"), "11");
    assert.ok(existsSync(join(env.edition, "04-d1-2x1.jpg")));
    assert.doesNotMatch(results.map((r) => r.stderr).join(""), /trava solo|último recurso|log-event/);
    assert.match(readFileSync(RUN_LOG, "utf8"), /"edition":"991231"/);
  });
});

describe("#17783: geração sem o portão continua visível", () => {
  const liveOwner = () => JSON.stringify({ pid: process.pid, host: lockHostId(), ts: 0, token: "t" });
  const slots = (dir: string) => readdirSync(join(dir, "slots"));

  it("registra a vaga: a repetição solo seguinte espera por ela", async () => {
    const dir = tmp();
    writeFileSync(join(dir, "gate.lock"), liveOwner());
    const unlocked = await hold((fn) => runCodexLocked("slot", 0, fn, { dir }));
    assert.equal(slots(dir).length, 1);
    unlinkSync(join(dir, "gate.lock"));
    let soloRan = false;
    const solo = withCodexSolo(async () => { soloRan = true; }, { dir, pollMs: 2 });
    await sleep(40);
    assert.equal(soloRan, false);
    await unlocked.release();
    await solo;
    assert.equal(soloRan, true);
    assert.deepEqual(slots(dir), []);
  });

  it("solo que falha com vaga viva não autoriza a API; sozinho, autoriza", async () => {
    for (const intruder of [false, true]) {
      const dir = tmp();
      const error = await withCodexSolo(async () => {
        if (intruder) writeFileSync(join(dir, "slots", "outra.lock"), liveOwner());
        throw new Error("429");
      }, { dir }).then(() => undefined, (e: { noLastResort?: boolean }) => e);
      assert.equal(error?.noLastResort === true, intruder);
    }
  });
});

/**
 * #17794 (decisão do editor): na imagem da edição, depois da última tentativa a
 * API paga é liberada mesmo com outra geração em voo. No carrossel, não.
 */
describe("#17794: a edição tem prioridade sobre a trava", () => {
  /** Quantas vezes a API paga (falsa) roda depois que o gerador falha com `error`. */
  async function paidCalls(error: unknown): Promise<number> {
    let paid = 0;
    await runWithImageFallback({
      generator: "codex",
      fallback: undefined,
      runPrimary: () => { throw error; },
      lastResort: "gemini",
      runLastResort: () => { paid++; },
    }).catch(() => {});
    return paid;
  }
  const failureOf = (p: Promise<unknown>) => p.then(() => assert.fail("devia falhar"), (e: unknown) => e);

  it("caso 1: 1ª tentativa demorada falha com outra geração em voo e vai à API", async () => {
    const dir = tmp();
    const other = await hold((fn) => withCodexSlot(fn, { dir }));
    let clock = 0;
    let calls = 0;
    const error = await failureOf(withCodexSoloRetry(async () => {
      calls++;
      clock += 30_000;
      throw new Error("CODEX_TIMEOUT");
    }, { dir }, { maxFailureMs: 30_000, now: () => clock }));
    await other.release();
    assert.equal(calls, 1);
    assert.equal(await paidCalls(error), 1);
  });

  it("caso 2: É IA? sem tempo de repetir falha com outra geração em voo e sai sem exit de bloqueio", posix, async () => {
    const env = await fakeCodexEnv({ fail: true });
    const other = await hold((fn) => withCodexSlot(fn, { dir: env.lockDir }));
    const flags = eiaCodexLockArgs("codex-image.js", "gemini", 240, 300);
    assert.ok(!flags.includes("--retry-solo"), flags.join(" "));
    const { code, stderr } = await env.run(...flags);
    await other.release();
    assert.equal(env.calls(), 1);
    assert.equal(code, 1, stderr);
  });

  it("caso 3: 2x1 e 4x5 juntos; um repete e demora, o outro gera sem trava, os dois vão à API", async () => {
    const dir = tmp();
    let first = 0;
    let repeats = 0;
    let secondRepeatRunning = false;
    const job = () => {
      let attempt = 0;
      return failureOf(runCodexLocked("retry-solo", 0.05, async () => {
        if (++attempt === 1) {
          first++;
          await until(() => first === 2, "as duas primeiras em voo");
          throw new Error("429");
        }
        if (++repeats === 1) {
          // Segura o portão até a outra desistir de esperar e gerar sem trava.
          await until(() => secondRepeatRunning, "a outra repetição em voo");
        } else {
          secondRepeatRunning = true;
          await sleep(30);
        }
        throw new Error("429");
      }, { dir, pollMs: 5 }));
    };
    const errors = await Promise.all([job(), job()]);
    assert.equal(repeats, 2);
    for (const error of errors) assert.equal(await paidCalls(error), 1);
  });

  it("carrossel: sem a trava para a repetição solo, a API paga não roda", async () => {
    const dir = tmp();
    const other = await hold((fn) => withCodexSlot(fn, { dir }));
    const ed = join(tmp(), "261230", "_internal", "carrossel", "d1-desenho");
    mkdirSync(ed, { recursive: true });
    await assert.rejects(generateCarouselImage("p", join(ed, "a.jpg"), [], [1728, 2160], ed, {
      config: { image_generator: "codex", image_generator_last_resort: "gemini" },
      lock: { dir, pollMs: 5, waitMs: 50 },
      codex: async () => { throw new Error("429"); },
      gemini: async () => assert.fail("API paga não devia rodar"),
    }), /trava do Codex não veio no prazo/);
    await other.release();
  });
});
