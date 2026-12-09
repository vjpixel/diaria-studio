/**
 * test/carousel-swipe-cover-upload-stale-15123.test.ts (#15123, regressão #633)
 *
 * A capa do carrossel com o indicador de deslize (`d{N}_carousel_cover`,
 * `04-d{N}-carousel-cover-4x5.jpg`, #14893) é o que os canais em carrossel
 * publicam com o flag ligado. `carousel-upload-stale` cruzava só a capa base
 * (`d{N}_4x5`) e os 4 slides: capa com seta regerada e não re-subida passava
 * verde e o carrossel saía com a capa velha.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CAROUSEL_SLIDE_SLOTS, carouselSlideFilename } from "../scripts/lib/daily-carousel-card.ts";
import { carouselSwipeCoverFilename } from "../scripts/lib/social-card-4x5.ts";
import { checkCarouselUploadStale } from "../scripts/lib/invariant-checks/stage-4.ts";
import { md5OfFile } from "../scripts/lib/shared/file-md5.ts";

function makeEditionComD1(): string {
  const dir = mkdtempSync(join(tmpdir(), "diaria-swipe-stale-"));
  mkdirSync(join(dir, "_internal"), { recursive: true });
  writeFileSync(
    join(dir, "_internal", "01-approved-capped.json"),
    JSON.stringify({ highlights: [{}, {}, {}] }),
  );
  for (const slot of CAROUSEL_SLIDE_SLOTS) {
    writeFileSync(join(dir, carouselSlideFilename("d1", slot)), Buffer.from(`slide-${slot}`));
  }
  writeFileSync(join(dir, "04-d1-4x5.jpg"), Buffer.from("capa"));
  return dir;
}

function writeImages(dir: string, files: Record<string, string>): void {
  const images = Object.fromEntries(
    Object.entries(files).map(([key, file]) => [
      key,
      { url: `https://kv.example/${key}.jpg`, md5: md5OfFile(join(dir, file)) },
    ]),
  );
  writeFileSync(join(dir, "06-public-images.json"), JSON.stringify({ images }));
}

function paresBase(): Record<string, string> {
  return {
    d1_4x5: "04-d1-4x5.jpg",
    ...Object.fromEntries(CAROUSEL_SLIDE_SLOTS.map((slot) => [`d1_carousel_${slot}`, carouselSlideFilename("d1", slot)])),
  };
}

describe("carousel-upload-stale cobre a capa com o indicador de deslize (#15123)", () => {
  it("ERROR quando a capa com seta foi regerada depois do upload", () => {
    const dir = makeEditionComD1();
    try {
      const swipe = carouselSwipeCoverFilename("d1");
      writeFileSync(join(dir, swipe), Buffer.from("capa-com-seta"));
      writeImages(dir, { ...paresBase(), d1_carousel_cover: swipe });

      writeFileSync(join(dir, swipe), Buffer.from("capa-com-seta-regerada"));

      const violations = checkCarouselUploadStale(dir);
      assert.equal(violations.length, 1, JSON.stringify(violations));
      assert.equal(violations[0].rule, "carousel-upload-stale");
      assert.equal(violations[0].severity, "error");
      assert.match(violations[0].message, /d1_carousel_cover/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("limpo quando a capa com seta bate com o md5 gravado", () => {
    const dir = makeEditionComD1();
    try {
      const swipe = carouselSwipeCoverFilename("d1");
      writeFileSync(join(dir, swipe), Buffer.from("capa-com-seta"));
      writeImages(dir, { ...paresBase(), d1_carousel_cover: swipe });
      assert.deepEqual(checkCarouselUploadStale(dir), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sem entry da capa com seta (flag desligado) não acusa nada", () => {
    const dir = makeEditionComD1();
    try {
      writeFileSync(join(dir, carouselSwipeCoverFilename("d1")), Buffer.from("sobra-local"));
      writeImages(dir, paresBase());
      assert.deepEqual(checkCarouselUploadStale(dir), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
