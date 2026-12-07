/**
 * carousel-swipe-cover-14893.test.ts (#14893)
 *
 * Follow-up do #14861 (indicador de deslize):
 *   1. capa do carrossel diário e da retrospectiva com o indicador SÓ nos
 *      canais que deslizam (Instagram, Threads, documento do LinkedIn,
 *      TikTok): asset próprio `04-dN-carousel-cover-4x5.jpg` (chave
 *      `dN_carousel_cover`), com fallback para `dN_4x5`; imagem única e grade
 *      (X, Facebook, LinkedIn página) continuam com a capa sem seta;
 *   2. cards sob demanda de RADAR do semanal com o indicador SEM regerar arte
 *      paga: a arte nativa já gerada é reaproveitada e, sem ela, o card sem
 *      seta já cacheado serve.
 *
 * Nada aqui publica nem chama `image-generate.ts`: geradores falsos e render
 * local com sharp sobre imagem sintética.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { carouselImageKeys, resolveCarouselImageUrls } from "../scripts/lib/daily-carousel-card.ts";
import { resolveTikTokCarouselImages } from "../scripts/lib/tiktok-carousel.ts";
import { carouselSwipeCoverFilename, generateCard } from "../scripts/lib/social-card-4x5.ts";
import { imageSpecsFor } from "../scripts/lib/public-images-upload.ts";
import { publicImageKeysForPosition } from "../scripts/lib/public-images-invalidate.ts";
import { isExcludedPath } from "../scripts/lib/data-dir-gc-policy.ts";
import {
  renderRetrospectivaCards,
  retrospectivaSwipeCarousel,
  type RetrospectivaCardSet,
} from "../scripts/lib/mensal/retrospectiva-cards.ts";
import { imageUrlsFor } from "../scripts/publish-retrospectiva-social.ts";
import {
  onDemandNativeArtPath,
  resolveOrGenerateSectionCardUrl,
  sectionCardCacheKey,
  shouldRunImageGenerate,
  syntheticDestaqueIdFor,
  writeSectionCardUrl,
  type SectionCardGenerator,
  type SectionCardGeneratorInput,
} from "../scripts/lib/weekly-instagram-ondemand-card.ts";
import type { InstagramRankedCandidate } from "../scripts/lib/weekly-instagram-select.ts";

const ROOT = resolve(import.meta.dirname, "..");

const CAROUSEL_IMAGES = {
  d1_4x5: { url: "https://img/d1-4x5.jpg" },
  d1_carousel_cover: { url: "https://img/d1-carousel-cover.jpg" },
  d1_carousel_p1: { url: "https://img/p1.jpg" },
  d1_carousel_p2: { url: "https://img/p2.jpg" },
  d1_carousel_p3: { url: "https://img/p3.jpg" },
  d1_carousel_cta: { url: "https://img/cta.jpg" },
};

describe("#14893 capa do carrossel diário: chave própria, preferida só por quem desliza", () => {
  it("carouselImageKeys expõe a chave da capa com o indicador", () => {
    assert.equal(carouselImageKeys("d2").swipeCover, "d2_carousel_cover");
    assert.equal(carouselImageKeys("d2").cover, "d2_4x5");
  });

  it("swipeCover: true abre o carrossel com a capa com o indicador", () => {
    const urls = resolveCarouselImageUrls(CAROUSEL_IMAGES, "d1", { swipeCover: true });
    assert.equal(urls?.[0], "https://img/d1-carousel-cover.jpg");
    assert.equal(urls?.length, 5);
  });

  it("sem swipeCover (grade do X, Facebook) a capa segue a de imagem única, mesmo com a outra no cache", () => {
    assert.equal(resolveCarouselImageUrls(CAROUSEL_IMAGES, "d1")?.[0], "https://img/d1-4x5.jpg");
    assert.equal(resolveCarouselImageUrls(CAROUSEL_IMAGES, "d1", { swipeCover: false })?.[0], "https://img/d1-4x5.jpg");
  });

  it("swipeCover: true sem a capa própria no cache cai no d{N}_4x5 (edição antiga, flag ligado depois)", () => {
    const { d1_carousel_cover: _drop, ...semCapa } = CAROUSEL_IMAGES;
    assert.equal(resolveCarouselImageUrls(semCapa, "d1", { swipeCover: true })?.[0], "https://img/d1-4x5.jpg");
  });

  it("só a capa com o indicador, sem o d{N}_4x5: carrossel que desliza sai; quem não desliza segue tudo-ou-nada", () => {
    const { d1_4x5: _drop, ...soSwipe } = CAROUSEL_IMAGES;
    assert.equal(resolveCarouselImageUrls(soSwipe, "d1", { swipeCover: true })?.[0], "https://img/d1-carousel-cover.jpg");
    assert.equal(resolveCarouselImageUrls(soSwipe, "d1"), null);
  });

  it("TikTok repassa a escolha da capa (e mantém o CTA próprio do TikTok, #14859)", () => {
    // O slide final do TikTok é `carousel_cta_tiktok`, não o `d1_carousel_cta` do Instagram.
    const tiktokImages = { ...CAROUSEL_IMAGES, carousel_cta_tiktok: { url: "https://img/cta-tiktok.jpg" } };
    const r = resolveTikTokCarouselImages(tiktokImages, "d1", { swipeCover: true });
    assert.ok(r.ok);
    assert.equal(r.ok && r.urls[0], "https://img/d1-carousel-cover.jpg");
    assert.equal(r.ok && r.urls[4], "https://img/cta-tiktok.jpg");
    const plain = resolveTikTokCarouselImages(tiktokImages, "d1");
    assert.equal(plain.ok && plain.urls[0], "https://img/d1-4x5.jpg");
    const { d1_carousel_cover: _drop, ...semCapa } = tiktokImages;
    const fallback = resolveTikTokCarouselImages(semCapa, "d1", { swipeCover: true });
    assert.equal(fallback.ok && fallback.urls[0], "https://img/d1-4x5.jpg");
  });

  it("os canais que deslizam passam o flag; X e Facebook não (imagem única/grade sem seta)", () => {
    const src = (f: string) => readFileSync(resolve(ROOT, f), "utf8");
    for (const f of ["scripts/publish-instagram.ts", "scripts/publish-threads.ts", "scripts/publish-linkedin.ts", "scripts/prep-tiktok-posts.ts"]) {
      assert.match(src(f), /swipeCover: isCarouselSwipeIndicatorEnabled\(\)/, `${f} devia pedir a capa com o indicador`);
    }
    for (const f of ["scripts/publish-facebook.ts", "scripts/prep-twitter-posts.ts"]) {
      assert.doesNotMatch(src(f), /swipeCover/, `${f} não pode usar a capa com a seta`);
    }
  });

  it("upload sobe a capa própria como opcional; reorder/troca a invalidam; o gc nunca a apaga", () => {
    const specs = imageSpecsFor("social");
    for (const d of ["d1", "d2", "d3"]) {
      const spec = specs.find((s) => s.key === `${d}_carousel_cover`);
      assert.equal(spec?.filename, `04-${d}-carousel-cover-4x5.jpg`);
      assert.equal(spec?.optional, true);
    }
    assert.ok(publicImageKeysForPosition(2).includes("d2_carousel_cover"));
    assert.equal(isExcludedPath("editions/2612/261207/04-d1-carousel-cover-4x5.jpg"), true);
  });
});

async function syntheticArt(path: string, w = 1200, h = 600): Promise<void> {
  const sharp = (await import("sharp")).default;
  await sharp({ create: { width: w, height: h, channels: 3, background: { r: 40, g: 60, b: 90 } } }).jpeg().toFile(path);
}

describe("#14893 generateCard: a capa do carrossel nasce junto do card, do mesmo título", () => {
  it("enabled grava a cópia com o indicador (diferente do card de imagem única); disabled apaga a velha", async () => {
    const dir = mkdtempSync(join(tmpdir(), "swipe-cover-14893-"));
    try {
      await syntheticArt(join(dir, "04-d1-2x1.jpg"));
      const coverPath = join(dir, carouselSwipeCoverFilename("d1"));
      assert.equal(carouselSwipeCoverFilename("d1"), "04-d1-carousel-cover-4x5.jpg");

      const out = await generateCard(dir, "d1", "Título de teste do destaque", "", "4x5", { carouselCover: { enabled: true } });
      assert.equal(out, join(dir, "04-d1-4x5.jpg"));
      assert.ok(existsSync(coverPath), "capa do carrossel não gerada");
      assert.notDeepEqual(readFileSync(coverPath), readFileSync(out!), "a capa do carrossel devia diferir (indicador)");

      await generateCard(dir, "d1", "Título de teste do destaque", "", "4x5", { carouselCover: { enabled: false } });
      assert.equal(existsSync(coverPath), false, "flag desligado devia apagar a capa com a seta");
      assert.ok(existsSync(join(dir, "04-d1-4x5.jpg")));

      // sem a opção (cards do semanal), nada é criado nem apagado
      writeFileSync(coverPath, "sentinela");
      await generateCard(dir, "d1", "Título de teste do destaque", "", "4x5");
      assert.equal(readFileSync(coverPath, "utf8"), "sentinela");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("#14893 retrospectiva: capa com o indicador só nos carrosséis que deslizam", () => {
  const c: RetrospectivaCardSet = { cover: "C", p1: "P1", p2: "P2", p3: "P3", cta: "CTA", carouselCover: "CS" };

  it("Instagram e Threads abrem com a capa com a seta; X, Facebook e LinkedIn página usam a sem seta", () => {
    for (const ch of ["instagram", "threads"] as const) assert.deepEqual(imageUrlsFor(ch, c), ["CS", "P1", "P2", "P3", "CTA"]);
    assert.deepEqual(imageUrlsFor("x", c), ["C", "P1", "P2", "P3"]);
    assert.deepEqual(imageUrlsFor("facebook", c), ["C"]);
    assert.deepEqual(imageUrlsFor("linkedin_pagina", c), ["C"]);
  });

  it("sem carouselCover (flag desligado) tudo segue como antes", () => {
    const { carouselCover: _drop, ...semSeta } = c;
    assert.deepEqual(retrospectivaSwipeCarousel(semSeta), ["C", "P1", "P2", "P3", "CTA"]);
    assert.deepEqual(imageUrlsFor("instagram", semSeta), ["C", "P1", "P2", "P3", "CTA"]);
  });

  it("render real: swipeIndicator grava divulgacao/04-dN-carousel-cover-4x5.jpg; desligado não devolve nem deixa a cópia", async () => {
    const dir = mkdtempSync(join(tmpdir(), "retro-swipe-14893-"));
    try {
      await syntheticArt(join(dir, "04-d2-2x1.jpg"));
      const base = { cycleDir: dir, cycle: "2609-10", historia: "d2" as const, title: "Uma história do mês", corpo: "Um.\n\nDois.\n\nTrês.", kicker: "Retrospectiva de Setembro", fontSize: 72 };
      const on = await renderRetrospectivaCards({ ...base, swipeIndicator: true });
      assert.ok(on.carouselCover?.replace(/\\/g, "/").endsWith("divulgacao/04-d2-carousel-cover-4x5.jpg"));
      assert.ok(existsSync(on.carouselCover!));
      const off = await renderRetrospectivaCards({ ...base, swipeIndicator: false });
      assert.equal(off.carouselCover, undefined);
      assert.equal(existsSync(on.carouselCover!), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

function radarItem(): InstagramRankedCandidate {
  return {
    editionDate: "260727",
    url: "https://exemplo.com/radar-14893",
    title: "Item de Radar bem clicado",
    body: "Descrição.",
    why: "",
    category: "RADAR",
    kind: "section",
    section: "radar",
    uniqueVerifiedClicks: 8,
    webUniqueClicks: 1,
    opens: 100,
    ratePct: 9,
    excluded: false,
    hasClickData: true,
  };
}

describe("#14893 cards sob demanda do semanal: indicador sem regerar arte paga", () => {
  it("chave do cache ganha sufixo só com o indicador ligado", () => {
    const url = "https://exemplo.com/radar-14893";
    assert.equal(sectionCardCacheKey("radar", url, 72, true), `${sectionCardCacheKey("radar", url, 72)}_swipe`);
    assert.equal(sectionCardCacheKey("radar", url, 72, false), sectionCardCacheKey("radar", url, 72));
  });

  it("shouldRunImageGenerate: arte nativa no disco = só recompor", () => {
    const dir = mkdtempSync(join(tmpdir(), "ondemand-14893-"));
    try {
      assert.equal(shouldRunImageGenerate(dir, "d91234567890"), true);
      writeFileSync(onDemandNativeArtPath(dir, "d91234567890"), "x");
      assert.equal(shouldRunImageGenerate(dir, "d91234567890"), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("indicador ligado, sem arte nativa e com o card sem seta no cache: usa o sem seta, gerador NUNCA chamado", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ondemand-14893-"));
    try {
      const item = radarItem();
      writeSectionCardUrl(dir, sectionCardCacheKey("radar", item.url, 72), "https://img/plain.jpg");
      let calls = 0;
      const gen: SectionCardGenerator = async () => {
        calls++;
        return { url: "https://img/paga.jpg" };
      };
      const r = await resolveOrGenerateSectionCardUrl(item, dir, gen, 72, { swipeIndicator: true });
      assert.equal(calls, 0, "a seta não pode pagar arte nova");
      assert.equal(r.url, "https://img/plain.jpg");
      assert.equal(r.swipeFallback, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("indicador ligado com a arte nativa no disco: recompõe com a seta e grava na chave _swipe", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ondemand-14893-"));
    try {
      const item = radarItem();
      writeSectionCardUrl(dir, sectionCardCacheKey("radar", item.url, 72), "https://img/plain.jpg");
      writeFileSync(onDemandNativeArtPath(dir, syntheticDestaqueIdFor(item.url)), "arte-nativa");
      const seen: SectionCardGeneratorInput[] = [];
      const gen: SectionCardGenerator = async (input) => {
        seen.push(input);
        return { url: "https://img/swipe.jpg" };
      };
      const r = await resolveOrGenerateSectionCardUrl(item, dir, gen, 72, { swipeIndicator: true });
      assert.equal(r.url, "https://img/swipe.jpg");
      assert.equal(seen.length, 1);
      assert.equal(seen[0].swipeIndicator, true);
      const cache = JSON.parse(readFileSync(join(dir, "06-public-images.json"), "utf8")).images;
      assert.equal(cache[sectionCardCacheKey("radar", item.url, 72, true)].url, "https://img/swipe.jpg");
      assert.equal(cache[sectionCardCacheKey("radar", item.url, 72)].url, "https://img/plain.jpg", "o card sem seta fica intacto");
      // re-run: cache hit, sem gerador
      const again = await resolveOrGenerateSectionCardUrl(item, dir, gen, 72, { swipeIndicator: true });
      assert.equal(again.url, "https://img/swipe.jpg");
      assert.equal(seen.length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("indicador desligado: chave e chamada do gerador como antes (sem swipeIndicator)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ondemand-14893-"));
    try {
      const item = radarItem();
      const seen: SectionCardGeneratorInput[] = [];
      const gen: SectionCardGenerator = async (input) => {
        seen.push(input);
        return { url: "https://img/novo.jpg" };
      };
      const r = await resolveOrGenerateSectionCardUrl(item, dir, gen, 72);
      assert.equal(r.url, "https://img/novo.jpg");
      assert.equal("swipeIndicator" in seen[0], false);
      const cache = JSON.parse(readFileSync(join(dir, "06-public-images.json"), "utf8")).images;
      assert.deepEqual(Object.keys(cache), [sectionCardCacheKey("radar", item.url, 72)]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
