/** #16256: categoria "conteudo" do revisor de imagem chega ao gate, só como aviso. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cropReviewStampVariant,
  formatGateSummary,
  normalizeCropReviewResult,
  planEstiloRegeneration,
} from "../scripts/run-image-crop-reviewer.ts";
import { checkCropReviewWarnings } from "../scripts/lib/invariant-checks/stage-4/imagens.ts";

const MOTIVO = "O homem de casaco segura uma corda em laço, que pode ser lida como forca.";
const raw = {
  results: [
    { destaque: "d1", ratio: "4x5", status: "ok" },
    { destaque: "d1", ratio: "4x5", status: "warn", categoria: "conteudo", motivo: MOTIVO },
    { destaque: "d2", ratio: "2x1", status: "warn", categoria: "conteudo", motivo: "Tripé sem pernas." },
  ],
};

describe("categoria conteudo (#16256)", () => {
  it("sobrevive ao parser e aparece no resumo com rótulo próprio, também no 2x1", () => {
    const result = normalizeCropReviewResult(raw, "261223");
    assert.deepEqual(result.results.map((r) => r.categoria), ["crop", "conteudo", "conteudo"]);
    const out = formatGateSummary(result);
    assert.match(out, /D1 \(4x5\) \[conteúdo da imagem\] — O homem de casaco/);
    assert.match(out, /D2 \(2x1\) \[conteúdo da imagem\] — Tripé sem pernas/);
  });

  it("vira warning no gate 4, nunca erro, e não entra no plano de regeneração", () => {
    const dir = mkdtempSync(join(tmpdir(), "conteudo-16256-"));
    try {
      mkdirSync(join(dir, "_internal"));
      const result = normalizeCropReviewResult(raw, "261223");
      writeFileSync(join(dir, "_internal", "04-crop-review.json"), JSON.stringify(result));
      const violations = checkCropReviewWarnings(dir);
      assert.equal(violations.length, 2);
      assert.ok(violations.every((v) => v.severity === "warning"));
      assert.match(violations[0].message, /D1: \[conteúdo da imagem\] O homem de casaco/);
      const plan = planEstiloRegeneration(result, {});
      assert.deepEqual(plan.regenerate, []);
      assert.deepEqual(plan.exhausted, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("no 4x5 é carimbada na arte de fundo, como o estilo", () => {
    const dir = mkdtempSync(join(tmpdir(), "conteudo-16256-"));
    try {
      writeFileSync(join(dir, "04-d1-4x5-nativo.jpg"), "arte");
      assert.equal(cropReviewStampVariant(dir, "d1", "4x5", "conteudo"), "4x5-nativo");
      assert.equal(cropReviewStampVariant(dir, "d1", "4x5", "crop"), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("JSON antigo, sem categoria, continua válido", () => {
    const r = normalizeCropReviewResult({ results: [{ destaque: "d1", ratio: "4x5", status: "warn" }] }, "261001");
    assert.equal(r.results[0].categoria, "crop");
  });
});
