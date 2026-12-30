/**
 * #16582: vídeo único no Facebook pela pipeline e medição por rede.
 * Formato da Graph: https://developers.facebook.com/docs/graph-api/reference/page/videos/
 * (file_url, description, published, scheduled_publish_time; resposta com `id`).
 * Leitura `?fields=status`: `{ status: { video_status, processing_phase } }`, com
 * `ready`/`processing`/`error`/`expired`:
 * https://developers.facebook.com/docs/video-api/guides/reels-publishing
 * https://developers.facebook.com/docs/graph-api/reference/video-status/
 */
import { describe, it, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { dispatchFacebookMedia, facebookOutcomeEntry, facebookVideoStateEntry, findExistingFacebookPost, pendingFacebookVideoWarning, rescheduleFacebookPosts } from "../scripts/publish-facebook.ts";
import { retractFacebookScheduledPost } from "../scripts/retract-social-destaque.ts";
import { fetchVideoState, reconcilePost } from "../scripts/verify-facebook-posts.ts";
import { findFacebookVideoPostId, measureFacebookPost } from "../scripts/lib/facebook-rotation-measure.ts";
import { executeDestaqueReschedule, type RescheduleDeps } from "../scripts/lib/edition-destaque-reschedule.ts";
import { appendSocialPosts, readSocialPublished, type PostEntry } from "../scripts/lib/social-published-store.ts";
import type { GraphDeps } from "../scripts/publish-shorts/facebook.ts";

const video = { url: "https://cdn.example/d1.mp4", cover: "https://cdn.example/capa.jpg", stills: ["https://cdn.example/1.jpg", "https://cdn.example/convite.jpg"] };
const normal = ["https://cdn.example/n1.jpg", "https://cdn.example/cta-fb.jpg"];

interface Call { method: string; url: string; form: Record<string, string> }
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** Troca o `fetch` global e devolve deps da Graph que usam o mesmo mock. */
function mockGraph(t: TestContext, route: (c: Call) => Response): { calls: Call[]; deps: GraphDeps } {
  const calls: Call[] = [];
  const impl = async (url: string | URL | Request, init: RequestInit = {}) => {
    const form: Record<string, string> = {};
    const body = init.body;
    if (body instanceof FormData || body instanceof URLSearchParams) for (const [k, v] of body.entries()) form[k] = String(v);
    const call = { method: init.method ?? "GET", url: String(url), form };
    calls.push(call);
    return route(call);
  };
  t.mock.method(globalThis, "fetch", impl);
  return { calls, deps: { fetch: impl as GraphDeps["fetch"], sleep: async () => {}, now: () => new Date("2026-12-25T12:00:00Z"), log: () => {} } };
}

const run = (deps: GraphDeps) =>
  dispatchFacebookMedia({
    pageId: "p", pageToken: "tok", apiVersion: "v25.0", caption: "legenda", scheduledAt: "2026-12-26T18:00:00-03:00",
    imagePath: "/inexistente.jpg", carouselImageUrls: normal, carouselFormat: "atual", video, label: "facebook/d1",
    sleep: async () => {}, deps,
  });

const carousel = (c: Call) => (c.url.endsWith("/photos") ? json({ id: `f${c.form.url?.slice(-5)}` }) : json({ id: "p_feed" }));

describe("#16582 vídeo único no Facebook", () => {
  it("agenda o vídeo por file_url e registra o id do vídeo", async (t) => {
    const { calls, deps } = mockGraph(t, (c) =>
      c.url.endsWith("/p/videos") ? json({ id: "v1" }) : c.url.includes("fields=status") ? json({ status: { video_status: "ready" } }) : json({ success: true, data: [] }),
    );
    const r = await run(deps);
    assert.equal(calls[0].url, "https://graph-video.facebook.com/v25.0/p/videos");
    assert.deepEqual(calls[0].form, {
      file_url: video.url, description: "legenda", published: "false", access_token: "tok",
      scheduled_publish_time: String(Date.parse("2026-12-26T18:00:00-03:00") / 1000),
    });
    const entry = facebookOutcomeEntry(r.outcome, { pageId: "p", pageSlug: "diaria", destaque: "d1", scheduledAt: "2026-12-26T18:00:00-03:00", format: r.format, carouselFormat: r.carouselFormat });
    assert.equal(entry.status, "scheduled");
    assert.equal(entry.fb_post_id, "v1");
    assert.equal(entry.media_format, "video");
    assert.equal(entry.carousel_format, "video");
  });

  it("recusa do envio: saem as pinturas paradas com o CTA da rede", async (t) => {
    const { calls, deps } = mockGraph(t, (c) => (c.url.endsWith("/videos") ? json({ error: { code: 100 } }, 400) : carousel(c)));
    const r = await run(deps);
    assert.equal(r.carouselFormat, "video_parado");
    assert.equal(r.format, "carousel");
    assert.equal(r.outcome.kind, "created");
    assert.deepEqual(calls.filter((c) => c.url.endsWith("/photos")).map((c) => c.form.url), [video.stills[0], normal[1]]);
  });

  it("5xx: send_unknown, um envio só e nada de reserva", async (t) => {
    const { calls, deps } = mockGraph(t, () => json({ error: {} }, 500));
    const r = await run(deps);
    assert.equal(r.outcome.kind, "send_unknown");
    assert.equal(r.carouselFormat, "video");
    assert.equal(calls.length, 1);
  });

  it("vídeo recusado no processamento é apagado antes da reserva; sem apagar, send_unknown", async (t) => {
    for (const [apaga, esperado] of [[true, "video_parado"], [false, "video"]] as const) {
      const { calls, deps } = mockGraph(t, (c) => {
        if (c.url.endsWith("/videos")) return json({ id: "v1" });
        if (c.url.includes("fields=status")) return json({ status: { video_status: "error" } });
        if (c.method === "DELETE") return apaga ? json({ success: true }) : json({ error: {} }, 500);
        return carousel(c);
      });
      const r = await run(deps);
      assert.equal(r.carouselFormat, esperado);
      assert.equal(r.outcome.kind, apaga ? "created" : "send_unknown");
      assert.equal(calls.some((c) => c.url.endsWith("/feed")), apaga);
      t.mock.restoreAll();
    }
  });

  const ctx = { pageId: "p", pageSlug: "diaria", destaque: "d1", scheduledAt: "2026-12-26T18:00:00-03:00" };
  const store = (t: TestContext) => {
    const dir = mkdtempSync(join(tmpdir(), "fbvideo-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    return join(dir, "06-social-published.json");
  };
  const recorded = (path: string, deps: GraphDeps) =>
    dispatchFacebookMedia({
      pageId: "p", pageToken: "tok", apiVersion: "v25.0", caption: "legenda", scheduledAt: ctx.scheduledAt,
      imagePath: "/inexistente.jpg", carouselImageUrls: normal, carouselFormat: "atual", video, label: "facebook/d1",
      sleep: async () => {}, deps,
      onVideoState: (o) => appendSocialPosts(path, [facebookVideoStateEntry(o, ctx)]),
    });

  it("#17062: interrompido na espera, o vídeo já está registrado e a retomada o pula", async (t) => {
    const path = store(t);
    const { deps } = mockGraph(t, (c) => (c.url.endsWith("/videos") ? json({ id: "v1" }) : json({ status: { video_status: "processing" } })));
    let waiting!: () => void;
    const reached = new Promise<void>((r) => (waiting = r));
    // A espera nunca volta: é o processo morto no meio dela.
    deps.sleep = () => (waiting(), new Promise<void>(() => {}));
    void recorded(path, deps);
    await reached;
    const existing = findExistingFacebookPost(readSocialPublished(path).posts, "diaria", "d1");
    assert.ok(existing, "retomada reenviaria o vídeo");
    assert.deepEqual(
      [existing.status, existing.fb_post_id, existing.media_format, existing.video_processing],
      ["scheduled", "v1", "video", "pendente"],
    );
  });

  it("#17062: vídeo recusado e apagado deixa o registro refazível antes da reserva; a entry final substitui", async (t) => {
    const path = store(t);
    let antesDaReserva: PostEntry[] | undefined;
    const { deps } = mockGraph(t, (c) => {
      if (c.url.endsWith("/videos")) return json({ id: "v1" });
      if (c.url.includes("fields=status")) return json({ status: { video_status: "error" } });
      if (c.method === "DELETE") return json({ success: true });
      antesDaReserva ??= readSocialPublished(path).posts;
      return carousel(c);
    });
    const r = await recorded(path, deps);
    assert.deepEqual(antesDaReserva?.map((p) => [p.status, p.video_processing]), [["failed", undefined]]);
    appendSocialPosts(path, [facebookOutcomeEntry(r.outcome, { ...ctx, format: r.format, carouselFormat: r.carouselFormat })]);
    const posts = readSocialPublished(path).posts;
    assert.equal(posts.length, 1);
    assert.deepEqual([posts[0].status, posts[0].fb_post_id, posts[0].video_processing], ["scheduled", "p_feed", undefined]);
  });

  it("#17064: interrompido no DELETE do vídeo recusado, o registro não fica agendado", async (t) => {
    const path = store(t);
    let deleting!: () => void;
    const reached = new Promise<void>((r) => (deleting = r));
    const { deps } = mockGraph(t, (c) =>
      c.url.endsWith("/videos") ? json({ id: "v1" }) : json({ status: { video_status: "error" } }),
    );
    const base = deps.fetch;
    // O DELETE nunca volta: é o processo morto no meio dele.
    deps.fetch = ((url, init) => (init?.method === "DELETE" ? (deleting(), new Promise<Response>(() => {})) : base(url, init))) as GraphDeps["fetch"];
    void recorded(path, deps);
    await reached;
    const existing = findExistingFacebookPost(readSocialPublished(path).posts, "diaria", "d1");
    assert.ok(existing);
    assert.deepEqual([existing.status, existing.video_processing], ["send_unknown", undefined]);
    assert.match(String(existing.reason), /v1/);
  });

  it("#17064: publicado limpa video_processing e a retomada não repete o aviso", () => {
    const pendente: PostEntry = {
      platform: "facebook", page: "diaria", destaque: "d1", status: "scheduled", url: null, fb_post_id: "v1",
      scheduled_at: "2026-12-20T10:00:00-03:00", media_format: "video", video_processing: "pendente",
    };
    assert.match(pendingFacebookVideoWarning(pendente, "facebook/d1") ?? "", /v1/);
    const next = reconcilePost(pendente, { is_published: true, created_time: "2026-12-20T13:00:00+0000" }, new Date("2026-12-21T12:00:00Z"));
    assert.equal(next.status, "published");
    assert.equal(next.video_processing, undefined);
    assert.equal(pendingFacebookVideoWarning(next, "facebook/d1"), null);
    // Entry promovida antes do fix ainda traz o campo.
    assert.equal(pendingFacebookVideoWarning({ ...pendente, status: "published" }, "facebook/d1"), null);
  });

  const entry: PostEntry = {
    platform: "facebook", page: "diaria", destaque: "d1", status: "scheduled", url: null, fb_post_id: "v1",
    scheduled_at: "2026-12-20T10:00:00-03:00", media_format: "video", carousel_format: "video",
  };

  it("--reschedule muda o horário do próprio vídeo, sem DELETE nem novo envio", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "fbvideo-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const publishedPath = join(dir, "06-social-published.json");
    appendSocialPosts(publishedPath, [entry]);
    let at = "1";
    const { calls, deps } = mockGraph(t, (c) => {
      if (c.method === "POST") {
        at = c.form.scheduled_publish_time;
        return json({ success: true });
      }
      return json({ published: false, scheduled_publish_time: at === "1" ? Math.floor(Date.now() / 1000) + 86_400 : Number(at) });
    });
    deps.now = () => new Date();
    const future = new Date(Date.now() + 5 * 86_400_000);
    const aammdd = future.toISOString().slice(2, 10).replaceAll("-", "");
    const r = await rescheduleFacebookPosts({
      editionDir: dir, publishedPath, socialMd: "", editionDate: aammdd,
      config: JSON.parse(await import("node:fs").then((fs) => fs.readFileSync("platform.config.json", "utf8"))),
      page: { slug: "diaria", pageId: "p", token: "tok", utmContent: null, enabled: true, missing: [] } as never,
      apiVersion: "v25.0", videoDeps: deps,
    });
    assert.equal(r.rescheduled, 1);
    assert.ok(calls.every((c) => c.method !== "DELETE" && c.url.includes("/v1")));
    assert.equal(readSocialPublished(publishedPath).posts[0].fb_post_id, "v1");
  });

  it("reagendar o destaque move o vídeo, sem ler legenda nem repostar", async () => {
    const calls: string[] = [];
    const deps = {
      fbMedia: () => ({ format: "video" }),
      fbCheckVideo: async (_s: string, id: string) => void calls.push(`check ${id}`),
      fbRescheduleVideo: async (_s: string, id: string, at: string) => void calls.push(`move ${id} ${at}`),
      record: (e: PostEntry) => void calls.push(`record ${e.scheduled_at}`),
      now: () => new Date("2026-12-19T00:00:00-03:00"),
      log: () => {},
    } as unknown as RescheduleDeps;
    const newAt = "2026-12-20T15:00:00-03:00";
    await executeDestaqueReschedule([{ entry, newAt }], deps);
    assert.deepEqual(calls, ["check v1", `move v1 ${newAt}`, `record ${newAt}`]);
  });

  it("vídeo sem folga: o reagendamento para antes de qualquer escrita", async () => {
    const deps = {
      fbMedia: () => ({ format: "video" }),
      fbCheckVideo: async () => {
        throw new Error("o vídeo v1 não está agendado com folga");
      },
      fbRescheduleVideo: async () => assert.fail("não deveria escrever"),
      record: () => assert.fail("não deveria registrar"),
      now: () => new Date("2026-12-19T00:00:00-03:00"),
      log: () => {},
    } as unknown as RescheduleDeps;
    await assert.rejects(executeDestaqueReschedule([{ entry, newAt: "2026-12-20T15:00:00-03:00" }], deps), /Nada foi alterado/);
  });

  it("verify: campo opcional recusado pela Graph não derruba a leitura do status", async (t) => {
    const { calls } = mockGraph(t, (c) => {
      const fields = new URL(c.url).searchParams.get("fields");
      if (fields === "published,scheduled_publish_time") return json({ published: true });
      if (fields === "permalink_url") return json({ permalink_url: "/reel/1" });
      return json({ error: { code: 100, message: "nonexisting field" } }, 400);
    });
    const state = await fetchVideoState("v1", "tok", "v25.0");
    assert.equal(state.error, undefined);
    assert.equal(state.is_published, true);
    assert.equal(state.publish_time, undefined); // #17897: `status` recusado
    assert.equal(state.permalink_url, "https://www.facebook.com/reel/1");
    assert.equal(new URL(calls[0].url).searchParams.get("fields"), "published,scheduled_publish_time");
  });

  it("medir: acha o post pela URL do anexo; o erro diz o que veio na resposta", async () => {
    for (const url of ["https://www.facebook.com/p/videos/123/", "https://www.facebook.com/reel/123"]) {
      const get = async () => ({ data: [{ id: "p_9", attachments: { data: [{ target: { url } }] } }] });
      assert.equal(await findFacebookVideoPostId(get, "p", "123"), "p_9");
      await assert.rejects(findFacebookVideoPostId(get, "p", "12"), /1 lidos, 1 com attachments.target/);
    }
  });

  it("medir: insights sem permissão aponta o read_insights", async () => {
    const get = async (path: string) => {
      if (path.includes("/insights")) throw new Error("insights: HTTP 403 (#200) Permissions error");
      return {};
    };
    await assert.rejects(measureFacebookPost(get, "p_9", { edicao: "261225", destaque: "d1", pedido: "video", planejado: null, medido_em: "x" }), /read_insights/);
  });

  it("retract e verify leem o nó do vídeo (id cru, campo published)", async (t) => {
    const { calls } = mockGraph(t, (c) => (c.method === "DELETE" ? json({ success: true }) : json({ published: false, scheduled_publish_time: 2_000_000_000 })));
    assert.deepEqual(await retractFacebookScheduledPost("v1", "p", "tok", "v25.0", new Date(), fetch, entry), { outcome: "cancelled" });
    assert.equal(calls[0].url, "https://graph.facebook.com/v25.0/v1?fields=published,scheduled_publish_time");
    assert.equal((await fetchVideoState("v1", "tok", "v25.0")).is_published, false);
  });

  it("medir: acha o post do vídeo e soma reações, comentários e compartilhamentos", async () => {
    const get = async (path: string) => {
      if (path.includes("published_posts")) return { data: [{ id: "p_9", attachments: { data: [{ target: { id: "v1" } }] } }] };
      if (path.includes("/insights")) return { data: [
        { name: "post_total_media_view_unique", period: "lifetime", values: [{ value: 200 }] },
        { name: "post_reactions_by_type_total", period: "lifetime", values: [{ value: { like: 5, love: 2 } }] },
      ] };
      return { comments: { summary: { total_count: 2 } }, shares: { count: 1 } };
    };
    const postId = await findFacebookVideoPostId(get, "p", "v1");
    const row = await measureFacebookPost(get, postId, { edicao: "261225", destaque: "d1", pedido: "video_parado", planejado: null, medido_em: "x" });
    assert.deepEqual([row.rede, row.media_id, row.formato, row.reach, row.total_interactions], ["facebook", "p_9", "video_parado", 200, 10]);
    await assert.rejects(findFacebookVideoPostId(get, "p", "v2"), /não está/);
  });
});
