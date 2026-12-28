/**
 * #17101: vídeo do Facebook vencido cuja resposta não traz `published` não
 * pode ser tratado como não publicado. Formato de `status.publishing_phase`
 * conforme o guia de Reels:
 * https://developers.facebook.com/docs/video-api/guides/reels-publishing/
 */
import { describe, it, type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  facebookVerifyWarnings,
  fetchVideoState,
  reconcilePost,
  verifyPublished,
} from "../scripts/verify-facebook-posts.ts";
import { reconcileFbVideo } from "../scripts/verify-stage-4-dispatch.ts";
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

  const failed = { publishing_phase: { status: "error", publish_status: "error", error: { message: "Resolution too low." } } };

  it("#17165: publish_status error reprova no stage-4 com o motivo da API", async (t) => {
    mockStatus(t, failed);
    const result = reconcileFbVideo(entry, await fetchVideoState("v1", "tok", "v25.0"), now);
    assert.equal(result.verified, false);
    assert.equal(result.unverifiable, undefined);
    assert.equal(result.reason, "facebook_publish_error: Resolution too low.");
  });

  it("#17165: reconcilePost grava o motivo, antes ou depois do horário", async (t) => {
    mockStatus(t, failed);
    const state = await fetchVideoState("v1", "tok", "v25.0");
    for (const graph of [state, { ...state, scheduled_publish_time: past + 7200 }]) {
      const next = reconcilePost(entry, graph, now);
      assert.equal(next.status, "send_unknown");
      assert.equal(next.failure_reason, "publish_error_by_graph: Resolution too low.");
      assert.match(facebookVerifyWarnings([next])[0], /Resolution too low/);
    }
    assert.equal(reconcilePost({ ...entry, status: "failed" }, state, now).status, "failed");
  });

  it("#17165: motivo novo em entry já send_unknown conta como mudança (é persistido)", async (t) => {
    mockStatus(t, { publishing_phase: { publish_status: "error" } });
    const stale = { ...entry, status: "send_unknown", failure_reason: "not_confirmed_by_graph: antigo" } as PostEntry;
    const { updated, changes } = await verifyPublished({ posts: [stale] }, "tok", "v25.0", (id, tok, v) => fetchVideoState(id, tok, v), now);
    assert.equal(changes, 1);
    assert.equal(updated.posts[0].failure_reason, "publish_error_by_graph: a Graph não informou o motivo");
  });

  // `processing_phase.error` é o exemplo do guia; o formato de `uploading_phase.errors` não é documentado.
  it("#17174: erro em processing_phase ou uploading_phase também é lido", async (t) => {
    const why = "Resolution too low.";
    for (const status of [
      { processing_phase: { status: "not_started", error: { message: why } }, publishing_phase: { status: "not_started" } },
      { uploading_phase: { status: "in_progress", errors: [{ message: why }] } },
      { uploading_phase: { errors: { message: why } } },
      { processing_phase: { error: { message: why } }, publishing_phase: { publish_status: "error" } },
    ]) {
      mockStatus(t, status);
      const state = await fetchVideoState("v1", "tok", "v25.0");
      assert.equal(state.publish_error, why, JSON.stringify(status));
      assert.equal(state.unverifiable, undefined);
      t.mock.restoreAll();
    }
    mockStatus(t, { processing_phase: { error: { message: why } }, publishing_phase: { publish_status: "published" } });
    assert.equal((await fetchVideoState("v1", "tok", "v25.0")).publish_error, undefined);
  });

  it("#17174: leitura inconclusiva não esconde o erro já informado", () => {
    const [warning] = facebookVerifyWarnings([
      { ...entry, status: "send_unknown", failure_reason: "publish_error_by_graph: Resolution too low.", verification_note: "graph_api_error: timeout" } as PostEntry,
    ]);
    assert.match(warning, /timeout/);
    assert.match(warning, /Resolution too low/);
  });
});
