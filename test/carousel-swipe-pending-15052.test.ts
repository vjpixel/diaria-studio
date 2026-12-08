/**
 * carousel-swipe-pending-15052.test.ts (#15052)
 *
 * Pendências da revisão da PR #14942 (capa do carrossel com o indicador de
 * deslize, `carousel_swipe_indicator`), a resolver antes de ligar o flag (ele
 * segue desligado):
 *   1. a queda de `dN_carousel_cover` para `dN_4x5` nos canais que deslizam é
 *      avisada, nunca silenciosa;
 *   2. flag desligado ou cópia local ausente: a URL da capa sai de
 *      `06-public-images.json` (sem o aviso falso do #5085);
 *   3. apagar a cópia velha não aborta o card (EPERM/EBUSY);
 *   4. card sob demanda do semanal sem a seta volta no resultado (vai ao run-log);
 *   5. a prévia da Etapa 4 mostra a capa do carrossel com o flag ligado;
 *   6. `gen-social-card-4x5.ts` lista a capa nova no JSON.
 *
 * Nada aqui publica nem gera arte paga.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { resolveCarouselImageUrls, swipeCoverFallbackMessage } from "../scripts/lib/daily-carousel-card.ts";
import { resolveTikTokCarouselImages } from "../scripts/lib/tiktok-carousel.ts";
import { isDailySwipeCoverKey } from "../scripts/lib/public-images-upload.ts";
import { uploadPublicImages } from "../scripts/upload-images-public.ts";
import { removeStaleCarouselCover } from "../scripts/lib/social-card-4x5.ts";
import { buildCarouselImages } from "../scripts/render-social-html.ts";
import { buildGenSocialCardOutput } from "../scripts/gen-social-card-4x5.ts";

const ROOT = resolve(import.meta.dirname, "..");

const IMAGES = {
  d1_4x5: { url: "https://img/d1-4x5.jpg" },
  d1_carousel_p1: { url: "https://img/p1.jpg" },
  d1_carousel_p2: { url: "https://img/p2.jpg" },
  d1_carousel_p3: { url: "https://img/p3.jpg" },
  d1_carousel_cta: { url: "https://img/cta.jpg" },
  carousel_cta_tiktok: { url: "https://img/cta-tiktok.jpg" },
};
const WITH_SWIPE = { ...IMAGES, d1_carousel_cover: { url: "https://img/d1-carousel-cover.jpg" } };

describe("#15052 item 1: queda da capa com seta para a sem seta é avisada", () => {
  it("resolveCarouselImageUrls avisa só quando o flag está ligado e a capa própria falta", () => {
    const warns: string[] = [];
    const warn = (m: string) => warns.push(m);
    assert.equal(resolveCarouselImageUrls(IMAGES, "d1", { swipeCover: true, warn })?.[0], "https://img/d1-4x5.jpg");
    assert.equal(warns.length, 1);
    assert.match(warns[0], /d1_carousel_cover ausente/);
    assert.equal(warns[0], swipeCoverFallbackMessage("d1"));

    resolveCarouselImageUrls(WITH_SWIPE, "d1", { swipeCover: true, warn });
    resolveCarouselImageUrls(IMAGES, "d1", { swipeCover: false, warn });
    resolveCarouselImageUrls(IMAGES, "d1", { warn });
    assert.equal(warns.length, 1, "com a capa presente ou o flag desligado não há aviso");
  });

  it("TikTok avisa igual", () => {
    const warns: string[] = [];
    const r = resolveTikTokCarouselImages(IMAGES, "d1", { swipeCover: true, warn: (m) => warns.push(m) });
    assert.ok(r.ok);
    assert.equal(warns.length, 1);
    resolveTikTokCarouselImages(WITH_SWIPE, "d1", { swipeCover: true, warn: (m) => warns.push(m) });
    assert.equal(warns.length, 1);
  });

  it("regressão #15086: carrossel incompleto (cai na imagem única / TikTok pulado) não avisa capa sem seta", () => {
    const warns: string[] = [];
    const warn = (m: string) => warns.push(m);
    const { d1_carousel_p2: _p2, ...semP2 } = IMAGES;
    assert.equal(resolveCarouselImageUrls(semP2, "d1", { swipeCover: true, warn }), null);
    const r = resolveTikTokCarouselImages(semP2, "d1", { swipeCover: true, warn });
    assert.equal(r.ok, false);
    const { carousel_cta_tiktok: _cta, ...semCtaTikTok } = IMAGES;
    assert.equal(resolveTikTokCarouselImages(semCtaTikTok, "d1", { swipeCover: true, warn }).ok, false);
    assert.deepEqual(warns, [], "sem carrossel não há capa sem seta a avisar");
  });

  it("o aviso default vai ao stderr (console.warn), sem precisar mudar os publicadores", () => {
    const orig = console.warn;
    const seen: string[] = [];
    console.warn = (m: string) => seen.push(m);
    try {
      resolveCarouselImageUrls(IMAGES, "d1", { swipeCover: true });
    } finally {
      console.warn = orig;
    }
    assert.equal(seen.length, 1);
  });
});

function editionDir(): { root: string; dir: string } {
  const root = mkdtempSync(join(tmpdir(), "swipe-15052-"));
  const dir = join(root, "2612", "261208");
  mkdirSync(join(dir, "_internal"), { recursive: true });
  writeFileSync(join(dir, "_internal", "01-approved-capped.json"), JSON.stringify({ highlights: [{}, {}, {}] }));
  return { root, dir };
}

const stub = { uploadToCloudflare: async (_p: string, key: string) => `https://x/${key}` };
const STALE = { file_id: "old", url: "https://x/old-cover", mime_type: "image/jpeg", filename: "04-d1-carousel-cover-4x5.jpg" };

describe("#15052 item 2: capa do carrossel fora do cache com o flag desligado ou sem a cópia", () => {
  it("chave diária casa; a capa do 4º post (um_carousel_cover) não", () => {
    assert.equal(isDailySwipeCoverKey("d1_carousel_cover"), true);
    assert.equal(isDailySwipeCoverKey("d3_carousel_cover"), true);
    assert.equal(isDailySwipeCoverKey("um_carousel_cover"), false);
    assert.equal(isDailySwipeCoverKey("d1_4x5"), false);
  });

  it("regressão: flag desligado e cópia apagada → URL velha sai do cache, sem o aviso do #5085", async () => {
    const { root, dir } = editionDir();
    try {
      writeFileSync(join(dir, "06-public-images.json"), JSON.stringify({ images: { d1_carousel_cover: STALE } }));
      const out = await uploadPublicImages({ editionDir: dir, mode: "social", uploaders: stub, swipeIndicator: false });
      assert.equal(out.images.d1_carousel_cover, undefined);
      assert.ok(!out.warnings.some((w) => w.includes("d1_carousel_cover")), out.warnings.join("\n"));
      const disk = JSON.parse(readFileSync(join(dir, "06-public-images.json"), "utf8")).images;
      assert.equal(disk.d1_carousel_cover, undefined);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("flag desligado com a cópia ainda no disco (rm falhou) → não sobe nem fica no cache", async () => {
    const { root, dir } = editionDir();
    try {
      writeFileSync(join(dir, "06-public-images.json"), JSON.stringify({ images: { d1_carousel_cover: STALE } }));
      writeFileSync(join(dir, "04-d1-carousel-cover-4x5.jpg"), "capa-velha");
      const uploaded: string[] = [];
      const out = await uploadPublicImages({
        editionDir: dir,
        mode: "social",
        swipeIndicator: false,
        uploaders: { uploadToCloudflare: async (_p: string, key: string) => (uploaded.push(key), `https://x/${key}`) },
      });
      assert.equal(out.images.d1_carousel_cover, undefined);
      assert.ok(!uploaded.some((k) => k.includes("carousel-cover")), uploaded.join(","));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("flag ligado e cópia presente → sobe; ligado sem a cópia → sai do cache", async () => {
    const { root, dir } = editionDir();
    try {
      writeFileSync(join(dir, "04-d1-carousel-cover-4x5.jpg"), "capa-nova");
      writeFileSync(join(dir, "06-public-images.json"), JSON.stringify({ images: { d2_carousel_cover: STALE } }));
      const out = await uploadPublicImages({ editionDir: dir, mode: "social", uploaders: stub, swipeIndicator: true });
      assert.ok(out.images.d1_carousel_cover?.url, "capa presente devia subir");
      assert.equal(out.images.d2_carousel_cover, undefined, "capa sem arquivo não pode ficar com a URL velha");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("#15052 item 3: apagar a cópia velha não aborta o card", () => {
  it("EPERM/EBUSY vira aviso e devolve false; sucesso devolve true", () => {
    const warns: string[] = [];
    const busy = () => {
      throw Object.assign(new Error("busy"), { code: "EBUSY" });
    };
    assert.equal(removeStaleCarouselCover("/x/04-d1-carousel-cover-4x5.jpg", busy, (m) => warns.push(m)), false);
    assert.match(warns[0], /EBUSY/);
    assert.equal(removeStaleCarouselCover("/x/y.jpg", () => {}, (m) => warns.push(m)), true);
    assert.equal(warns.length, 1);
  });
});

describe("#15052 item 4: card sob demanda sem a seta no semanal vai ao run-log", () => {
  it("resolveWeeklyImageUrls devolve swipeFallbacks e o chamador loga como warn", () => {
    const src = readFileSync(resolve(ROOT, "scripts/publish-weekly-social.ts"), "utf8");
    assert.match(src, /swipeFallbacks\.push\(msg\)/);
    assert.match(src, /resolvedImages\.swipeFallbacks\?\.length[\s\S]{0,200}logEvent\(/);
    assert.match(src, /level: "warn"/);
  });
});

describe("#15052 item 5: prévia da Etapa 4 com a capa do carrossel", () => {
  it("flag ligado → capa d{N}_carousel_cover; desligado → d{N}_4x5; ligado sem a capa → cai no 4x5", () => {
    const map = WITH_SWIPE as unknown as Parameters<typeof buildCarouselImages>[1];
    assert.equal(buildCarouselImages("d1", map, true)?.[0].url, "https://img/d1-carousel-cover.jpg");
    assert.equal(buildCarouselImages("d1", map, false)?.[0].url, "https://img/d1-4x5.jpg");
    const semCapa = IMAGES as unknown as Parameters<typeof buildCarouselImages>[1];
    assert.equal(buildCarouselImages("d1", semCapa, true)?.[0].url, "https://img/d1-4x5.jpg");
  });
});

describe("#15052 item 6: gen-social-card-4x5 lista a capa do carrossel no JSON", () => {
  it("carousel_covers só aparece quando houve capa", () => {
    assert.deepEqual(buildGenSocialCardOutput(["/e/04-d1-4x5.jpg"], ["/e/04-d1-carousel-cover-4x5.jpg"], null), {
      generated: ["/e/04-d1-4x5.jpg"],
      count: 1,
      carousel_covers: ["/e/04-d1-carousel-cover-4x5.jpg"],
    });
    assert.deepEqual(buildGenSocialCardOutput(["/e/04-d1-4x5.jpg"], [], null), { generated: ["/e/04-d1-4x5.jpg"], count: 1 });
  });
});
