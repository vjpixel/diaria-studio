/**
 * test/gemini-image-config-15089.test.ts (#15089)
 *
 * Dois defeitos do caminho Gemini (hoje o fallback do Codex, #9088):
 *   1. `scripts/gemini-image.js` mandava só `responseModalities: ['IMAGE']`,
 *      sem `imageConfig`: o modelo devolvia o quadrado padrão (~1K) e o sharp
 *      cortava 2:1 e 4:5 dele, com o 4:5 menor que o card 1080×1350.
 *   2. `platform.config.json > gemini.model` era `gemini-2.5-flash-image`,
 *      que o Google desliga em 15/03/2027; o fallback quebraria nessa data.
 *
 * Decisão do editor (08/12/2026): 2:1 → `21:9` + `1K` + cover-crop;
 * 4:5 → `4:5` + `2K`; modelo `gemini-nano-banana-2.1`. Sem chamada à API.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
// @ts-expect-error — módulo .js sem tipos (mesmo padrão de codex-image-9088.test.ts)
import { buildImageConfig, buildRequestBody, DEFAULT_GEMINI_IMAGE_MODEL, GEMINI_ASPECT_RATIOS } from "../scripts/gemini-image.js";
import { resolveRatio } from "../scripts/image-generate.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

describe("buildImageConfig (#15089)", () => {
  it("hero 2:1 (1600×800, dimensões reais do image-generate) pede 21:9 em 1K", () => {
    const { width, height } = resolveRatio("2x1", "d1");
    assert.deepEqual(buildImageConfig(width, height), { aspectRatio: "21:9", imageSize: "1K" });
  });

  it("card 4:5 (1080×1350, dimensões reais do image-generate) pede 4:5 nativo em 2K", () => {
    const { width, height } = resolveRatio("4x5", "d1");
    assert.deepEqual(buildImageConfig(width, height), { aspectRatio: "4:5", imageSize: "2K" });
  });

  it("EIA 800×450 pede 16:9 exato em 1K", () => {
    assert.deepEqual(buildImageConfig(800, 450), { aspectRatio: "16:9", imageSize: "1K" });
  });

  it("1:1 pede 1:1", () => {
    assert.deepEqual(buildImageConfig(1024, 1024), { aspectRatio: "1:1", imageSize: "1K" });
  });

  it("master 1600×1350 pede a proporção suportada mais próxima que é pelo menos tão larga (5:4)", () => {
    assert.deepEqual(buildImageConfig(1600, 1350), { aspectRatio: "5:4", imageSize: "1K" });
  });

  it("alvo mais largo que 21:9 cai no 21:9", () => {
    assert.deepEqual(buildImageConfig(3000, 1000), { aspectRatio: "21:9", imageSize: "1K" });
  });

  it("toda proporção devolvida está na lista aceita pela API", () => {
    for (const [w, h] of [[1600, 800], [1080, 1350], [800, 450], [1024, 1024], [1600, 1350], [500, 1000]]) {
      const cfg = buildImageConfig(w, h);
      assert.ok(cfg && GEMINI_ASPECT_RATIOS.includes(cfg.aspectRatio), `${w}x${h} → ${cfg?.aspectRatio}`);
    }
  });

  it("sem dimensões finais devolve null (pedido legado, sem imageConfig)", () => {
    assert.equal(buildImageConfig(null, null), null);
    assert.equal(buildImageConfig(undefined, 800), null);
  });
});

describe("buildRequestBody (#15089)", () => {
  it("o pedido leva imageConfig dentro de generationConfig, ao lado de responseModalities", () => {
    const body = buildRequestBody("prompt", 1600, 800);
    assert.deepEqual(body, {
      contents: [{ parts: [{ text: "prompt" }] }],
      generationConfig: {
        responseModalities: ["IMAGE"],
        imageConfig: { aspectRatio: "21:9", imageSize: "1K" },
      },
    });
  });

  it("sem dimensões o pedido fica igual ao anterior ao #15089", () => {
    const body = buildRequestBody("prompt", null, null);
    assert.deepEqual(body.generationConfig, { responseModalities: ["IMAGE"] });
  });
});

describe("modelo Gemini de imagem (#15089)", () => {
  it("platform.config.json não usa mais o gemini-2.5-flash-image (desligamento 15/03/2027)", () => {
    const cfg = JSON.parse(readFileSync(resolve(ROOT, "platform.config.json"), "utf8"));
    assert.equal(cfg.gemini.model, "gemini-nano-banana-2.1");
  });

  it("default do gemini-image.js também é o 2.1 (era gemini-3.1-flash-image-preview)", () => {
    assert.equal(DEFAULT_GEMINI_IMAGE_MODEL, "gemini-nano-banana-2.1");
  });

  it("image_generator segue codex: a inversão é a #15090, fora deste escopo", () => {
    const cfg = JSON.parse(readFileSync(resolve(ROOT, "platform.config.json"), "utf8"));
    assert.equal(cfg.image_generator, "codex");
    assert.equal(cfg.codex.fallback, "gemini");
  });
});
