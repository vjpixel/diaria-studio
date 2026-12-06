/**
 * #14860 — a DLQ casa por uuid E horário.
 *
 * Com `idempotency_key` (diária #14010, Retrospectiva #14242) o uuid da entry
 * é determinístico: o reenvio de um post que caiu na DLQ volta à fila com o
 * MESMO uuid, em outro horário, e a key `dlq:{T1}:{uuid}` nunca é apagada.
 * Casar só pelo uuid (#11129) fazia o reenvio vivo virar `failed`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildDlqIndex,
  findDlqItem,
  reconcileWorkerEntry,
  verifyWorkerDispatch,
  workerKeyTime,
  type FetchJsonFn,
  type PostEntry,
} from "../scripts/verify-social-worker-dispatch.ts";

const UUID = "60d2a8e7-969a-c0f1-264a-f54306fc00ef";
const NOW = new Date("2026-12-06T12:00:00Z");
const OLD_QUEUE = `queue:2026-12-05T12:00:00.000Z:${UUID}`;
// Forma real do Worker: scheduled_at da entry (sem milissegundos), mesmo uuid.
const OLD_DLQ = `dlq:2026-12-05T12:00:00Z:${UUID}`;
const NEW_QUEUE = `queue:2026-12-06T15:00:00.000Z:${UUID}`;

const entry = (over: Partial<PostEntry> = {}): PostEntry =>
  ({
    platform: "instagram",
    destaque: "especial-retrospectiva",
    url: null,
    status: "scheduled",
    scheduled_at: "2026-12-06T12:00:00-03:00",
    worker_queue_key: NEW_QUEUE,
    ...over,
  }) as PostEntry;

describe("#14860 — DLQ casa por uuid e horário", () => {
  it("workerKeyTime: instante da key; null no legacy e em data ilegível", () => {
    assert.equal(workerKeyTime(OLD_QUEUE), Date.parse("2026-12-05T12:00:00Z"));
    assert.equal(workerKeyTime(OLD_DLQ), workerKeyTime(OLD_QUEUE), "ms e sem ms são o mesmo instante");
    assert.equal(workerKeyTime(`queue:${UUID}`), null);
    assert.equal(workerKeyTime("k1"), null);
    assert.equal(workerKeyTime("dlq:lixo:abc"), null);
  });

  it("mesmo uuid, horários diferentes: não casa; mesmo horário: casa", () => {
    const dlq = buildDlqIndex([{ key: OLD_DLQ, last_error: "media_publish HTTP 400" }]);
    assert.equal(findDlqItem(dlq, NEW_QUEUE), undefined);
    assert.equal(findDlqItem(dlq, OLD_QUEUE)?.key, OLD_DLQ);
  });

  it("duas falhas do mesmo uuid na DLQ: cada entry acha a sua", () => {
    const dlq = buildDlqIndex([
      { key: OLD_DLQ, last_error: "antiga" },
      { key: `dlq:2026-12-06T15:00:00Z:${UUID}`, last_error: "nova" },
    ]);
    assert.equal(findDlqItem(dlq, OLD_QUEUE)?.last_error, "antiga");
    assert.equal(findDlqItem(dlq, NEW_QUEUE)?.last_error, "nova");
  });

  it("key legacy sem horário: usa o scheduled_at da entry; sem nenhum dos dois, cai no casamento só por uuid", () => {
    const dlq = buildDlqIndex([{ key: OLD_DLQ }]);
    assert.equal(findDlqItem(dlq, `queue:${UUID}`, "2026-12-05T09:00:00-03:00")?.key, OLD_DLQ);
    assert.equal(findDlqItem(dlq, `queue:${UUID}`, "2026-12-06T09:00:00-03:00"), undefined);
    assert.equal(findDlqItem(dlq, `queue:${UUID}`)?.key, OLD_DLQ);
  });

  it("reconcileWorkerEntry: o reenvio vivo não herda a falha antiga do mesmo uuid", () => {
    const dlq = buildDlqIndex([{ key: OLD_DLQ, last_error: "media_publish HTTP 400" }]);
    const r = reconcileWorkerEntry(entry(), new Set([NEW_QUEUE]), dlq, NOW);
    assert.equal(r.changed, false);
    assert.equal(r.updated.status, "scheduled");
    const old = reconcileWorkerEntry(entry({ worker_queue_key: OLD_QUEUE, scheduled_at: "2026-12-05T09:00:00-03:00" }), new Set(), dlq, NOW);
    assert.equal(old.updated.status, "failed");
  });

  it("verifyWorkerDispatch pós-reenvio: entry nova na fila e a falha antiga na DLQ, conta 1 na fila e 0 mudanças", async () => {
    const fetchJson: FetchJsonFn = async (url) =>
      url.endsWith("/list") ? { count: 1, items: [{ key: NEW_QUEUE }] } : { count: 1, items: [{ key: OLD_DLQ, last_error: "x" }] };
    const r = await verifyWorkerDispatch({ posts: [entry()] }, "https://w", "t", fetchJson, NOW, { maxAttempts: 1 });
    assert.equal(r.changes, 0);
    assert.equal(r.inQueue, 1);
    assert.equal(r.updated.posts[0].status, "scheduled");
  });
});
