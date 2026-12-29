/**
 * #17645 — o carrossel e o vídeo passam pelo gerador do uso, com o Codex de
 * reserva do agy. Todos os geradores são falsos: nada é gerado nem cobrado.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateCarouselImage, type CarouselImageDeps } from "../scripts/carrossel-narrativo.ts";
import { resolveImageFallbackForUse, resolveImageGenerator } from "../scripts/lib/image-backends.ts";

// Respostas reais do agy 1.6.4 no Zen em 29/12/2026 (cota: smoke da #17651; 503: teste da #17645).
const QUOTA = 'Could not generate the image: `generate_image` returned a quota/capacity error (`RESOURCE_EXHAUSTED`, HTTP 429): "You have exhausted your capacity on this model. Your quota will reset after 2h54m0s." No image file was created.';
const QUOTA_RESETS = "Unable to generate the image because the image generation quota is exhausted (`RESOURCE_EXHAUSTED`, HTTP 429; quota resets in ~2h54m). No image file was created.";
const CAPACITY = "I have delegated the image generation request to the image-generator subagent. Waiting for it to finish.\nThe image generation failed because the image generation service returned a capacity error (HTTP 503):\n\n`image failed to generate: transport error (Unavailable, HTTP 503): No capacity available for model gemini-nano-banana-3 on the server`\n\nNo image was created.\n";
// @ts-expect-error — módulo JS sem tipos
const { classifyAgyFailure, generateWithAntigravity } = await import("../scripts/antigravity-image.js");
const AGY = { image_generator: "antigravity" };
const LOCKS = mkdtempSync(join(tmpdir(), "carrossel-lock-"));

function setup(config: CarouselImageDeps["config"], agyError?: string, codexError?: string) {
  const dir = join(mkdtempSync(join(tmpdir(), "carrossel-17645-")), "261230", "_internal", "carrossel", "d1");
  mkdirSync(dir, { recursive: true });
  const ref = join(dir, "personagens.jpg");
  writeFileSync(ref, "referencia");
  const calls: Array<{ who: string; sd: { reference_images: string[]; max_aspect_mismatch?: number; crop_position?: string } }> = [];
  const fake = (who: string, error?: string) => async (sd: object) => {
    calls.push({ who, sd: sd as never });
    if (error) throw new Error(error);
  };
  const deps: CarouselImageDeps = {
    config,
    agyState: { exhausted: false },
    lock: { dir: LOCKS, pollMs: 2 },
    agy: fake("agy", agyError),
    codex: fake("codex", codexError),
    gemini: fake("gemini"),
  };
  const run = (n: number, extra: Partial<CarouselImageDeps> = {}) =>
    generateCarouselImage("p", join(dir, `roteiro-${n}.jpg`), [ref], [1728, 2160], dir, { ...deps, ...extra });
  const madeBy = (n: number) => JSON.parse(readFileSync(join(dir, `roteiro-${n}.jpg.generator.json`), "utf8")).generator as string;
  return { calls, run, madeBy, who: () => calls.map((c) => c.who) };
}

describe("#17645 gerador do carrossel por uso", () => {
  it("agy de principal gera com a referência, e o registro diz quem gerou", async () => {
    const t = setup(AGY);
    await t.run(1);
    assert.deepEqual(t.who(), ["agy"]);
    assert.equal(t.calls[0].sd.reference_images.length, 1);
    assert.equal(t.madeBy(1), "antigravity");
  });

  it("cota esgotada: a imagem vai ao Codex e as seguintes nem tentam o agy", async () => {
    const t = setup(AGY, QUOTA);
    await t.run(1);
    await t.run(2);
    assert.deepEqual(t.who(), ["agy", "codex", "codex"]);
    assert.equal(t.madeBy(1), "codex");
    assert.equal(t.madeBy(2), "codex");
  });

  it("falha que não é cota: a próxima imagem volta a tentar o agy", async () => {
    const t = setup(AGY, "ANTIGRAVITY_TIMEOUT após 240s");
    await t.run(1);
    await t.run(2);
    assert.deepEqual(t.who(), ["agy", "codex", "agy", "codex"]);
  });

  it("servidor sem capacidade (503): repete o agy uma vez antes do Codex", async () => {
    const t = setup(AGY, CAPACITY);
    await t.run(1);
    assert.deepEqual(t.who(), ["agy", "agy", "codex"]);
  });

  it("503 que passa na repetição: não vai ao Codex", async () => {
    const t = setup(AGY);
    let n = 0;
    await t.run(1, { agy: async () => { if (++n === 1) throw new Error(CAPACITY); } });
    assert.equal(n, 2);
    assert.deepEqual(t.who(), []);
    assert.equal(t.madeBy(1), "antigravity");
  });

  it("em paralelo: cota esgotada por outra imagem cancela a repetição do 503", async () => {
    const t = setup(AGY);
    const state = { exhausted: false };
    let n = 0;
    await t.run(1, { agyState: state, agy: async () => { n++; state.exhausted = true; throw new Error(CAPACITY); } });
    assert.equal(n, 1);
    assert.deepEqual(t.who(), ["codex"]);
  });

  it("agy morto por sinal não chega à API paga", async () => {
    const t = setup({ ...AGY, image_generator_last_resort: "gemini" }, undefined, "CODEX_FAILED exit=1");
    await assert.rejects(t.run(1, { agy: async () => { throw Object.assign(new Error("ANTIGRAVITY_KILLED"), { signal: "SIGTERM" }); } }));
    assert.ok(!t.who().includes("gemini"));
  });

  it("a API paga só roda depois do agy e das 2 tentativas do Codex", async () => {
    const t = setup({ ...AGY, image_generator_last_resort: "gemini" }, QUOTA, "CODEX_FAILED exit=1");
    await t.run(1);
    assert.deepEqual(t.who(), ["agy", "codex", "codex", "gemini"]);
    assert.equal(t.madeBy(1), "gemini");
  });

  it("carrossel e vídeo trocam de gerador separadamente", async () => {
    const t = setup({ ...AGY, image_generator_by_use: { video: "codex" } });
    await t.run(1, { use: "carrossel" });
    await t.run(2, { use: "video" });
    assert.deepEqual(t.who(), ["agy", "codex"]);
  });

  it("a folha de quadros do vídeo mantém a tolerância de proporção no agy; a pintura única aceita 3:4", async () => {
    const t = setup(AGY);
    await t.run(1, { use: "video" });
    await t.run(2, { use: "carrossel" });
    assert.equal(t.calls[0].sd.max_aspect_mismatch, 1.04);
    assert.equal(t.calls[1].sd.max_aspect_mismatch, 1.08);
    assert.equal(t.calls[1].sd.crop_position, "top", "o topo é o espaço do texto");
  });

  it("gerador sem suporte no carrossel falha com mensagem clara", async () => {
    await assert.rejects(setup({ image_generator: "comfyui" }).run(1), /"comfyui" não produz o carrossel/);
  });

  it("Codex de principal não puxa o agy de reserva", () => {
    const cfg = { image_generator: "codex", codex: { fallback: "antigravity" } };
    for (const use of ["carrossel", "video"] as const) {
      assert.equal(resolveImageGenerator(cfg, use), "codex");
      assert.equal(resolveImageFallbackForUse(cfg, use), undefined);
    }
  });

  it("classifica as respostas reais do agy", () => {
    assert.equal(classifyAgyFailure(QUOTA), "QUOTA");
    assert.equal(classifyAgyFailure(QUOTA_RESETS), "QUOTA");
    assert.equal(classifyAgyFailure(CAPACITY), "CAPACITY");
    assert.equal(classifyAgyFailure("ANTIGRAVITY_TIMEOUT após 240s"), undefined);
  });

  it("a causa sobrevive ao corte da mensagem quando o código está no meio de uma resposta longa", async () => {
    const response = `${"x".repeat(200)} ${QUOTA} ${"y".repeat(200)}`;
    await assert.rejects(
      generateWithAntigravity({ positive: "p" }, join(LOCKS, "a.jpg"), {}, async () => ({ status: 0, stdout: JSON.stringify({ status: "SUCCESS", response }) })),
      (e: Error & { agyFailure?: string }) => !/HTTP 429/.test(e.message) && e.agyFailure === "QUOTA",
    );
  });

  it("3:4 passa e 1:1 é recusado na tolerância do ilustrado", async () => {
    const out = join(LOCKS, "b.jpg");
    const gen = (width: number, height: number) => generateWithAntigravity(
      { positive: "p", final_width: 400, final_height: 500, max_aspect_mismatch: 1.08, crop_position: "top" }, out, {},
      async (_a: string[], cwd: string) => {
        await sharp({ create: { width, height, channels: 3, background: "red" } }).png().toFile(join(cwd, "image.png"));
        return { status: 0, stdout: '{"status":"SUCCESS"}' };
      },
    );
    await gen(864, 1152);
    assert.ok(existsSync(out) && !existsSync(`${out}.parcial`));
    await assert.rejects(gen(1024, 1024), /proporção errada/);
  });
});
