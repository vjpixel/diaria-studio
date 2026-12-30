/**
 * #17897: `published_at` de vídeo agendado é a hora da publicação, não a do
 * envio. Valores reais da Graph registrados na issue #17897 (261229, D2, vídeo
 * 2364021684347829): `status.publishing_phase.publish_time` =
 * 2026-12-29T15:00:04+0000; `created_time` do nó de vídeo (envio) =
 * 2026-12-29T02:30:05+0000.
 */
import { describe, it, type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  FB_VIDEO_NO_PUBLISH_TIME_NOTE,
  fetchVideoState,
  reconcilePost,
  verifyPublished,
} from "../scripts/verify-facebook-posts.ts";
import type { PostEntry } from "../scripts/lib/social-published-store.ts";

const ID = "2364021684347829";
const UPLOADED = "2026-12-29T02:30:05+0000";
const PUBLISHED = "2026-12-29T15:00:04+0000";
const now = new Date("2026-12-29T18:00:00Z");
const entry = {
  platform: "facebook", destaque: "d2", status: "scheduled", fb_post_id: ID, url: null,
  media_format: "video", scheduled_at: "2026-12-29T12:00:00-03:00",
} as unknown as PostEntry;

function mockVideo(t: TestContext, node: Record<string, unknown>, status: unknown) {
  const asked: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request) => {
    const fields = new URL(String(url)).searchParams.get("fields") ?? "";
    asked.push(fields);
    if (fields === "published,scheduled_publish_time") return new Response(JSON.stringify({ id: ID, ...node }));
    if (fields === "status") return new Response(JSON.stringify({ id: ID, status }));
    if (fields === "created_time") return new Response(JSON.stringify({ id: ID, created_time: UPLOADED }));
    return new Response(JSON.stringify({ id: ID, permalink_url: "/reel/1" }));
  });
  return asked;
}

async function reconciled() {
  const { updated } = await verifyPublished({ posts: [entry] }, "tok", "v25.0", (id, tok, v) => fetchVideoState(id, tok, v), now);
  return updated.posts[0];
}

describe("#17897: published_at de vídeo do Facebook", () => {
  for (const [nome, node] of [["com `published`", { published: true }], ["sem `published`", {}]] as const) {
    it(`${nome}: usa publishing_phase.publish_time`, async (t) => {
      const asked = mockVideo(t, node, { publishing_phase: { publish_status: "published", publish_time: PUBLISHED } });
      const post = await reconciled();
      assert.equal(post.status, "published");
      assert.equal(post.published_at, PUBLISHED);
      assert.equal(post.verification_note, undefined);
      assert.equal(asked.filter((f) => f === "status").length, 1);
      assert.equal(asked.includes("created_time"), false);
    });
  }

  it("publish_time unix vira ISO", async (t) => {
    mockVideo(t, { published: true }, { publishing_phase: { publish_time: Date.parse(PUBLISHED) / 1000 } });
    assert.equal((await reconciled()).published_at, "2026-12-29T15:00:04.000Z");
  });

  it("sem publish_time: publicado, published_at vazio e nota", async (t) => {
    mockVideo(t, { published: true }, { video_status: "ready" });
    const post = await reconciled();
    assert.equal(post.status, "published");
    assert.equal(post.published_at, undefined);
    assert.equal(post.verification_note, FB_VIDEO_NO_PUBLISH_TIME_NOTE);
  });

  it("post de imagem/carrossel segue com o created_time do post", () => {
    const post = reconcilePost({ ...entry, media_format: undefined } as PostEntry, { is_published: true, created_time: PUBLISHED }, now);
    assert.equal(post.published_at, PUBLISHED);
  });
});
