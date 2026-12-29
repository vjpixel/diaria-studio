/**
 * test/image-last-resort-17649.test.ts (#17649)
 *
 * API do Google como último recurso: só depois da falha real dos geradores por
 * assinatura. Tudo com executores e `fetch` falsos: nenhuma imagem é gerada.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { lockHostId } from "../scripts/lib/file-lock.ts";
import {
  imageGeneratorConfigErrors,
  resolveImageFallbackForUse,
  resolveImageGenerator,
  resolveImageLastResort,
  retryOnce,
  runWithImageFallback,
  signalFromExit,
  type ImageGeneratorConfig,
  type ImageUse,
} from "../scripts/lib/image-backends.ts";
// @ts-expect-error — módulo JS sem tipos
import { generateWithGemini } from "../scripts/gemini-image.js";
// @ts-expect-error — módulo JS sem tipos
import { ALLOW_PAID_FLAG, PIPELINE_LAST_RESORT_FLAG, requirePaidImageOptIn } from "../scripts/lib/paid-image-flag.js";
import { EIA_RETRY_MAX_FAILURE_MS, eiaImageSteps } from "../scripts/eia-compose.ts";
import { withCodexSlot, withCodexSolo } from "../scripts/lib/codex-solo-lock.ts";
import { runImageScript } from "../scripts/lib/run-image-script.ts";
// @ts-expect-error — módulo JS sem tipos
import { generateWithCodex } from "../scripts/codex-image.js";
// @ts-expect-error — módulo JS sem tipos
import { generateWithAntigravity } from "../scripts/antigravity-image.js";
// @ts-expect-error — módulo JS sem tipos
import { exitCodeFor } from "../scripts/lib/exit-code.js";
import { carouselEditionContext, generateCarouselImage } from "../scripts/carrossel-narrativo.ts";
import { formatPaidImageNotice, readPaidImageUsage } from "../scripts/lib/paid-image-usage.ts";
import { checkGatePresentation, readGateBlocks } from "../scripts/lib/stage4-newsletter-blocks.ts";
import { checkApiKeyLocks, isBlockingLock } from "../scripts/lib/preflight-external-locks.ts";
import { checkImageGenerators, formatImageGeneratorNotice } from "../scripts/lib/image-generator-availability.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// #17783: o carrossel com a API registra o uso no run-log do cwd: desviado para o tmp.
const RUN_LOG = join(mkdtempSync(join(tmpdir(), "last-resort-log-")), "run-log.jsonl");
process.env.DIARIA_RUN_LOG_PATH = RUN_LOG;
const REAL = JSON.parse(readFileSync(join(ROOT, "platform.config.json"), "utf8")) as ImageGeneratorConfig;
const ON: ImageGeneratorConfig = { ...REAL, image_generator_last_resort: "gemini", image_generator_last_resort_from: undefined };

/** Carrossel com o Codex de principal: aqui se testa só o degrau do Codex para a API (o agy está em carousel-generator-17645). */
const CAROUSEL_CODEX: ImageGeneratorConfig = { ...ON, image_generator_by_use: { carrossel: "codex" } };
const tmp = () => mkdtempSync(join(tmpdir(), "last-resort-"));
const LOCKS = tmp();
const platform = JSON.parse(readFileSync(join(ROOT, "platform.config.json"), "utf8")) as { antigravity: { timeout_seconds: number }; codex: { timeout_seconds?: number } };
const REAL_TIMEOUTS = { antigravity: platform.antigravity.timeout_seconds, codex: platform.codex.timeout_seconds ?? 300 };

/** Roda a cadeia real de um uso com executores falsos; devolve a ordem das chamadas. */
async function chain(use: ImageUse, failing: string[], cfg = ON) {
  const calls: string[] = [];
  const run = (name: string) => () => {
    calls.push(name);
    if (failing.includes(name)) throw new Error(`${name} caiu`);
  };
  const generator = resolveImageGenerator(cfg, use);
  const fallback = resolveImageFallbackForUse(cfg, use);
  const lastResort = resolveImageLastResort(cfg, "261230");
  const result = await runWithImageFallback({
    generator,
    fallback,
    runPrimary: run(generator),
    runFallback: (fb) => run(fb)(),
    lastResort,
    runLastResort: run("gemini"),
  }).then((r) => r.backend, (e: Error) => e);
  return { calls, result };
}

