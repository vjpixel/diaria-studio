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
import {
  imageGeneratorConfigErrors,
  resolveImageFallbackForUse,
  resolveImageGenerator,
  resolveImageLastResort,
  runWithImageFallback,
  type ImageGeneratorConfig,
  type ImageUse,
} from "../scripts/lib/image-backends.ts";
// @ts-expect-error — módulo JS sem tipos
import { generateWithGemini } from "../scripts/gemini-image.js";
// @ts-expect-error — módulo JS sem tipos
import { ALLOW_PAID_FLAG, PIPELINE_LAST_RESORT_FLAG, requirePaidImageOptIn } from "../scripts/lib/paid-image-flag.js";
import { carouselEditionContext, generateCarouselImage } from "../scripts/carrossel-narrativo.ts";
import { formatPaidImageNotice, readPaidImageUsage } from "../scripts/lib/paid-image-usage.ts";
import { checkGatePresentation, readGateBlocks } from "../scripts/lib/stage4-newsletter-blocks.ts";
import { checkApiKeyLocks, isBlockingLock } from "../scripts/lib/preflight-external-locks.ts";
import { checkImageGenerators, formatImageGeneratorNotice } from "../scripts/lib/image-generator-availability.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REAL = JSON.parse(readFileSync(join(ROOT, "platform.config.json"), "utf8")) as ImageGeneratorConfig;
const ON: ImageGeneratorConfig = { ...REAL, image_generator_last_resort: "gemini", image_generator_last_resort_from: undefined };

const tmp = () => mkdtempSync(join(tmpdir(), "last-resort-"));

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
    ["2x1", ["codex", "antigravity", "gemini"]],
    ["4x5", ["codex", "gemini"]],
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
    await generateCarouselImage("p", out, [ref], [1728, 2160], dir, { config: ON, codex: async () => {}, gemini: async () => { paid++; } });
    assert.equal(paid, 0);
    assert.equal(formatPaidImageNotice(ed), "");
  });

  it("Codex falhando 2 vezes: API com a mesma referência, sidecar, ledger e aviso no gate", async () => {
    const { ed, dir, ref, out } = setup();
    let codex = 0;
    const bodies: unknown[] = [];
    const fetchImpl = await fakeApi(800, 1000, bodies);
    await generateCarouselImage("Use the built-in image generation tool exactly once. Produce X", out, [ref], [1728, 2160], dir, {
      config: ON,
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
      return generateCarouselImage("p", out, [ref], [1728, 2160], dir, { config: ON, codex, gemini: async () => { paid++; } });
    }));
    assert.equal(peak, 1);
    assert.equal(paid, 0);
  });

  it("toda a cadeia falhando: erro com as duas causas e chamada sem imagem registrada", async () => {
    const { ed, dir, ref, out } = setup();
    await assert.rejects(
      generateCarouselImage("p", out, [ref], [1728, 2160], dir, {
        config: ON,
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
