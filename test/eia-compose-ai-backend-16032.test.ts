/**
 * #16032 — 01-eia-meta.json registra qual backend/modelo geraram o lado IA.
 * O backend gravado é o EFETIVO (depois do fallback), não o configurado.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { effectiveImageBackend, resolveAiImageProvenance } from "../scripts/eia-compose.ts";
import { parseEiaMeta } from "../scripts/lib/schemas/eia-meta.ts";

const CFG = {
  gemini: { model: "gemini-nano-banana-2.1", fallback: "codex" },
  codex: { model: "gpt-5.6-luna" },
  cloudflare: { model: "@cf/black-forest-labs/flux-1-schnell" },
};

describe("effectiveImageBackend (#16032)", () => {
  it("gerador conhecido volta igual", () => {
    assert.equal(effectiveImageBackend("codex"), "codex");
    assert.equal(effectiveImageBackend("antigravity"), "antigravity");
  });
  it("REGRESSÃO #16277: gerador pago ou desconhecido cai no codex, nunca numa API paga", () => {
    for (const g of ["gemini", "openai", "cloudflare", "dalle"]) assert.equal(effectiveImageBackend(g), "codex");
  });
});

describe("resolveAiImageProvenance (#16032)", () => {
  it("sem fallback: backend e modelo do gerador primário", () => {
    assert.deepEqual(resolveAiImageProvenance(effectiveImageBackend("codex"), CFG), {
      ai_backend: "codex",
      ai_model: "gpt-5.6-luna",
    });
  });
  it("REGRESSÃO: agy configurado falhou e o Codex gerou → grava codex, não antigravity", () => {
    const configured = effectiveImageBackend("antigravity");
    const usedAfterFallback = "codex"; // main() sobrescreve usedBackend com o fb
    assert.notEqual(usedAfterFallback, configured);
    assert.deepEqual(resolveAiImageProvenance(usedAfterFallback, CFG), {
      ai_backend: "codex",
      ai_model: "gpt-5.6-luna",
    });
  });
  it("backend sem modelo no config (comfyui): omite ai_model", () => {
    assert.deepEqual(resolveAiImageProvenance("comfyui", CFG), { ai_backend: "comfyui" });
  });
});

describe("EiaMetaSchema (#16032)", () => {
  const base = {
    edition: "261221", composed_at: "2026-12-21T00:00:00Z", ai_image_file: "a.jpg",
    real_image_file: "b.jpg", ai_side: "A",
    wikimedia: { title: "t", image_url: "u", credit: "c", artist_url: null, subject_wikipedia_url: null, license_url: null, image_date_used: "2026-12-20" },
  };
  it("aceita os campos novos e meta antigo sem eles", () => {
    const m = parseEiaMeta({ ...base, ai_backend: "codex", ai_model: "gpt-5.6-luna", sd_prompt_positive: "p" });
    assert.equal(m.ai_backend, "codex");
    assert.equal(parseEiaMeta(base).ai_backend, undefined);
  });
});
