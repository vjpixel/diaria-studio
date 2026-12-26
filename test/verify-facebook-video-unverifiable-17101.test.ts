/**
 * #17101: vídeo do Facebook vencido cuja resposta não traz `published` não
 * pode ser tratado como não publicado. Formato de `status.publishing_phase`
 * conforme o guia de Reels:
 * https://developers.facebook.com/docs/video-api/guides/reels-publishing/
 */
import { describe, it, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { fetchVideoState, reconcilePost } from "../scripts/verify-facebook-posts.ts";
import type { PostEntry } from "../scripts/lib/social-published-store.ts";

const now = new Date("2026-12-26T12:00:00Z");
const past = Math.floor(now.getTime() / 1000) - 3600;
const entry = { platform: "facebook", destaque: "d1", status: "scheduled", fb_post_id: "v1", url: null, media_format: "video" } as unknown as PostEntry;

function mockStatus(t: TestContext, status: unknown, first: Record<string, unknown> = { id: "v1" }) {
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request) => {
    const fields = new URL(String(url)).searchParams.get("fields");
    if (fields === "published,scheduled_publish_time") return new Response(JSON.stringify(first));
    if (fields === "status") return new Response(JSON.stringify({ status, id: "v1" }));
    return new Response(JSON.stringify({ error: { code: 100, message: "nonexisting field" } }), { status: 400 });
  });
}

describe("#17101: vídeo sem campo published", () => {
  it("sem publish_status: status preservado, anotado como inconclusivo", async (t) => {
    mockStatus(t, { video_status: "ready", publishing_phase: { status: "not_started" } });
    const state = await fetchVideoState("v1", "tok", "v25.0");
    assert.equal(state.unverifiable, true);
    for (const graph of [state, { ...state, scheduled_publish_time: past }]) {
      const next = reconcilePost(entry, graph, now);
      assert.equal(next.status, "scheduled");
      assert.match(String(next.verification_note), /^read_error_inconclusive_/);
    }
  });

  it("publish_status published: vira published", async (t) => {
    mockStatus(t, { publishing_phase: { status: "complete", publish_status: "published" } });
    assert.equal(reconcilePost(entry, await fetchVideoState("v1", "tok", "v25.0"), now).status, "published");
  });

  it("publish_status scheduled com publish_time no futuro: continua scheduled", async (t) => {
    mockStatus(t, { publishing_phase: { publish_status: "scheduled", publish_time: past + 7200 } });
    const state = await fetchVideoState("v1", "tok", "v25.0");
    assert.equal(state.scheduled_publish_time, past + 7200);
    assert.deepEqual(reconcilePost(entry, state, now), entry);
  });

  it("published false explícito segue como não confirmado", async (t) => {
    mockStatus(t, {}, { published: false, scheduled_publish_time: past });
    assert.equal(reconcilePost(entry, await fetchVideoState("v1", "tok", "v25.0"), now).status, "send_unknown");
  });
});
