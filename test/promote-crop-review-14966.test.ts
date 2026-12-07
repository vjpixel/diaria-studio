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
import { buildSwapNextSteps, type SlotSwap } from "../scripts/swap-destaques.ts";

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

/**
 * #14974 — o `swap-destaques.ts` (troca em lote por URL nova) tinha o mesmo
 * buraco: gerava a arte nativa 4:5 e os cards novos (#14955) sem mandar
 * refazer o `image-crop-reviewer`. A descoberta é completa, então o lote leva
 * UM passo de crop citando todos os `d{N}:4x5` novos.
 */
describe("swap-destaques refaz o crop review depois dos cards 4:5 novos (#14974)", () => {
  const slots: SlotSwap[] = [
    { position: 1, url: "https://novo.com/x", title: "X" },
    { position: 3, url: "https://novo.com/z", title: "Z" },
  ];

  it("next_steps tem UM passo de crop, depois do último card 4:5, citando d1 e d3", () => {
    const steps = buildSwapNextSteps("/ed/261207/", slots);
    const crops = steps.filter(isCropStep);
    assert.equal(crops.length, 1, `esperado 1 passo de crop:\n${steps.join("\n")}`);
    const crop = steps.findIndex(isCropStep);
    for (const d of ["d1", "d3"]) {
      const card = steps.findIndex((s) => CARD_RE(d).test(s));
      assert.ok(card >= 0, `card 4:5 do ${d} ausente`);
      assert.ok(card < crop, `crop review precisa vir depois do card 4:5 do ${d}`);
      assert.ok(steps[crop].includes(`${d}:4x5`));
    }
    assert.ok(steps[crop].includes("--input-json /ed/261207/_internal/04-crop-review.json"));
    const fact = steps.findIndex((s) => s.startsWith("fact-checker completo"));
    assert.ok(crop < fact, "crop review vem antes do fact-checker e do check-invariants");
  });

  it("com um slot só, o passo é idêntico ao do swap-destaque (fonte única)", () => {
    const lote = buildSwapNextSteps("/x/261207", [slots[1]]).find(isCropStep);
    const solo = buildSwapDestaqueSteps("/x/261207", 3, "t").find(isCropStep);
    assert.equal(lote, solo);
  });
});

/**
 * #14981 — o passo de crop ficava DEPOIS do `upload-images-public.ts`. Quando o
 * crop reviewer manda regenerar por estilo (Noite Estrelada), o plano
 * `--estilo-regen-plan` regera 2:1/4:5/card mas não re-sobe nada: a arte
 * rejeitada seguia em `06-public-images.json` e chegava ao leitor. O crop
 * precisa vir antes do carrossel e de todo upload nos três builders.
 */
describe("crop review antes do carrossel e do upload (#14981)", () => {
  const isUpload = (s: string) => s.includes("upload-images-public.ts");
  const isCarousel = (s: string) => s.includes("gen-carousel-cards.ts");

  function assertCropBeforeUpload(steps: string[]): void {
    const crop = steps.findIndex(isCropStep);
    const uploads = steps.map((s, i) => (isUpload(s) ? i : -1)).filter((i) => i >= 0);
    const carousel = steps.findIndex(isCarousel);
    assert.ok(crop >= 0, `passo de crop ausente:\n${steps.join("\n")}`);
    assert.ok(uploads.length > 0, `passo de upload ausente:\n${steps.join("\n")}`);
    assert.ok(carousel >= 0, "passo do carrossel ausente");
    for (const u of uploads) assert.ok(crop < u, `crop (${crop}) precisa vir antes do upload (${u})`);
    assert.ok(crop < carousel, "crop precisa vir antes do gen-carousel-cards");
  }

  it("swap-destaque.ts", () => {
    assertCropBeforeUpload(buildSwapDestaqueSteps("/ed/261207", 2, "t"));
  });

  it("promote-to-destaque.ts", () => {
    assertCropBeforeUpload(promoteSteps(3));
  });

  it("swap-destaques.ts (lote)", () => {
    assertCropBeforeUpload(
      buildSwapNextSteps("/ed/261207", [
        { position: 1, url: "https://novo.com/x", title: "X" },
        { position: 2, url: "https://novo.com/y", title: "Y" },
      ]),
    );
  });
});
