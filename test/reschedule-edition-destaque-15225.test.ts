import { test } from "node:test";
import assert from "node:assert/strict";
import {
  executeDestaqueReschedule,
  planDestaqueReschedule,
  type RescheduleDeps,
} from "../scripts/lib/edition-destaque-reschedule.ts";
import type { PostEntry } from "../scripts/lib/social-published-store.ts";

const NOW = new Date("2026-12-10T09:00:00-03:00");
const OLD = "2026-12-10T12:00:00-03:00";
const NEW = "2026-12-10T15:00:00-03:00";

const posts: PostEntry[] = [
  { platform: "linkedin", destaque: "d2", subtype: "main", status: "scheduled", scheduled_at: OLD, worker_queue_key: "queue:old:li", url: null },
  { platform: "facebook", page: "diaria", destaque: "d2", status: "scheduled", scheduled_at: OLD, fb_post_id: "old-fb", url: null },
  { platform: "twitter", destaque: "d2", status: "scheduled", scheduled_at: OLD, url: null },
  { platform: "linkedin", destaque: "d1", status: "scheduled", scheduled_at: OLD, worker_queue_key: "queue:d1", url: null },
];

function fakeDeps(over: Partial<RescheduleDeps> = {}) {
  const calls: string[] = [];
  const records: PostEntry[] = [];
  const payloads: Record<string, unknown>[] = [];
  const deps: RescheduleDeps = {
    listQueue: async () => [
      { key: "queue:old:li", text: "t", document_url: "https://x/y.pdf", document_title: "T", idempotency_key: "k1", created_at: "c", retry_count: 0, scheduled_at: OLD },
    ],
    enqueue: async (p) => (calls.push("enqueue"), payloads.push(p as unknown as Record<string, unknown>), { key: "queue:new:li" }),
    cancel: async (key) => (calls.push(`cancel ${key}`), { outcome: "cancelled", key, kvDeleted: true, tombstoned: false }),
    fbMessage: async () => "legenda",
    fbPublish: async () => (calls.push("fbPublish"), { id: "new-fb", url: "u" }),
    fbDelete: async (_p, id) => void calls.push(`fbDelete ${id}`),
    record: (e) => void records.push(e),
    now: () => NOW,
    log: () => {},
    ...over,
  };
  return { deps, calls, records, payloads };
}

const plan = () => planDestaqueReschedule(posts, "d2", "15:00", NOW);

test("move documento do LinkedIn e Facebook: novo antes de remover o antigo, registro atualizado", async () => {
  const { moves, manual } = plan();
  assert.equal(manual[0].platform, "twitter");
  const { deps, calls, records, payloads } = fakeDeps();
  await executeDestaqueReschedule(moves, deps);
  assert.deepEqual(calls, ["enqueue", "cancel queue:old:li", "fbPublish", "fbDelete old-fb"]);
  assert.equal(payloads[0].document_url, "https://x/y.pdf");
  assert.equal(payloads[0].scheduled_at, NEW);
  assert.equal(payloads[0].idempotency_key, "k1");
  assert.equal("created_at" in payloads[0], false);
  assert.deepEqual(records.map((r) => [r.scheduled_at, r.worker_queue_key ?? r.fb_post_id]), [
    [NEW, "queue:new:li"],
    [NEW, "new-fb"],
  ]);
});

test("falha no enqueue: nada é removido", async () => {
  const { deps, calls, records } = fakeDeps({ enqueue: async () => { throw new Error("503"); } });
  await assert.rejects(executeDestaqueReschedule(plan().moves, deps), /503/);
  assert.deepEqual(calls, []);
  assert.equal(records.length, 0);
});

test("antigo vivo e cancel recusado: desfaz o novo", async () => {
  const calls: string[] = [];
  const { deps, records } = fakeDeps({
    cancel: async (key) => {
      calls.push(key);
      return key === "queue:old:li"
        ? { outcome: "refused", key, reason: "claiming" }
        : { outcome: "cancelled", key, kvDeleted: true, tombstoned: false };
    },
  });
  await assert.rejects(executeDestaqueReschedule(plan().moves, deps), /desfeito/);
  assert.deepEqual(calls, ["queue:old:li", "queue:new:li"]);
  assert.equal(records.length, 0);
});

test("key fora da fila ou post prestes a disparar: aborta sem escrever", async () => {
  const { deps, calls } = fakeDeps({ listQueue: async () => [] });
  await assert.rejects(executeDestaqueReschedule(plan().moves, deps), /não está na fila/);
  assert.deepEqual(calls, []);
  assert.throws(() => planDestaqueReschedule(posts, "d2", "15:00", new Date("2026-12-10T11:50:00-03:00")), /menos de 15 min/);
});

test("DELETE do Facebook antigo falha: remove o novo", async () => {
  const deleted: string[] = [];
  const { deps } = fakeDeps({
    fbDelete: async (_p, id) => {
      deleted.push(id);
      if (id === "old-fb") throw new Error("500");
    },
  });
  await assert.rejects(executeDestaqueReschedule(plan().moves, deps), /desfeito/);
  assert.deepEqual(deleted, ["old-fb", "new-fb"]);
});