describe("#17649: ordem da cadeia por uso", () => {
  const orders: Array<[ImageUse, string[]]> = [
    ["eia", ["antigravity", "codex", "gemini"]],
    ["2x1", ["antigravity", "codex", "gemini"]],
    ["4x5", ["antigravity", "codex", "gemini"]],
  ];
  for (const [use, order] of orders) {
    it(`${use}: a API só depois que ${order.slice(0, -1).join(" e ")} falham`, async () => {
      const all = await chain(use, order.slice(0, -1));
      assert.deepEqual(all.calls, order);
      assert.equal(all.result, "gemini");
      // Qualquer assinatura que funcione encerra a cadeia antes da API.
      for (let ok = 0; ok < order.length - 1; ok++) {
        const r = await chain(use, order.slice(0, ok));
        assert.deepEqual(r.calls, order.slice(0, ok + 1));
        assert.equal(r.result, order[ok]);
      }
    });

    it(`${use}: toda a cadeia falhando diz a causa de cada gerador`, async () => {
      const { result } = await chain(use, order);
      assert.ok(result instanceof Error);
      for (const g of order) assert.match(result.message, new RegExp(`${g}: ${g} caiu`));
    });
  }

  it("filho morto por sinal não sobe para a API", async () => {
    let paid = 0;
    await assert.rejects(runWithImageFallback({
      generator: "codex",
      fallback: undefined,
      runPrimary: () => { throw Object.assign(new Error("interrompido"), { signal: "SIGINT" }); },
      lastResort: "gemini",
      runLastResort: () => { paid++; },
    }), /interrompido/);
    assert.equal(paid, 0);
  });

  it("desligado ou antes de image_generator_last_resort_from: sem API", () => {
    assert.equal(resolveImageLastResort({ ...ON, image_generator_last_resort: undefined }, "261230"), undefined);
    const from = { ...ON, image_generator_last_resort_from: "261230" };
    assert.equal(resolveImageLastResort(from, "261229"), undefined);
    assert.equal(resolveImageLastResort(from, "261230"), "gemini");
    assert.equal(resolveImageLastResort(from, null), "gemini");
    assert.equal(resolveImageLastResort(REAL, "261229"), undefined, "a edição em curso não muda");
    assert.equal(resolveImageLastResort(REAL, "261230"), "gemini");
  });

  it("gemini antes de um gerador por assinatura é recusado; openai e cloudflare sempre", () => {
    const positions = (g: string): ImageGeneratorConfig[] => [
      { image_generator: g },
      { image_generator_by_use: { "4x5": g } },
      { codex: { fallback: g } },
      { antigravity: { fallback: g } },
    ];
    for (const cfg of [...positions("gemini"), ...positions("openai"), ...positions("cloudflare")]) {
      assert.equal(imageGeneratorConfigErrors(cfg).length, 1, JSON.stringify(cfg));
      assert.throws(() => resolveImageLastResort(cfg), /API paga/);
    }
    for (const g of ["openai", "cloudflare", "codex"]) {
      assert.match(imageGeneratorConfigErrors({ image_generator_last_resort: g })[0], /só aceita "gemini"/);
    }
    assert.deepEqual(imageGeneratorConfigErrors(ON), []);
  });
});

describe("#17649: autorização de gasto", () => {
  it("a flag da pipeline vale só onde é aceita; openai e cloudflare seguem só com a manual", () => {
    let exits = 0;
    const exit = () => { exits++; };
    requirePaidImageOptIn(["a", PIPELINE_LAST_RESORT_FLAG], "x", exit, () => {});
    assert.equal(exits, 1);
    requirePaidImageOptIn(["a", PIPELINE_LAST_RESORT_FLAG], "g", exit, () => {}, [PIPELINE_LAST_RESORT_FLAG]);
    requirePaidImageOptIn(["a", ALLOW_PAID_FLAG], "g", exit, () => {}, [PIPELINE_LAST_RESORT_FLAG]);
    assert.equal(exits, 1);
  });

  it("generateWithGemini sem paidAuthorized não faz pedido nenhum", async () => {
    let fetched = 0;
    await assert.rejects(
      generateWithGemini({ positive: "x" }, join(tmp(), "a.jpg"), { apiKey: "k", fetchImpl: () => { fetched++; } }),
      /PAID_NOT_AUTHORIZED/,
    );
    assert.equal(fetched, 0);
  });
});

async function fakeApi(width: number, height: number, bodies: unknown[] = []) {
  const data = (await sharp({ create: { width, height, channels: 3, background: "#123456" } }).png().toBuffer()).toString("base64");
  return async (_url: string, init: { body: string }) => {
    bodies.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data } }] } }] }));
  };
}

