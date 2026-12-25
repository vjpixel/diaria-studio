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
    fbMedia: () => ({ format: "photo" }),
    fbCheckVideo: async () => {},
    fbPublish: async () => (calls.push("fbPublish"), { kind: "created", id: "new-fb", url: "u" }),
    fbRescheduleVideo: async () => {},
    fbPresence: async () => ({ status: "exists" }),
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
  assert.match(String(payloads[0].idempotency_key), /^rs:/); // nunca a original: o Worker apagaria antes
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

const oldLi = { key: "queue:old:li", text: "t", scheduled_at: OLD };
const liMoves = () => plan().moves.filter((m) => m.entry.platform === "linkedin");
/** 1ª leitura (preflight) devolve o antigo vivo; as seguintes, `later`. */
const listThen = (later: Record<string, unknown>[]) => {
  let n = 0;
  return async () => (n++ === 0 ? [oldLi] : later) as Awaited<ReturnType<RescheduleDeps["listQueue"]>>;
};

test("not_found no cancel do post e antigo virou tombstone: segue", async () => {
  const { deps, records } = fakeDeps({
    listQueue: listThen([{ ...oldLi, cancelled: true }]),
    cancel: async (key) => ({ outcome: "not_found", key }),
  });
  await executeDestaqueReschedule(liMoves(), deps);
  assert.equal(records.length, 1);
});

/** Cancel do antigo devolve `oldOutcome`; o do novo (desfazer) devolve `undoOutcome`. */
const cancelOldThen = (
  oldOutcome: "refused" | "not_found" | "unconfirmed",
  undoOutcome: "cancelled" | "error" = "cancelled",
) => {
  const keys: string[] = [];
  const cancel: RescheduleDeps["cancel"] = async (key) => {
    keys.push(key);
    if (key === "queue:old:li") {
      if (oldOutcome === "refused") return { outcome: "refused", key, reason: "fired" };
      if (oldOutcome === "unconfirmed") return { outcome: "unconfirmed", key, body: "{}" };
      return { outcome: "not_found", key };
    }
    return undoOutcome === "cancelled"
      ? { outcome: "cancelled", key, kvDeleted: true, tombstoned: false }
      : { outcome: "error", key, error: "HTTP 502" };
  };
  return { keys, cancel };
};

// #15275 — antigo pode ter disparado: manter o novo publicaria o post duas vezes.
for (const [name, oldOutcome, later] of [
  ["cancel recusado e antigo sumiu do /list", "refused", []],
  ["cancel recusado e antigo virou tombstone", "refused", [{ ...oldLi, cancelled: true }]],
  ["not_found e antigo sumiu do /list", "not_found", []],
  ["unconfirmed e antigo sumiu do /list", "unconfirmed", []],
] as const) {
  test(`${name}: desfaz o novo e não regrava o registro (#15275)`, async () => {
    const { keys, cancel } = cancelOldThen(oldOutcome);
    const { deps, records } = fakeDeps({ listQueue: listThen([...later]), cancel });
    await assert.rejects(executeDestaqueReschedule(liMoves(), deps), /novo foi desfeito para não publicar duas vezes/);
    assert.deepEqual(keys, ["queue:old:li", "queue:new:li"]);
    assert.equal(records.length, 0);
  });
}

test("cancel sem confirmação e /list falhou: desfaz o novo (#15275)", async () => {
  let n = 0;
  const { keys, cancel } = cancelOldThen("not_found");
  const { deps, records } = fakeDeps({
    listQueue: async () => {
      if (n++ === 0) return [oldLi];
      throw new Error("503");
    },
    cancel,
  });
  await assert.rejects(executeDestaqueReschedule(liMoves(), deps), /\/list falhou: 503[\s\S]*desfeito/);
  assert.deepEqual(keys, ["queue:old:li", "queue:new:li"]);
  assert.equal(records.length, 0);
});

test("cancel recusado e desfazer o novo falha: registro vira send_unknown (#15275)", async () => {
  const { cancel } = cancelOldThen("refused", "error");
  const { deps, records } = fakeDeps({ listQueue: listThen([]), cancel });
  await assert.rejects(executeDestaqueReschedule(liMoves(), deps), /ATENÇÃO[\s\S]*NÃO foi desfeito/);
  assert.equal(records.length, 1);
  assert.equal(records[0].status, "send_unknown");
  assert.equal(records[0].scheduled_at, OLD);
  assert.equal(records[0].worker_queue_key, "queue:old:li");
  // a re-execução fica barrada até a conferência à mão
  assert.throws(() => planDestaqueReschedule([records[0]], "d2", "15:00", NOW), /send_unknown/);
});

