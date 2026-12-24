/**
 * #16582: a peça aprovada do teste de formatos (#16273) também vai às outras
 * redes, e o registro diz qual carrossel saiu em cada uma.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveNarrativeVideo, resolveSocialCarousel, type NarrativeManifestEntry } from "../scripts/lib/narrative-carousel.ts";
import { resolveTwitterImages } from "../scripts/prep-twitter-posts.ts";
import { facebookOutcomeEntry, planFacebookRepost } from "../scripts/publish-facebook.ts";
import { buildTikTokEntry } from "../scripts/append-tiktok-published.ts";
import { prepTikTokPosts } from "../scripts/prep-tiktok-posts.ts";
import { fbRepostMedia } from "../scripts/reschedule-edition-destaque.ts";
import { executeDestaqueReschedule, type RescheduleDeps } from "../scripts/lib/edition-destaque-reschedule.ts";
import { appendSocialPosts, keepSentCarouselFormat, type PostEntry } from "../scripts/lib/social-published-store.ts";

const URL_D1 = "https://example.com/noticia-1";
const URL_D2 = "https://example.com/noticia-2";
const stills = (d: string) => [1, 2, 3, 4, 5, 6].map((n) => `https://cdn.example/${d}-${n}.jpg`);

const desenho: NarrativeManifestEntry = {
  source_url: URL_D1,
  media: stills("d1").map((url) => ({ type: "image", url })),
  stills: stills("d1"),
};
const video: NarrativeManifestEntry = {
  source_url: URL_D2,
  media: stills("d2").map((url) => ({ type: "image", url })),
  stills: stills("d2"),
  video: { url: "https://cdn.example/d2.mp4", cover: "https://cdn.example/d2-1.jpg" },
};

function edition(t: { after: (fn: () => void) => void }, manifest: NarrativeManifestEntry[]): string {
  const dir = mkdtempSync(join(tmpdir(), "narrativa-social-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "_internal"));
  writeFileSync(join(dir, "_internal", "01-approved.json"), JSON.stringify({ highlights: [{ url: URL_D1 }, { url: URL_D2 }] }));
  writeFileSync(join(dir, "_internal", "carrossel-narrativo.json"), JSON.stringify(manifest));
  return dir;
}

describe("#16582 peça aprovada nas outras redes", () => {
  const normal = ["https://cdn.example/n1.jpg", "https://cdn.example/n2.jpg"];

  it("ilustrado vence o carrossel de sempre; vídeo e destaque sem peça ficam com o de sempre", (t) => {
    const dir = edition(t, [desenho, video]);
    // O último slide é o CTA da rede, não o convite do Instagram pintado na peça.
    assert.deepEqual(resolveSocialCarousel(dir, "d1", normal), { urls: [...stills("d1").slice(0, -1), normal[1]], format: "desenho" });
    assert.deepEqual(resolveSocialCarousel(dir, "d2", normal), { urls: normal, format: "atual" });
    assert.deepEqual(resolveSocialCarousel(dir, "d3", null), { urls: null, format: null });
    assert.equal(resolveNarrativeVideo(dir, "d1"), null);
    assert.equal(resolveNarrativeVideo(dir, "d2")?.url, video.video!.url);
  });

  it("X: ilustrado leva as 4 primeiras pinturas; vídeo leva o arquivo com a reserva parada", (t) => {
    const dir = edition(t, [desenho, video]);
    const d1 = resolveTwitterImages(dir, "d1", "261225");
    assert.equal(d1.carouselFormat, "desenho");
    assert.deepEqual(d1.images.map((i) => i.url), stills("d1").slice(0, 4));
    assert.equal(d1.video, undefined);
    const d2 = resolveTwitterImages(dir, "d2", "261225");
    assert.equal(d2.carouselFormat, "video");
    assert.deepEqual(d2.video, video.video);
    assert.deepEqual(d2.images.map((i) => i.url), stills("d2").slice(0, 4));
  });

  it("Facebook: registro grava o formato e o --reschedule não troca o ilustrado pelo de sempre", (t) => {
    const entry = facebookOutcomeEntry(
      { kind: "created", result: { id: "1" } } as Parameters<typeof facebookOutcomeEntry>[0],
      { pageId: "p", pageSlug: "diaria", destaque: "d1", scheduledAt: null, format: "carousel", carouselFormat: "desenho" },
    );
    assert.equal(entry.carousel_format, "desenho");
    const existing: PostEntry = { ...entry, media_format: "carousel" };
    assert.deepEqual(planFacebookRepost(existing, edition(t, [desenho]), {}), { format: "carousel", urls: stills("d1"), carouselFormat: "desenho" });
    assert.ok("error" in planFacebookRepost(existing, edition(t, []), {}), "sem o manifesto, o original é mantido");
  });

  it("append: aceita o formato e recusa valor desconhecido", () => {
    const base = { destaque: "d2", status: "scheduled", "buffer-post-id": "abc" };
    const ok = buildTikTokEntry({ ...base, "carousel-format": "video_parado" });
    assert.equal(ok.ok && ok.entry.carousel_format, "video_parado");
    assert.equal(buildTikTokEntry({ ...base, "carousel-format": "reels" }).ok, false);
  });

  const entry: PostEntry = {
    platform: "facebook", page: "diaria", destaque: "d1", status: "scheduled", url: null, fb_post_id: "old",
    scheduled_at: "2026-12-25T12:00:00-03:00", media_format: "carousel", carousel_format: "desenho",
  };

  it("reschedule do destaque: o último slide é o convite do Facebook, no comum e no ilustrado (#16031)", (t) => {
    const keys = ["4x5", "carousel_p1", "carousel_p2", "carousel_p3", "carousel_cta"];
    const images = {
      ...Object.fromEntries(keys.map((k) => [`d1_${k}`, { url: `https://cdn.example/${k}.jpg` }])),
      carousel_cta_facebook: { url: "https://cdn.example/fb.jpg" },
    };
    for (const [manifest, carousel_format] of [[[desenho], "desenho"], [[], "atual"]] as const) {
      const dir = edition(t, [...manifest]);
      writeFileSync(join(dir, "06-public-images.json"), JSON.stringify({ images }));
      const media = fbRepostMedia(dir, { ...entry, carousel_format });
      assert.equal(media.format === "carousel" && media.urls.at(-1), "https://cdn.example/fb.jpg", carousel_format);
    }
  });

  it("reschedule do destaque: recria o ilustrado; sem o manifesto, falha antes de qualquer escrita", async (t) => {
    assert.deepEqual(fbRepostMedia(edition(t, [desenho]), entry), { format: "carousel", urls: stills("d1") });

    const dir = edition(t, []);
    const calls: string[] = [];
    const deps = {
      listQueue: async () => [{ key: "queue:li", text: "t" }],
      enqueue: async () => (calls.push("enqueue"), { key: "n" }),
      fbMessage: async () => "legenda",
      fbMedia: (e: PostEntry) => fbRepostMedia(dir, e),
      fbPublish: async () => (calls.push("fbPublish"), { kind: "failed", reason: "x" }),
      fbDelete: async () => void calls.push("fbDelete"),
      record: () => void calls.push("record"),
    } as unknown as RescheduleDeps;
    const newAt = "2026-12-25T15:00:00-03:00";
    const li: PostEntry = { platform: "linkedin", destaque: "d1", status: "scheduled", url: null, scheduled_at: entry.scheduled_at, worker_queue_key: "queue:li" };
    await assert.rejects(executeDestaqueReschedule([{ entry: li, newAt }, { entry, newAt }], deps), /carrossel_ilustrado_ausente[\s\S]*Nada foi alterado/);
    assert.deepEqual(calls, []);
  });

  for (const [nome, manifest, d] of [["ilustrado", desenho, "d1"], ["vídeo", video, "d2"]] as const) {
    it(`TikTok sem carousel_cta_tiktok pula o destaque com ${nome} (#13709)`, (t) => {
      const dir = edition(t, [manifest]);
      writeFileSync(join(dir, "03-social.md"), `# Social\n\n## ${d}\n\nTexto do destaque.\n`);
      const images = Object.fromEntries(
        ["4x5", "carousel_p1", "carousel_p2", "carousel_p3", "carousel_cta"].map((k) => [`${d}_${k}`, { url: `https://cdn.example/${k}.jpg` }]),
      );
      const file = join(dir, "06-public-images.json");
      const run = () =>
        prepTikTokPosts(dir, {
          editionDate: "261225",
          now: Date.parse("2026-12-25T06:00:00-03:00"),
          logRoot: dir,
        });
      writeFileSync(file, JSON.stringify({ images }));
      const sem = run();
      assert.deepEqual(sem.posts, []);
      assert.match(sem.skipped[0].reason, /carousel_cta_tiktok/);
      writeFileSync(file, JSON.stringify({ images: { ...images, carousel_cta_tiktok: { url: "https://cdn.example/tt.jpg" } } }));
      assert.equal(run().posts[0].images.at(-1)?.url, "https://cdn.example/tt.jpg");
    });
  }

  it("regravação de send_unknown sem --carousel-format mantém o formato", (t) => {
    const path = join(edition(t, []), "_internal", "06-social-published.json");
    const base: PostEntry = { platform: "tiktok", destaque: "d1", url: null, status: "send_unknown", scheduled_at: null };
    appendSocialPosts(path, [{ ...base, carousel_format: "desenho" }]);
    assert.equal(keepSentCarouselFormat(path, { ...base, status: "scheduled" }).carousel_format, "desenho");
    assert.equal(keepSentCarouselFormat(path, { ...base, status: "scheduled", carousel_format: "video_parado" }).carousel_format, "video_parado");
    assert.equal(keepSentCarouselFormat(path, { ...base, destaque: "d2", status: "scheduled" }).carousel_format, undefined);
  });
});