describe("#17649: carrossel e registro de uso", () => {
  const setup = () => {
    const ed = join(tmp(), "261230");
    const dir = join(ed, "_internal", "carrossel", "d1-desenho");
    mkdirSync(dir, { recursive: true });
    const ref = join(dir, "personagens.jpg");
    writeFileSync(ref, "referencia");
    return { ed, dir, ref, out: join(dir, "roteiro-1.jpg") };
  };

  it("contexto da edição sai da pasta do item", () => {
    const { ed, dir } = setup();
    assert.deepEqual(carouselEditionContext(dir), { editionDir: ed, edition: "261230" });
  });

  it("Codex ok: a API não é chamada", async () => {
    const { ed, dir, ref, out } = setup();
    let paid = 0;
    await generateCarouselImage("p", out, [ref], [1728, 2160], dir, { config: CAROUSEL_CODEX, lock: { dir: LOCKS, pollMs: 2 }, codex: async () => {}, gemini: async () => { paid++; } });
    assert.equal(paid, 0);
    assert.equal(formatPaidImageNotice(ed), "");
  });

  it("Codex falhando 2 vezes: API com a mesma referência, sidecar, ledger e aviso no gate", async () => {
    const { ed, dir, ref, out } = setup();
    let codex = 0;
    const bodies: unknown[] = [];
    const fetchImpl = await fakeApi(800, 1000, bodies);
    await generateCarouselImage("Use the built-in image generation tool exactly once. Produce X", out, [ref], [1728, 2160], dir, {
      config: CAROUSEL_CODEX, lock: { dir: LOCKS, pollMs: 2 },
      codex: async () => { codex++; assert.equal(bodies.length, 0); throw new Error("CODEX_FAILED exit=1"); },
      gemini: (sd, o, opts) => generateWithGemini(sd, o, { ...opts, apiKey: "k", fetchImpl }),
    });
    assert.equal(codex, 2, "a repetição do Codex vem antes da API");
    const body = bodies[0] as { contents: Array<{ parts: Array<{ text?: string; inline_data?: { mime_type: string; data: string } }> }>; generationConfig: { imageConfig: unknown } };
    assert.equal(body.contents[0].parts[0].text, "Produce X");
    assert.deepEqual(body.contents[0].parts[1].inline_data, { mime_type: "image/jpeg", data: Buffer.from("referencia").toString("base64") });
    assert.deepEqual(body.generationConfig.imageConfig, { aspectRatio: "4:5", imageSize: "2K" });
    assert.equal((await sharp(out).metadata()).width, 1728);
    assert.match(readFileSync(`${out}.generator.json`, "utf8"), /"gemini"/);
    assert.deepEqual(readPaidImageUsage(ed).map((e) => [e.target, e.cost_usd, e.ok]), [["roteiro-1.jpg", 0.0504, true]]);
    assert.match(readFileSync(RUN_LOG, "utf8"), /API paga do Google/);

    const notice = formatPaidImageNotice(ed);
    assert.match(notice, /1 imagem\(ns\), custo estimado US\$ 0\.0504/);
    assert.ok(readGateBlocks(ed).some((b) => b.placeholder === "paid_image_block" && b.text === notice));
    const log = () => {};
    const paidBlock = (text: string) => checkGatePresentation(ed, text, { log }).blocks.find((b) => b.placeholder === "paid_image_block");
    assert.equal(paidBlock("resumo sem o aviso")?.present, false);
    assert.equal(paidBlock(notice)?.present, true);
  });

  it("em paralelo, as repetições do Codex antes da API rodam uma por vez", async () => {
    const attempts = new Map<string, number>();
    let retrying = 0;
    let peak = 0;
    let paid = 0;
    const codex = async (_sd: object, out: string) => {
      const n = (attempts.get(out) ?? 0) + 1;
      attempts.set(out, n);
      if (n === 1) throw new Error("429 too many requests");
      peak = Math.max(peak, ++retrying);
      await new Promise((r) => setTimeout(r, 5));
      retrying--;
    };
    await Promise.all([1, 2, 3].map(() => {
      const { dir, ref, out } = setup();
      return generateCarouselImage("p", out, [ref], [1728, 2160], dir, { config: CAROUSEL_CODEX, lock: { dir: LOCKS, pollMs: 2 }, codex, gemini: async () => { paid++; } });
    }));
    assert.equal(peak, 1);
    assert.equal(paid, 0);
  });

  it("toda a cadeia falhando: erro com as duas causas e chamada sem imagem registrada", async () => {
    const { ed, dir, ref, out } = setup();
    await assert.rejects(
      generateCarouselImage("p", out, [ref], [1728, 2160], dir, {
        config: CAROUSEL_CODEX, lock: { dir: LOCKS, pollMs: 2 },
        codex: async () => { throw new Error("CODEX_FAILED exit=1"); },
        gemini: (sd, o, opts) => generateWithGemini(sd, o, { ...opts, apiKey: "k", fetchImpl: async () => new Response(JSON.stringify({ candidates: [] })) }),
      }),
      /codex: CODEX_FAILED.*gemini: NO_IMAGE_IN_RESPONSE/s,
    );
    assert.equal(existsSync(out), false);
    assert.match(formatPaidImageNotice(ed), /0 imagem\(ns\) e 1 chamada\(s\) sem imagem/);
  });
});

