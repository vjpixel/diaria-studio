/**
 * #17645 — o carrossel e o vídeo passam pelo gerador do uso, com o Codex de
 * reserva do agy. Todos os geradores são falsos: nada é gerado nem cobrado.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateCarouselImage, isAgyQuotaError, type CarouselImageDeps } from "../scripts/carrossel-narrativo.ts";
import { resolveImageFallbackForUse, resolveImageGenerator } from "../scripts/lib/image-backends.ts";

const QUOTA = "NO_IMAGE_FILE: HTTP 429 RESOURCE_EXHAUSTED: quota will reset after 2h54m";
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
    const t = setup(AGY, "NO_IMAGE_FILE: transport error (Unavailable, HTTP 503): No capacity available for model");
    await t.run(1);
    assert.deepEqual(t.who(), ["agy", "agy", "codex"]);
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
    assert.equal(t.calls[1].sd.max_aspect_mismatch, undefined);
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

  it("isAgyQuotaError só reconhece a cota", () => {
    assert.equal(isAgyQuotaError(new Error(QUOTA)), true);
    assert.equal(isAgyQuotaError(new Error("ANTIGRAVITY_TIMEOUT após 240s")), false);
  });
});