test("not_found no cancel do post e antigo ainda vivo: desfaz o novo", async () => {
  const cancelled: string[] = [];
  const { deps, records } = fakeDeps({
    cancel: async (key) => {
      cancelled.push(key);
      return key === "queue:old:li"
        ? { outcome: "not_found", key }
        : { outcome: "cancelled", key, kvDeleted: true, tombstoned: false };
    },
  });
  await assert.rejects(executeDestaqueReschedule(liMoves(), deps), /desfeito/);
  assert.deepEqual(cancelled, ["queue:old:li", "queue:new:li"]);
  assert.equal(records.length, 0);
});

test("not_found no cancel de comentário é aceito sem reler o /list", async () => {
  let reads = 0;
  const { deps, payloads } = fakeDeps({
    listQueue: async () => {
      reads++;
      return [{ key: "queue:v", action: "comment", idempotency_key: "d1-video-comment-261210-x", scheduled_at: "2026-12-10T12:05:00-03:00", parent_scheduled_at: OLD }];
    },
    cancel: async (key) => ({ outcome: "not_found", key }),
  });
  await executeDestaqueReschedule([], deps, { keyPrefix: "d1-video-comment-261210-", parentAt: NEW });
  assert.equal(payloads.length, 1);
  assert.equal(reads, 1);
});

test("entry cancelada no preflight: aborta sem re-enfileirar", async () => {
  const { deps, calls } = fakeDeps({ listQueue: async () => [{ ...oldLi, cancelled: true }] });
  await assert.rejects(executeDestaqueReschedule(plan().moves, deps), /cancelada/);
  assert.deepEqual(calls, []);
});

test("comentário do vídeo cancelado não é re-enfileirado", async () => {
  const { deps, calls } = fakeDeps({
    listQueue: async () => [
      { key: "queue:v", cancelled: true, action: "comment", idempotency_key: "d1-video-comment-261210-x", scheduled_at: "2026-12-10T12:05:00-03:00", parent_scheduled_at: OLD },
    ],
  });
  await executeDestaqueReschedule([], deps, { keyPrefix: "d1-video-comment-261210-", parentAt: NEW });
  assert.deepEqual(calls, []);
});

test("re-rodar depois do main movido: comentário anda para main + 3 min", () => {
  const { moves } = planDestaqueReschedule(
    [
      { ...posts[0], scheduled_at: NEW },
      { ...posts[0], subtype: "comment_diaria", scheduled_at: "2026-12-10T12:03:00-03:00", worker_queue_key: "queue:c" },
    ],
    "d2",
    "15:00",
    NOW,
  );
  assert.deepEqual(moves.map((m) => m.newAt), ["2026-12-10T15:03:00-03:00"]);
});

test("Facebook send_unknown: antigo fica, registro barra a re-execução", async () => {
  const { deps, calls, records } = fakeDeps({ fbPublish: async () => ({ kind: "send_unknown", reason: "timeout" }) });
  const fb = plan().moves.filter((m) => m.entry.platform === "facebook");
  await assert.rejects(executeDestaqueReschedule(fb, deps), /sem confirmação/);
  assert.deepEqual(calls, []);
  assert.equal(records[0].status, "send_unknown");
});

test("DELETE lançou mas o antigo sumiu: mantém o novo", async () => {
  const { deps, records } = fakeDeps({
    fbDelete: async () => { throw new Error("timeout"); },
    fbPresence: async () => ({ status: "absent" }),
  });
  await executeDestaqueReschedule(plan().moves.filter((m) => m.entry.platform === "facebook"), deps);
  assert.equal(records[0].fb_post_id, "new-fb");
});

test("comentário do vídeo do D1 acompanha o post, mantendo a chave original", async () => {
  const { deps, payloads } = fakeDeps({
    listQueue: async () => [
      { key: "queue:v", action: "comment", idempotency_key: "d1-video-comment-261210-x", scheduled_at: "2026-12-10T12:05:00-03:00", parent_scheduled_at: OLD },
    ],
  });
  await executeDestaqueReschedule([], deps, { keyPrefix: "d1-video-comment-261210-", parentAt: NEW });
  assert.equal(payloads[0].scheduled_at, "2026-12-10T15:05:00-03:00");
  assert.equal(payloads[0].parent_scheduled_at, NEW);
  assert.equal(payloads[0].idempotency_key, "d1-video-comment-261210-x");
});
