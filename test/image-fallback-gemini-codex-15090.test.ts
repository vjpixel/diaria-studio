/**
 * #15090 — Gemini como gerador padrão de imagens, Codex de fallback.
 *
 * Regressão: antes, o fallback só existia quando `image_generator === "codex"`
 * (`image-generate.ts` e `eia-compose.ts`); com o Gemini padrão, uma falha do
 * Gemini (cota, API fora do ar, modelo desligado) derrubava a Etapa 3 sem
 * tentar o Codex. Aqui: a decisão do fallback (pura) e a fiação nos dois
 * chamadores.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  IMAGE_FALLBACK_SCRIPTS,
  resolveImageFallback,
  usesGeminiModel,
} from "../scripts/lib/image-backends.ts";
import { parsePlatformConfig } from "../scripts/lib/schemas/platform-config.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const src = (p: string) => readFileSync(resolve(ROOT, p), "utf8");

describe("#15090 resolveImageFallback", () => {
  it("falha do Gemini dispara o Codex", () => {
    const fb = resolveImageFallback({ image_generator: "gemini", gemini: { fallback: "codex" } });
    assert.equal(fb, "codex");
    assert.equal(IMAGE_FALLBACK_SCRIPTS[fb!], "codex-image.js");
  });

  it("Codex padrão segue com codex.fallback (#9088 preservado)", () => {
    assert.equal(resolveImageFallback({ image_generator: "codex", codex: { fallback: "gemini" } }), "gemini");
  });

  it("nunca encadeia: com Gemini padrão, codex.fallback=gemini é ignorado", () => {
    assert.equal(
      resolveImageFallback({ image_generator: "gemini", codex: { fallback: "gemini" } }),
      undefined,
    );
  });

  it("fallback igual ao gerador, ausente ou desconhecido → sem fallback", () => {
    assert.equal(resolveImageFallback({ image_generator: "gemini", gemini: { fallback: "gemini" } }), undefined);
    assert.equal(resolveImageFallback({ image_generator: "gemini" }), undefined);
    assert.equal(resolveImageFallback({ image_generator: "gemini", gemini: { fallback: "dalle" } }), undefined);
    assert.equal(resolveImageFallback({ image_generator: "cloudflare", gemini: { fallback: "codex" } }), undefined);
  });

  it("image_generator ausente vale gemini (default do schema)", () => {
    assert.equal(resolveImageFallback({ gemini: { fallback: "codex" } }), "codex");
  });
});

describe("#15090 schema e config vivo", () => {
  it("schema aceita gemini.fallback=codex e preserva os demais campos do bloco gemini", () => {
    const cfg = parsePlatformConfig({
      image_generator: "gemini",
      gemini: { model: "gemini-nano-banana-2.1", fallback: "codex", translate_model: "x" },
    } as never);
    assert.equal(cfg.gemini?.fallback, "codex");
    assert.equal((cfg.gemini as Record<string, unknown>).translate_model, "x");
  });

  it("schema rejeita gemini.fallback inválido", () => {
    assert.throws(() => parsePlatformConfig({ gemini: { fallback: "gemini" } } as never));
  });

  it("platform.config.json: Gemini padrão, Codex fallback, modelo do Gemini validado", () => {
    const cfg = parsePlatformConfig(JSON.parse(src("platform.config.json")));
    assert.equal(cfg.image_generator, "gemini");
    assert.equal(resolveImageFallback(cfg), "codex");
    assert.equal(usesGeminiModel(cfg), true);
  });
});

describe("#15090 fiação nos chamadores", () => {
  for (const file of ["scripts/image-generate.ts", "scripts/eia-compose.ts"]) {
    it(`${file} decide o fallback por resolveImageFallback, não só para o Codex`, () => {
      const s = src(file);
      // #16125: o fallback é o do gerador do USO (resolveImageFallbackForUse).
      assert.match(s, /fallback: resolveImageFallbackForUse\(platformCfg, |const fb = resolveImageFallbackForUse\(platformCfg, /);
      assert.match(s, /IMAGE_FALLBACK_SCRIPTS\[fb(Backend)?\]/);
      assert.doesNotMatch(s, /=== "codex" \? platformCfg\.codex\?\.fallback/);
    });
  }
});
