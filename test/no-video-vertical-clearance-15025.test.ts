/**
 * #15025: edição marcada sem vídeo (`_internal/no-video.json`, #11125) não tem
 * vertical, então o desvio do #12748 (post a menos de 2 h do vertical das
 * 12:00 cede) não se aplica.
 *
 * Regressão: na edição 261208, marcada sem vídeo, o D2 saiu das 12:00 para as
 * 14:00 no X, no TikTok e nas outras 4 redes, citando colisão com um vertical
 * que não existia naquele dia.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeScheduledAt } from "../scripts/compute-social-schedule.ts";
import { clearedDailyPostTimes, tiktokVerticalTime } from "../scripts/lib/diaria/vertical-social-clearance.ts";
import { markNoVideo } from "../scripts/lib/diaria/d1-no-video.ts";
import { loadUseMelhorPostConfigState, useMelhorPostConfigState } from "../scripts/lib/use-melhor-post.ts";
import { prepTikTokPosts } from "../scripts/prep-tiktok-posts.ts";

process.env.DIARIA_QUIET_SCHEDULE_LOG = "1";

const ROOT = join(import.meta.dirname, "..");
const REAL_CONFIG = JSON.parse(readFileSync(join(ROOT, "platform.config.json"), "utf8"));
const brt = (iso: string) => new Date(Date.parse(iso) - 3 * 3_600_000).toISOString().slice(11, 16);

/** Grade fixa (sem rotação) com o D2 12:15 e o vertical fixo 12:00 nas contas do Stage 5. */
function syntheticConfig(useMelhorTime = "07:45") {
  return {
    publishing: {
      social: {
        timezone: "America/Sao_Paulo",
        use_melhor_time: useMelhorTime,
        fallback_schedule: { d1_time: "09:45", d2_time: "12:15", d3_time: "17:15", day_offset: 0 },
      },
      shorts: {
        facebook_pages: ["diaria", "vjpixel"],
        instagram: true,
        instagram_author_page: null,
        instagram_collaborators: ["vjpixel"],
        x: true,
        schedule: {
          rotation_times: ["06:30", "08:00", "12:00"],
          rotation_start: "2026-10-26",
          rotation_end: "2026-11-06",
          default_time: "12:00",
          by_destination: { youtube_shorts: "06:30" },
        },
      },
    },
  };
}

const PLATFORMS = ["linkedin", "facebook", "instagram", "threads", "twitter", "tiktok"] as const;

describe("edição sem vídeo não desvia do vertical (#15025)", () => {
  it("computeScheduledAt: com vídeo o D2 12:15 vai para 14:00; com noVideo fica 12:15 nas 6 redes", () => {
    const cfg = syntheticConfig() as any;
    for (const platform of PLATFORMS) {
      const base = { config: cfg, editionDate: "261123", destaque: "d2" as const, platform, disablePastSlotShift: true };
      assert.equal(brt(computeScheduledAt(base)), "14:00", `${platform} com vídeo`);
      assert.equal(brt(computeScheduledAt({ ...base, noVideo: true })), "12:15", `${platform} sem vídeo`);
      assert.equal(brt(computeScheduledAt({ ...base, noVideo: false })), "14:00", `${platform} noVideo:false`);
    }
  });

  it("clearedDailyPostTimes e tiktokVerticalTime: noVideo = sem vertical", () => {
    const cfg = syntheticConfig();
    const date = { year: 2026, month: 11, day: 23 };
    assert.equal(clearedDailyPostTimes(cfg, date, "261123")?.d2.time, "14:00");
    assert.equal(clearedDailyPostTimes(cfg, date, "261123", { noVideo: true }), null);
    assert.equal(tiktokVerticalTime(REAL_CONFIG, "270115"), "12:00");
    assert.equal(tiktokVerticalTime(REAL_CONFIG, "270115", { noVideo: true }), null);
  });

  it("superfície do Use Melhor: o horário exibido também não desvia sem vídeo", () => {
    const cfg = syntheticConfig("11:30");
    assert.notEqual(useMelhorPostConfigState(cfg, "261123").time, "11:30", "com vídeo o 11:30 cede ao vertical das 12:00");
    assert.equal(useMelhorPostConfigState(cfg, "261123", undefined, true).time, "11:30");

    // O loader lê o marcador em {rootDir}/data/editions/{AAMM}/{AAMMDD}.
    const root = mkdtempSync(join(tmpdir(), "no-video-15025-"));
    writeFileSync(join(root, "platform.config.json"), JSON.stringify(cfg), "utf8");
    assert.notEqual(loadUseMelhorPostConfigState(root, "261123").time, "11:30");
    markNoVideo(join(root, "data", "editions", "2611", "261123"), "teste #15025");
    assert.equal(loadUseMelhorPostConfigState(root, "261123").time, "11:30");
  });

  it("REGRESSÃO prepTikTokPosts: com no-video.json o D2 do TikTok fica no horário da grade", () => {
    const EDITION = "270115";
    const NOW = Date.parse("2027-01-14T20:00:00-03:00");
    const SOCIAL_MD = "# Social\n\n## d1\nTexto do D1.\n\n## d2\nTexto do D2.\n\n## d3\nTexto do D3.\n";
    const images: Record<string, { url: string }> = { carousel_cta_tiktok: { url: "https://img.example/cta.jpg" } };
    for (const d of ["d1", "d2", "d3"]) {
      images[`${d}_4x5`] = { url: `https://img.example/${d}_4x5.jpg` };
      for (const s of ["p1", "p2", "p3", "cta"]) images[`${d}_carousel_${s}`] = { url: `https://img.example/${d}_${s}.jpg` };
    }
    const make = () => {
      const dir = join(mkdtempSync(join(tmpdir(), "no-video-15025-tt-")), EDITION);
      mkdirSync(join(dir, "_internal"), { recursive: true });
      writeFileSync(join(dir, "03-social.md"), SOCIAL_MD, "utf8");
      writeFileSync(join(dir, "06-public-images.json"), JSON.stringify({ images }), "utf8");
      return dir;
    };
    const grid = computeScheduledAt({ config: REAL_CONFIG, editionDate: EDITION, destaque: "d2", platform: "tiktok", now: NOW, noVideo: true });

    const withVideo = prepTikTokPosts(make(), { now: NOW, config: REAL_CONFIG });
    const d2WithVideo = withVideo.posts.find((p) => p.destaque === "d2");
    assert.ok(d2WithVideo);
    assert.notEqual(d2WithVideo.dueAt, grid, "com vídeo o D2 cede ao vertical (sanidade do cenário)");

    const dir = make();
    markNoVideo(dir, "teste #15025");
    const noVideo = prepTikTokPosts(dir, { now: NOW, config: REAL_CONFIG });
    const d2 = noVideo.posts.find((p) => p.destaque === "d2");
    assert.ok(d2);
    assert.equal(d2.dueAt, grid);
    assert.ok(!noVideo.notes?.some((n) => n.includes("tiktok/d2")), JSON.stringify(noVideo.notes));
  });
});
