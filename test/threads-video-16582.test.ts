/**
 * #16582 — vídeo aprovado no Threads com reserva na mesma entry da fila.
 *
 * Fontes dos formatos de resposta usados nos stubs:
 * - container: `POST /{user}/threads` devolve `{ "id": "..." }` e o publish idem
 *   (https://developers.facebook.com/docs/threads/posts);
 * - status: `{ "status": "FINISHED", "id": "..." }`, com `ERROR`/`EXPIRED`/
 *   `IN_PROGRESS`/`PUBLISHED` e `error_message`
 *   (https://developers.facebook.com/docs/threads/troubleshooting);
 * - erro: `{ "error": { "message", "code" } }` (formato de erro da Graph,
 *   https://developers.facebook.com/docs/graph-api/guides/error-handling).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { fireQueueEntry } from "../workers/linkedin-cron/src/dispatch.ts";
import { validateReelsFields, type Env, type QueueEntry } from "../workers/linkedin-cron/src/index.ts";
import { enqueueThreadsPost } from "../scripts/publish-threads.ts";
import { WorkerQueueError, type WorkerQueuePayload } from "../scripts/lib/worker-queue-client.ts";

const VIDEO = "https://img.example/v.mp4";
const STILLS = ["https://img.example/1.jpg", "https://img.example/2.jpg"];
const entry: QueueEntry = {
  text: "t", image_url: null, image_urls: STILLS, media_type: "VIDEO", video_url: VIDEO,
  scheduled_at: "2026-12-29T15:00:00Z", destaque: "d2", channel: "threads", created_at: "2026-12-28T00:00:00Z",
};
const config = { threads: { userId: "u", accessToken: "tok", apiVersion: "v1.0" } } as never;

/** Stub da Threads API; devolve os posts publicados (tipo do container). */
function stubApi(t: { after: (fn: () => void) => void }, o: { videoStatus?: string; publishError?: number; statusAfter?: string } = {}) {
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  const containers = new Map<string, string>();
  const published: string[] = [];
  let publishTried = false;
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    const body = init?.body as URLSearchParams | undefined;
    if (u.endsWith("/threads_publish")) {
      const type = containers.get(body!.get("creation_id")!)!;
      if (type === "VIDEO" && o.publishError !== undefined) {
        publishTried = true;
        return json({ error: { message: "x", code: o.publishError } }, 400);
      }
      published.push(type);
      return json({ id: "post1" });
    }
    if (u.endsWith("/threads")) {
      const id = `c${containers.size + 1}`;
      containers.set(id, body!.get("media_type")!);
      return json({ id });
    }
    const id = u.split("/").pop()!.split("?")[0];
    const isVideo = containers.get(id) === "VIDEO";
    const status = isVideo ? ((publishTried ? o.statusAfter : o.videoStatus) ?? "FINISHED") : "FINISHED";
    return json({ status, id });
  }) as typeof fetch;
  return { published, containers };
}

test("vídeo pronto sai só o vídeo", async (t) => {
  const api = stubApi(t);
  const r = await fireQueueEntry(entry, config);
  assert.equal(r.status, "fired");
  assert.deepEqual(api.published, ["VIDEO"]);
});

test("container de vídeo em ERROR: sai só o carrossel, com o motivo registrado", async (t) => {
  const api = stubApi(t, { videoStatus: "ERROR" });
  const r = await fireQueueEntry(entry, config);
  assert.equal(r.status, "fired");
  assert.ok(r.status === "fired" && r.videoFallback?.includes("status=ERROR"));
  assert.deepEqual(api.published, ["CAROUSEL"]);
});

test("publish recusado com erro interno da Meta: send_unknown, sem reserva", async (t) => {
  const api = stubApi(t, { publishError: 2, statusAfter: "FINISHED" });
  const r = await fireQueueEntry(entry, config);
  assert.equal(r.status, "send_unknown");
  assert.deepEqual(api.published, []);
});

test("publish recusado e container ainda FINISHED: sai a reserva", async (t) => {
  const api = stubApi(t, { publishError: 100, statusAfter: "FINISHED" });
  const r = await fireQueueEntry(entry, config);
  assert.equal(r.status, "fired");
  assert.deepEqual(api.published, ["CAROUSEL"]);
});

test("enqueue: VIDEO só no Threads e com video_url https", () => {
  const env = {} as Env;
  assert.equal(validateReelsFields(entry, env), null);
  assert.ok(validateReelsFields({ ...entry, channel: "instagram" }, env));
  assert.ok(validateReelsFields({ ...entry, video_url: undefined }, env));
});

const payload: WorkerQueuePayload = {
  text: "t", image_urls: STILLS, scheduled_at: entry.scheduled_at, destaque: "d2", channel: "threads", idempotency_key: "k",
};

test("Worker antigo (400) recebe a reserva na mesma chave", async () => {
  const sent: WorkerQueuePayload[] = [];
  const r = await enqueueThreadsPost(payload, { url: VIDEO }, async (p) => {
    sent.push(p);
    if (p.media_type) throw new WorkerQueueError(400, '{"error":"media_type must be \'REELS\'"}');
    return { key: "queue:x" };
  });
  assert.equal(r.format, "video_parado");
  assert.deepEqual(sent[1], payload);
});

test("falha que pode ter gravado (503) propaga, sem segundo envio", async () => {
  let calls = 0;
  await assert.rejects(enqueueThreadsPost(payload, { url: VIDEO }, async () => {
    calls++;
    throw new WorkerQueueError(503, "x");
  }));
  assert.equal(calls, 1);
});

test("sem vídeo aprovado o payload não muda", async () => {
  const sent: WorkerQueuePayload[] = [];
  const r = await enqueueThreadsPost(payload, null, async (p) => (sent.push(p), { key: "k" }));
  assert.equal(r.format, null);
  assert.deepEqual(sent, [payload]);
});