describe("#17649: preflight avisa quando só resta a API, sem bloquear", () => {
  const locks = (env: NodeJS.ProcessEnv) => {
    const configPath = join(tmp(), "platform.config.json");
    writeFileSync(configPath, JSON.stringify(ON));
    return {
      configPath,
      env,
      runCodexStatus: () => ({ status: 1, stdout: "Not logged in" }),
      runAgyUsage: () => ({ status: 1, stdout: "" }),
    };
  };

  it("com GEMINI_API_KEY: nada bloqueia e o aviso aparece", () => {
    const results = checkApiKeyLocks(locks({ GEMINI_API_KEY: "k" }));
    assert.equal(results.some(isBlockingLock), false);
    assert.match(results.find((r) => r.paid_only)?.detail ?? "", /só resta a API paga/);
    const check = checkImageGenerators(locks({ GEMINI_API_KEY: "k" }));
    assert.equal(check.status, "paid_only");
    assert.match(formatImageGeneratorNotice(check, "261230") ?? "", /^AVISO \(#17649\)/);
  });

  it("edição anterior a image_generator_last_resort_from: segue bloqueando", () => {
    const opts = locks({ GEMINI_API_KEY: "k" });
    writeFileSync(opts.configPath, JSON.stringify({ ...ON, image_generator_last_resort_from: "261230" }));
    assert.equal(checkApiKeyLocks({ ...opts, edition: "261229" }).some(isBlockingLock), true);
    assert.equal(checkApiKeyLocks({ ...opts, edition: "261230" }).some(isBlockingLock), false);
  });

  it("sem GEMINI_API_KEY: segue bloqueando", () => {
    assert.equal(checkApiKeyLocks(locks({})).some(isBlockingLock), true);
  });

});

describe("#17649: casos que não autorizam a API", () => {
  const paidAfter = async (steps: { runPrimary: () => void | Promise<void>; runFallback?: (fb: "codex" | "antigravity" | "comfyui") => void | Promise<void> }) => {
    let paid = 0;
    const result = await runWithImageFallback({
      generator: "antigravity",
      fallback: steps.runFallback ? "codex" : undefined,
      ...steps,
      lastResort: "gemini",
      runLastResort: () => { paid++; },
    }).then((r) => r.backend, (e: Error) => e);
    return { paid, result };
  };

  const carousel = async (lock: object, codex: () => Promise<void>) => {
    const ed = join(tmp(), "261230");
    const dir = join(ed, "_internal", "carrossel", "d1-desenho");
    mkdirSync(dir, { recursive: true });
    let paid = 0;
    const result = await generateCarouselImage("p", join(dir, "a.jpg"), [], [1728, 2160], dir, {
      config: CAROUSEL_CODEX, lock, codex, gemini: async () => { paid++; },
    }).then(() => "ok", (e: Error) => e);
    return { paid: () => paid, result };
  };

  it("carrossel: a repetição espera a geração de OUTRO processo terminar", async () => {
    const dir = tmp();
    let release!: () => void;
    let otherDone = false;
    const other = withCodexSlot(() => new Promise<void>((r) => { release = () => { otherDone = true; r(); }; }), { dir, pollMs: 2 });
    await new Promise((r) => setTimeout(r, 10));
    let calls = 0;
    const run = carousel({ dir, pollMs: 2 }, async () => {
      if (++calls === 1) throw new Error("429");
      assert.equal(otherDone, true, "repetição rodou com outra geração em voo");
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(calls, 1);
    release();
    await other;
    const { paid, result } = await run;
    assert.equal(result, "ok");
    assert.equal(paid(), 0);
  });

  it("carrossel: sem a trava no prazo, erro claro e nenhuma API", async () => {
    const dir = tmp();
    let release!: () => void;
    const holder = withCodexSolo(() => new Promise<void>((r) => { release = r; }), { dir, pollMs: 2 });
    await new Promise((r) => setTimeout(r, 10));
    let calls = 0;
    const { paid, result } = await carousel({ dir, pollMs: 2, waitMs: 20 }, async () => { calls++; });
    release();
    await holder;
    assert.match((result as Error).message, /trava do Codex não veio no prazo/);
    assert.equal(calls, 0);
    assert.equal(paid(), 0);
  });

  it("trava de dono morto conta como livre", async () => {
    const dir = tmp();
    mkdirSync(join(dir, "slots"), { recursive: true });
    const dead = JSON.stringify({ pid: 2 ** 30, host: lockHostId(), ts: 0, token: "t" });
    writeFileSync(join(dir, "gate.lock"), dead);
    writeFileSync(join(dir, "slots", "morto.lock"), dead);
    assert.equal(await withCodexSolo(async () => "ok", { dir, pollMs: 2, waitMs: 500 }), "ok");
  });

  it("É IA?: o principal é repetido uma vez antes de qualquer outro degrau", async () => {
    let primary = 0;
    const r = await paidAfter(eiaImageSteps("gemini", "antigravity", {
      primary: () => { if (++primary === 1) throw new Error("instável"); },
      preparePrompt: async () => {},
      fallback: () => assert.fail("reserva não devia rodar"),
    }));
    assert.deepEqual([primary, r.paid, r.result], [2, 0, "antigravity"]);
  });

  it("É IA?: agy 429 e Codex ok não chama a API; só a falha dos dois chama", async () => {
    for (const codexFails of [false, true]) {
      const r = await paidAfter(eiaImageSteps("gemini", "antigravity", {
        primary: () => { throw new Error("429 quota"); },
        preparePrompt: async () => {},
        fallback: () => { if (codexFails) throw new Error("codex caiu"); },
      }));
      assert.deepEqual([r.paid, r.result], codexFails ? [1, "gemini"] : [0, "codex"]);
    }
  });

  it("É IA?: falha demorada do principal não é repetida (prazo de 10 min da etapa)", async () => {
    let clock = 0;
    let primary = 0;
    await paidAfter(eiaImageSteps("gemini", "antigravity", {
      primary: () => { primary++; clock += 240_000; throw new Error("ANTIGRAVITY_TIMEOUT"); },
      preparePrompt: async () => {},
      fallback: () => {},
    }, () => clock));
    assert.equal(primary, 1);
    const worst = EIA_RETRY_MAX_FAILURE_MS / 1000 + REAL_TIMEOUTS.antigravity + REAL_TIMEOUTS.codex;
    assert.ok(worst < 600, `pior caso por assinatura: ${worst} s`);
  });

  it("É IA?: falha ao remontar o prompt é erro próprio, sem API", async () => {
    const r = await paidAfter(eiaImageSteps("gemini", "antigravity", {
      primary: () => { throw new Error("agy caiu"); },
      preparePrompt: async () => { throw new Error("tradução do prompt falhou"); },
      fallback: () => assert.fail("reserva não devia rodar"),
    }));
    assert.equal(r.paid, 0);
    assert.match((r.result as Error).message, /tradução do prompt falhou/);
  });

  it("neto morto por sinal: o gerador repassa o sinal e a API não roda", async () => {
    const killed = async () => ({ status: null, signal: "SIGKILL", stdout: "", stderr: "" });
    const sd = { positive: "x" };
    for (const gen of [
      () => generateWithCodex(sd, join(tmp(), "a.jpg"), {}, killed),
      () => generateWithAntigravity(sd, join(tmp(), "a.jpg"), { model: "m", timeout_seconds: 5 }, killed),
    ]) {
      await assert.rejects(gen, (e: { signal?: string }) => e.signal === "SIGKILL" && exitCodeFor(e) === 137);
      assert.equal((await paidAfter({ runPrimary: gen })).paid, 0);
    }
    assert.equal(signalFromExit(137), "SIGKILL");
    assert.equal(signalFromExit(1), undefined);

    const script = join(tmp(), "gerador.mjs");
    writeFileSync(script, "process.exit(130);\n");
    const viaProcess = await paidAfter({ runPrimary: () => runImageScript(script, [], ROOT) });
    assert.equal(viaProcess.paid, 0);
    assert.equal((viaProcess.result as { signal?: string }).signal, "SIGINT");

    let runs = 0;
    await assert.rejects(retryOnce(() => { runs++; throw Object.assign(new Error("morto"), { signal: "SIGTERM" }); }));
    assert.equal(runs, 1, "morto por sinal não é repetido");
  });
});
