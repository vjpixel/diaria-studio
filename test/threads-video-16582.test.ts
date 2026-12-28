/** #16582 — enfileiramento do vídeo do Threads com a reserva. O disparo no Worker: `workers/linkedin-cron/test/`. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { enqueueThreadsPost } from "../scripts/publish-threads.ts";
import { WorkerQueueError, type WorkerQueuePayload } from "../scripts/lib/worker-queue-client.ts";

const VIDEO = "https://img.example/v.mp4";
const STILLS = ["https://img.example/1.jpg", "https://img.example/2.jpg"];

const payload: WorkerQueuePayload = {
  text: "t", image_urls: STILLS, scheduled_at: "2026-12-29T15:00:00Z", destaque: "d2", channel: "threads", idempotency_key: "k",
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
