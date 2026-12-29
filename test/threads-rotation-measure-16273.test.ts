/**
 * #16273 — medição do teste de formatos no Threads. Formato das respostas:
 * https://developers.facebook.com/docs/threads/insights (métricas de mídia em
 * `data[].values[].value`) e https://developers.facebook.com/docs/threads/threads-media
 * (`media_type`, `permalink`, `timestamp`), conferidas em 28/12/2026.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { measureThreads } from "../scripts/carrossel-rodizio.ts";
import { formatRotationReport, summarizeRotation, type RotationMeasurement } from "../scripts/lib/carousel-rotation.ts";
import { measureThreadsPost, THREADS_UNIT, toThreadsMeasurement } from "../scripts/lib/threads-rotation-measure.ts";

const insights = (v: Record<string, number>) => ({
  data: Object.entries(v).map(([name, value]) => ({ name, period: "lifetime", values: [{ value }], id: `1/insights/${name}/lifetime` })),
});
const full = { views: 200, likes: 5, replies: 2, reposts: 1, quotes: 1, shares: 1 };
const media = { permalink: "https://www.threads.net/@x/post/abc", timestamp: "2026-12-24T15:00:00+0000", media_type: "CAROUSEL_ALBUM" };
const base = { edicao: "261224", destaque: "d1", media_id: "111", medido_em: "2026-12-31T00:00:00Z", pedido: "desenho", planejado: null };

describe("#16273 Threads: medição", () => {
  it("usa visualizações como denominador e soma as interações", () => {
    const r = toThreadsMeasurement(base, media, insights(full));
    assert.equal(r.rede, "threads");
    assert.equal(r.reach, 200);
    assert.equal(r.saved, null);
    assert.equal(r.total_interactions, 10);
    assert.equal(r.formato, "desenho");
  });
  it("vídeo que saiu como imagens fica fora da comparação; atual fora da vez é reserva", () => {
    assert.equal(toThreadsMeasurement({ ...base, pedido: "video" }, media, insights(full)).formato, "video_parado");
    assert.equal(toThreadsMeasurement({ ...base, pedido: "video" }, { ...media, media_type: "VIDEO" }, insights(full)).formato, "video");
    assert.equal(toThreadsMeasurement({ ...base, pedido: "atual", planejado: "desenho" }, media, insights(full)).formato, "atual_reserva");
  });
  it("lança sem views ou com tipo inesperado, para medir depois", () => {
    assert.throws(() => toThreadsMeasurement(base, media, insights({ likes: 1, replies: 0 })), /views/);
    assert.throws(() => toThreadsMeasurement(base, { ...media, media_type: "TEXT_POST" }, insights(full)), /inesperado/);
    assert.throws(() => toThreadsMeasurement(base, {}, insights(full)), /ausente/);
  });
  it("sem reposts ou quotes lança, para medir depois", () => {
    for (const k of ["reposts", "quotes"] as const) {
      const { [k]: _, ...rest } = full;
      assert.throws(() => toThreadsMeasurement(base, media, insights(rest)), new RegExp(`insights sem ${k}`));
    }
  });
  it("sem shares mede e avisa no console", (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    const { shares: _, ...rest } = full;
    assert.equal(toThreadsMeasurement(base, media, insights(rest)).total_interactions, 9);
    assert.equal(warn.mock.callCount(), 1);
    assert.match(String(warn.mock.calls[0].arguments[0]), /sem shares/);
  });
  it("pede os campos e as métricas documentados e explica falta de escopo", async () => {
    const paths: string[] = [];
    await measureThreadsPost(async (p) => (paths.push(p), p.includes("/insights") ? insights(full) : media), "111", base);
    assert.deepEqual(paths.sort(), ["111/insights?metric=views,likes,replies,reposts,quotes,shares", "111?fields=permalink,timestamp,media_type"]);
    await assert.rejects(
      measureThreadsPost(async (p) => {
        if (p.includes("/insights")) throw new Error("insights: HTTP 403 nope");
        return media;
      }, "111", base),
      /threads_manage_insights/,
    );
  });
  it("relatório do Threads diz visualizações, não alcance", () => {
    const text = formatRotationReport(summarizeRotation([toThreadsMeasurement(base, media, insights(full))], THREADS_UNIT));
    assert.match(text, /visualizações médias 200/);
    assert.match(text, /por visualização/);
    assert.doesNotMatch(text, /alcance|alcançada/);
  });
});

describe("#16273 Threads: coleta", () => {
  const realFetch = globalThis.fetch;
  const prevToken = process.env.THREADS_ACCESS_TOKEN;
  afterEach(() => {
    globalThis.fetch = realFetch;
    if (prevToken === undefined) delete process.env.THREADS_ACCESS_TOKEN;
    else process.env.THREADS_ACCESS_TOKEN = prevToken;
  });

  it("mede só post do Threads com formato e id, uma vez", async () => {
    process.env.THREADS_ACCESS_TOKEN = "t";
    const root = mkdtempSync(join(tmpdir(), "thr-16273-"));
    const dir = join(root, "2612", "261224", "_internal");
    mkdirSync(join(dir, "carrossel"), { recursive: true });
    writeFileSync(join(dir, "carrossel", "plano.json"), "{}");
    const at = "2026-01-05T15:00:00Z";
    const posts = [
      { platform: "threads", destaque: "d1", status: "published", url: null, scheduled_at: at, carousel_format: "desenho", platform_post_id: "111" },
      { platform: "threads", destaque: "d2", status: "published", url: null, scheduled_at: at, platform_post_id: "222" },
      { platform: "instagram", destaque: "d3", status: "published", url: null, scheduled_at: at, carousel_format: "desenho", platform_post_id: "333" },
    ];
    writeFileSync(join(dir, "06-social-published.json"), JSON.stringify({ posts }));
    const urls: string[] = [];
    globalThis.fetch = (async (u: string) => {
      urls.push(String(u));
      return new Response(JSON.stringify(String(u).includes("/insights") ? insights(full) : media));
    }) as typeof fetch;
    const file = join(root, "m.jsonl");
    const rows: RotationMeasurement[] = [];
    assert.equal(await measureThreads("261224", rows, file, root), 0);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].media_id, "111");
    assert.ok(urls.every((u) => u.startsWith("https://graph.threads.net/v1.0/111") && !u.includes("access_token")));
    assert.equal(JSON.parse(readFileSync(file, "utf8")).rede, "threads");
    assert.equal(await measureThreads("261224", rows, file, root), 0);
    assert.equal(rows.length, 1);
  });
});

describe("#16273 Threads: de onde vem o id do post", () => {
  const realFetch = globalThis.fetch;
  const names = ["THREADS_ACCESS_TOKEN", "DIARIA_LINKEDIN_CRON_URL", "DIARIA_LINKEDIN_CRON_TOKEN"] as const;
  const previous = names.map((n) => process.env[n]);
  afterEach(() => {
    globalThis.fetch = realFetch;
    names.forEach((n, i) => (previous[i] === undefined ? delete process.env[n] : (process.env[n] = previous[i])));
  });

  /** `fired` = `post_id` que o Worker devolve por chave; chave ausente = registro expirado. */
  async function collect(post: Record<string, unknown>, fired: Record<string, string> = {}) {
    process.env.THREADS_ACCESS_TOKEN = "t";
    process.env.DIARIA_LINKEDIN_CRON_URL = "https://worker.test";
    process.env.DIARIA_LINKEDIN_CRON_TOKEN = "w";
    const root = mkdtempSync(join(tmpdir(), "thr-id-"));
    const dir = join(root, "2612", "261224", "_internal");
    mkdirSync(join(dir, "carrossel"), { recursive: true });
    writeFileSync(join(dir, "carrossel", "plano.json"), "{}");
    const full_ = { platform: "threads", destaque: "d1", status: "published", url: null, scheduled_at: "2026-01-05T15:00:00Z", carousel_format: "desenho", ...post };
    writeFileSync(join(dir, "06-social-published.json"), JSON.stringify({ posts: [full_] }));
    globalThis.fetch = (async (u: string) => {
      const url = new URL(String(u));
      if (url.host === "worker.test") {
        const id = fired[url.searchParams.get("key") ?? ""];
        return new Response(JSON.stringify({ items: id ? [{ post_id: id }] : [] }));
      }
      return new Response(JSON.stringify(url.pathname.endsWith("/insights") ? insights(full) : media));
    }) as typeof fetch;
    const rows: RotationMeasurement[] = [];
    const failed = await measureThreads("261224", rows, join(root, "m.jsonl"), root);
    return { failed, ids: rows.map((r) => r.media_id) };
  }

  it("threads_media_id, depois /fired, depois platform_post_id", async () => {
    const all = { threads_media_id: "do-publish", worker_queue_key: "k", platform_post_id: "do-feed" };
    assert.deepEqual(await collect(all, { k: "do-envio" }), { failed: 0, ids: ["do-publish"] });
    assert.deepEqual(await collect({ worker_queue_key: "k", platform_post_id: "do-feed" }, { k: "do-envio" }), { failed: 0, ids: ["do-envio"] });
    assert.deepEqual(await collect({ worker_queue_key: "k", platform_post_id: "do-feed" }), { failed: 0, ids: ["do-feed"] });
    assert.deepEqual(await collect({ worker_queue_key: "k" }), { failed: 1, ids: [] });
  });

  it("send_unknown só é medido com o id do próprio envio, e sem ele não conta como falha", async (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    const unknown = { status: "send_unknown", worker_queue_key: "k", platform_post_id: "do-feed" };
    assert.deepEqual(await collect(unknown, { k: "do-envio" }), { failed: 0, ids: ["do-envio"] });
    assert.deepEqual(await collect(unknown), { failed: 0, ids: [] });
    assert.match(String(warn.mock.calls.at(-1)!.arguments[0]), /send_unknown/);
  });
});
