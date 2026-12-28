/**
 * test/stats-do-resync-17331.test.ts (#17331)
 *
 * Voto removido deixa o KV menor que o DO StatsCounter, e o `/stats` fica com o
 * maior total. Aqui: Worker e StatsCounter reais, KV em memória, sem rede.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import worker, { type Env } from "../workers/poll/src/index.ts";
import { StatsCounter } from "../workers/poll/src/stats-counter.ts";
import { deleteVotesAndAdjustStats } from "../scripts/lib/purge-vote-stats.ts";
import { resyncStatsDo, statsResyncSig } from "../scripts/lib/stats-do-resync.ts";
import { rebuildStats } from "../scripts/rebuild-stats.ts";
import { makeTrackedKv } from "./_helpers/make-tracked-kv.ts";

const SECRET = "test-admin-secret";
const EDITION = "260613";

function setup() {
  const kv = makeTrackedKv();
  const instances = new Map<string, StatsCounter>();
  const doState = () => {
    const storage = new Map<string, unknown>();
    return {
      storage: {
        async get(key: string) { return storage.get(key); },
        async put(key: string, value: unknown) { storage.set(key, structuredClone(value)); },
      },
      async blockConcurrencyWhile<T>(fn: () => Promise<T>) { return fn(); },
    } as unknown as DurableObjectState;
  };
  const statsNs = {
    idFromName: (name: string) => ({ toString: () => name }) as unknown as DurableObjectId,
    get: (id: DurableObjectId) => {
      const name = id.toString();
      if (!instances.has(name)) instances.set(name, new StatsCounter(doState()));
      return { fetch: (url: RequestInfo, init?: RequestInit) => instances.get(name)!.fetch(new Request(url as string, init)) };
    },
  } as unknown as DurableObjectNamespace;
  const dedupNs = {
    idFromName: (name: string) => name,
    get: () => ({ fetch: async () => new Response(JSON.stringify({ firstVote: true, confirmed: true })) }),
  } as unknown as DurableObjectNamespace;
  const env: Env = {
    POLL: kv as unknown as KVNamespace,
    VOTE_DEDUP: dedupNs,
    STATS_COUNTER: statsNs,
    POLL_SECRET: "test-secret",
    ADMIN_SECRET: SECRET,
    ALLOWED_ORIGINS: "*",
  };
  const call = (url: string, init?: RequestInit) =>
    worker.fetch(new Request(url, init), env, {} as ExecutionContext);
  const ops = {
    get: (k: string) => kv.get(k),
    put: async (k: string, v: string) => { await kv.put(k, v); },
    delete: async (k: string) => { await kv.delete(k); },
    list: async (prefix: string) => (await kv.list({ prefix })).keys.map((k) => k.name),
  };
  const vote = async (email: string) => {
    const res = await call(`https://poll.test/vote?email=${email}&edition=${EDITION}&choice=A`);
    assert.equal(res.status, 200);
  };
  const total = async () => {
    const res = await call(`https://poll.test/stats?edition=${EDITION}`);
    return ((await res.json()) as { total: number }).total;
  };
  const target = {
    secret: SECRET,
    workerUrl: "https://poll.test",
    fetchFn: (url: string, init?: object) => call(url, init as RequestInit),
  };
  return { kv, ops, call, vote, total, target };
}

async function threeVotes(s: ReturnType<typeof setup>) {
  for (const e of ["a@x.com", "b@x.com", "c@x.com"]) await s.vote(e);
  assert.equal(await s.total(), 3);
}

describe("remoção de voto acerta o DO StatsCounter (#17331)", () => {
  it("purge: /stats devolve o número corrigido e o voto seguinte parte dele", async () => {
    const s = setup();
    await threeVotes(s);
    await deleteVotesAndAdjustStats(s.ops, [`vote:${EDITION}:a@x.com`], "", undefined, async (edition, stats) => {
      assert.equal(await resyncStatsDo("diaria", edition, stats, { ...s.target, put: s.ops.put }), null);
    });
    assert.equal(await s.total(), 2);
    await s.vote("d@x.com");
    assert.equal(await s.total(), 3);
  });

  it("rebuild-stats --execute acerta o DO mesmo com o KV já corrigido", async () => {
    const s = setup();
    await threeVotes(s);
    await deleteVotesAndAdjustStats(s.ops, [`vote:${EDITION}:a@x.com`], "");
    assert.equal(await s.total(), 3, "o bug: KV menor, DO ainda ganha");
    const code = await rebuildStats({ edition: EDITION, brand: "diaria", execute: true, ops: s.ops, doTarget: s.target });
    assert.equal(code, 0);
    assert.equal(await s.total(), 2);
  });

  it("DO inacessível (Worker sem a rota): marca stats-do-stale e /stats usa o KV", async () => {
    const s = setup();
    await threeVotes(s);
    await deleteVotesAndAdjustStats(s.ops, [`vote:${EDITION}:a@x.com`], "");
    const fetchFn = async () => new Response('{"error":"not found"}', { status: 404 });
    const code = await rebuildStats({
      edition: EDITION, brand: "diaria", execute: true, ops: s.ops, doTarget: { ...s.target, fetchFn },
    });
    assert.equal(code, 2);
    assert.equal(await s.kv.get(`stats-do-stale:${EDITION}`), "1");
    assert.equal(await s.total(), 2);
  });

  it("assinatura errada é recusada sem tocar o DO; a certa limpa a marca", async () => {
    const s = setup();
    await threeVotes(s);
    const stats = { total: 0, voted_a: 0, voted_b: 0, correct_count: 0 };
    await s.kv.put(`stats-do-stale:${EDITION}`, "1");
    const post = (sig: string) => s.call("https://poll.test/admin/stats-resync", {
      method: "POST",
      body: JSON.stringify({ edition: EDITION, brand: "diaria", ...stats, sig }),
    });
    assert.equal((await post(statsResyncSig("outro-segredo", "diaria", EDITION, stats))).status, 403);
    await s.kv.delete(`stats-do-stale:${EDITION}`);
    assert.equal(await s.total(), 3);
    await s.kv.put(`stats-do-stale:${EDITION}`, "1");
    assert.equal((await post(statsResyncSig(SECRET, "diaria", EDITION, stats))).status, 200);
    assert.equal(await s.kv.get(`stats-do-stale:${EDITION}`), null);
  });
});
