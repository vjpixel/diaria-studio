/**
 * #14966 — o `next_steps` do `promote-to-destaque.ts` gerava a arte nativa 4:5
 * e o card novos (#14955) mas não mandava refazer o `image-crop-reviewer`,
 * ao contrário do `swap-destaque.ts`. O parecer em `04-crop-review.json`
 * ficava sendo o da imagem que saiu da posição. Fonte única do passo:
 * `destaqueCropReviewStep` em `scripts/lib/destaque-image-steps.ts`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { destaqueCropReviewStep } from "../scripts/lib/destaque-image-steps.ts";
import { buildSwapDestaqueSteps } from "../scripts/swap-destaque.ts";
import { promoteToDestaque } from "../scripts/promote-to-destaque.ts";

const CARD_RE = (d: string) => new RegExp(`gen-social-card-4x5\\.ts --edition-dir \\S+/ --destaque ${d}`);
const isCropStep = (s: string) => s.startsWith("Refazer image-crop-reviewer");

function promoteSteps(position: 1 | 2 | 3): string[] {
  const url = "https://c.com/r2";
  const dir = mkdtempSync(join(tmpdir(), "diaria-14966-"));
  try {
    mkdirSync(join(dir, "_internal"), { recursive: true });
    const approved = {
      highlights: [
        { rank: 1, score: 90, bucket: "noticias", url: "https://a.com/d1", article: { url: "https://a.com/d1", title: "D1" } },
        { rank: 2, score: 80, bucket: "noticias", url: "https://b.com/d2", article: { url: "https://b.com/d2", title: "D2" } },
      ],
      radar: [{ url, title: "R2", score: 70, category: "noticias" }],
      use_melhor: [],
    };
    writeFileSync(join(dir, "_internal", "01-approved.json"), JSON.stringify(approved));
    writeFileSync(join(dir, "02-reviewed.md"), "**DESTAQUE 1 | IA**\n\nt1\n\n---\n\n**DESTAQUE 2 | IA**\n\nt2\n");
    writeFileSync(join(dir, "03-social.md"), "# Social\n\n## d1\n\ns1\n\n## d2\n\ns2\n");
    return promoteToDestaque(dir, url, position).next_steps;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("destaqueCropReviewStep (#14966)", () => {
  it("cita o d{N}:4x5, a persistência e normaliza a barra final", () => {
    const s = destaqueCropReviewStep("/ed/261207/", 3);
    assert.ok(isCropStep(s));
    assert.ok(s.includes("d3:4x5"));
    assert.ok(s.includes("--input-json /ed/261207/_internal/04-crop-review.json"));
    assert.ok(!s.includes("261207//"), "barra final normalizada");
  });
});

describe("promote-to-destaque refaz o crop review depois do card 4:5 novo (#14966)", () => {
  it("next_steps tem o passo de crop do d3, depois do card 4:5", () => {
    const steps = promoteSteps(3);
    const crop = steps.findIndex(isCropStep);
    const card = steps.findIndex((s) => CARD_RE("d3").test(s));
    assert.ok(crop >= 0, `passo de re-revisão de crop ausente:\n${steps.join("\n")}`);
    assert.ok(card >= 0, "passo do card 4:5 ausente");
    assert.ok(card < crop, "crop review precisa vir depois do card 4:5 novo");
    assert.ok(steps[crop].includes("d3:4x5"));
  });

  it("o passo é idêntico ao do swap-destaque (fonte única)", () => {
    const steps = promoteSteps(3);
    const promoteCrop = steps.find(isCropStep);
    const swapCrop = buildSwapDestaqueSteps("/x/261207", 3, "t").find(isCropStep);
    const norm = (s: string | undefined) => s?.replace(/--edition-dir \S+\/ /g, "").replace(/\S+\/_internal\//g, "_internal/");
    assert.equal(norm(promoteCrop), norm(swapCrop));
  });
});
