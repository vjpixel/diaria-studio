/**
 * #14949 — pré-requisitos para ligar `publishing.social.carousel_swipe_indicator`
 * (#14861/#14893), que segue DESLIGADO:
 *   1. Stage 4 avisa (warning-only) quando `d{N}_carousel_cover` falta em
 *      `06-public-images.json` com o flag ligado: sem isso o carrossel caía em
 *      `d{N}_4x5`, sem a seta, e o aviso só saía na Etapa 5, depois do gate.
 *   2. A galeria de imagens do Studio mostra a capa com a seta quando o flag
 *      está ligado (antes rotulava o card 4:5 como "capa do carrossel"). A
 *      prévia do gate 4 (`buildCarouselImages`) já usa a capa com seta desde o
 *      #15052 item 5; o caso fica travado aqui também.
 *
 * Nada aqui publica, gera arte nem lê o flag real (`node:test` força desligado):
 * os testes passam o flag explícito.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { checkCarouselSwipeCoverMissing, STAGE_4_RULES } from "../scripts/lib/invariant-checks/stage-4.ts";
import { CAROUSEL_SLIDE_SLOTS, carouselSlideFilename } from "../scripts/lib/daily-carousel-card.ts";
import { carouselSwipeCoverFilename } from "../scripts/lib/social-card-4x5.ts";
import { buildImagesGallery } from "../scripts/studio-ui/studio-images.ts";
import { buildCarouselImages } from "../scripts/render-social-html.ts";

function slidesOnDisk(dir: string, d: string): void {
  for (const slot of CAROUSEL_SLIDE_SLOTS) writeFileSync(join(dir, carouselSlideFilename(d, slot)), "x");
}

function writeImages(dir: string, images: Record<string, { url?: string }>): void {
  writeFileSync(join(dir, "06-public-images.json"), JSON.stringify({ images }), "utf8");
}

describe("carousel-swipe-cover-missing (Stage 4, #14949)", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "swipe-cover-14949-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("está registrada no STAGE_4_RULES como regra do #14949", () => {
    const rule = STAGE_4_RULES.find((r) => r.id === "carousel-swipe-cover-missing");
    assert.ok(rule);
    assert.equal(rule.source_issue, "#14949");
  });

  it("flag desligado: nunca avisa, mesmo sem a capa com seta", () => {
    slidesOnDisk(dir, "d1");
    writeImages(dir, { d1_4x5: { url: "https://img/d1.jpg" } });
    assert.deepEqual(checkCarouselSwipeCoverMissing(dir, false), []);
  });

  it("flag ligado, carrossel no disco e d1_carousel_cover ausente: warning que manda gerar quando o arquivo falta", () => {
    slidesOnDisk(dir, "d1");
    writeImages(dir, { d1_4x5: { url: "https://img/d1.jpg" } });
    const v = checkCarouselSwipeCoverMissing(dir, true);
    assert.equal(v.length, 1);
    assert.equal(v[0].rule, "carousel-swipe-cover-missing");
    assert.equal(v[0].severity, "warning");
    assert.match(v[0].message, /d1_carousel_cover/);
    assert.match(v[0].message, /gen-social-card-4x5\.ts/);
  });

  it("arquivo da capa com seta no disco mas sem URL: manda só subir", () => {
    slidesOnDisk(dir, "d1");
    writeFileSync(join(dir, carouselSwipeCoverFilename("d1")), "x");
    writeImages(dir, { d1_4x5: { url: "https://img/d1.jpg" }, d1_carousel_cover: { url: "  " } });
    const v = checkCarouselSwipeCoverMissing(dir, true);
    assert.equal(v.length, 1);
    assert.match(v[0].message, /upload-images-public\.ts/);
    assert.doesNotMatch(v[0].message, /gen-social-card-4x5\.ts/);
  });

  it("capa com seta presente: limpo", () => {
    slidesOnDisk(dir, "d1");
    writeImages(dir, { d1_carousel_cover: { url: "https://img/d1-cover.jpg" } });
    assert.deepEqual(checkCarouselSwipeCoverMissing(dir, true), []);
  });

  it("destaque sem os slides no disco (sai como imagem única) não avisa", () => {
    writeImages(dir, { d1_4x5: { url: "https://img/d1.jpg" } });
    assert.deepEqual(checkCarouselSwipeCoverMissing(dir, true), []);
  });

  it("06-public-images.json ausente com o carrossel no disco: avisa (upload nunca rodou)", () => {
    slidesOnDisk(dir, "d2");
    const v = checkCarouselSwipeCoverMissing(dir, true);
    assert.deepEqual(v.map((x) => x.message.includes("d2_carousel_cover")), [true]);
  });
});

describe("galeria do Studio com o indicador de deslize (#14949)", () => {
  let root: string;
  const aammdd = "261208";
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "studio-swipe-14949-"));
    mkdirSync(resolve(root, "data", "editions", aammdd, "_internal"), { recursive: true });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("flag ligado: a capa do carrossel é o arquivo com seta, e o 4:5 deixa de se chamar capa", () => {
    const editionDir = resolve(root, "data", "editions", aammdd);
    writeFileSync(join(editionDir, carouselSwipeCoverFilename("d1")), "x");
    const g = buildImagesGallery(root, aammdd, true);
    assert.equal(g.available, true);
    if (!g.available) return;
    const d1 = g.destaques.find((d) => d.n === 1)!;
    const cover = d1.images.find((i) => i.type === "carousel-cover");
    assert.equal(cover?.filename, "04-d1-carousel-cover-4x5.jpg");
    assert.equal(cover?.exists, true);
    const card = d1.images.find((i) => i.type === "4x5");
    assert.doesNotMatch(card!.label, /capa do carrossel/i);
  });

  it("flag desligado: galeria de antes, sem a capa com seta", () => {
    const g = buildImagesGallery(root, aammdd, false);
    assert.equal(g.available, true);
    if (!g.available) return;
    const d1 = g.destaques.find((d) => d.n === 1)!;
    assert.equal(d1.images.find((i) => i.type === "carousel-cover"), undefined);
    assert.match(d1.images.find((i) => i.type === "4x5")!.label, /capa do carrossel/);
  });
});

describe("prévia do gate 4 com o indicador de deslize (#14949, via #15052 item 5)", () => {
  const images = {
    d1_4x5: { url: "https://img/d1-4x5.jpg" },
    d1_carousel_cover: { url: "https://img/d1-cover.jpg" },
    d1_carousel_p1: { url: "https://img/p1.jpg" },
    d1_carousel_p2: { url: "https://img/p2.jpg" },
    d1_carousel_p3: { url: "https://img/p3.jpg" },
    d1_carousel_cta: { url: "https://img/cta.jpg" },
  };
  it("flag ligado: o slide 1 da prévia é a capa com seta; desligado, o card 4:5", () => {
    assert.equal(buildCarouselImages("d1", images, true)?.[0].url, "https://img/d1-cover.jpg");
    assert.equal(buildCarouselImages("d1", images, false)?.[0].url, "https://img/d1-4x5.jpg");
  });
});
