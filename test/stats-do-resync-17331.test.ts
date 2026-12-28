/**
 * test/stats-do-resync-17331.test.ts (#17331, #17382)
 *
 * Voto removido deixa o KV menor que o DO StatsCounter, e o `/stats` fica com o
 * maior total. Worker e StatsCounter reais, KV em memória, sem rede.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import worker, { type Env } from "../workers/poll/src/index.ts";
import { StatsCounter } from "../workers/poll/src/stats-counter.ts";
import { deleteVotesAndAdjustStats } from "../scripts/lib/purge-vote-stats.ts";
import {
  listStatsDoPending,
  statsResyncSig,
  subtractStatsDo,
  type StatsResyncFetchFn,
} from "../scripts/lib/stats-do-resync.ts";
import { runKvPoll, type RemoteCtx } from "../scripts/lib/lgpd-remote.ts";
import { computeStatsFromVotes, rebuildStats } from "../scripts/rebuild-stats.ts";
import type { Brand } from "../scripts/lib/shared/poll-core.ts";
import { makeTrackedKv } from "./_helpers/make-tracked-kv.ts";

const SECRET = "test-admin-secret";
const EDITION = "260613";
const URL_BASE = "https://poll.test";

function setup() {
  const kv = makeTrackedKv();
  const instances = new Map<string, StatsCounter>();
  const doState = () => {
    const storage = new Map<string, unknown>();
    return {
      storage: {
        async get(key: string) { return structuredClone(storage.get(key)); },
        async put(key: string | Record<string, unknown>, value?: unknown) {
          const entries = typeof key === "string" ? [[key, value]] : Object.entries(key);
          for (const [k, v] of entries) storage.set(k as string, structuredClone(v));
        },
      },
      async blockConcurrencyWhile<T>(fn: () => Promise<T>) { return fn(); },
    } as unknown as DurableObjectState;
  };
  const counter = (name: string) => {
    if (!instances.has(name)) instances.set(name, new StatsCounter(doState()));
    return instances.get(name)!;
  };
  const statsNs = {
    idFromName: (name: string) => ({ toString: () => name }) as unknown as DurableObjectId,
    get: (id: DurableObjectId) => ({
      fetch: (url: RequestInfo, init?: RequestInit) => counter(id.toString()).fetch(new Request(url as string, init)),
    }),
  } as unknown as DurableObjectNamespace;
  const env: Env = {
    POLL: kv as unknown as KVNamespace,
    VOTE_DEDUP: {
      idFromName: (name: string) => name,
      get: () => ({ fetch: async () => new Response(JSON.stringify({ firstVote: true, confirmed: true })) }),
    } as unknown as DurableObjectNamespace,
    STATS_COUNTER: statsNs,
    POLL_SECRET: "test-secret",
    ADMIN_SECRET: SECRET,
    ALLOWED_ORIGINS: "*",
  };
  const call = (url: string, init?: RequestInit) => worker.fetch(new Request(url, init), env, {} as ExecutionContext);
  const ops = {
    get: (k: string) => kv.get(k),
    put: async (k: string, v: string) => { await kv.put(k, v); },
    delete: async (k: string) => { await kv.delete(k); },
    list: async (prefix: string) => (await kv.list({ prefix })).keys.map((k) => k.name),
  };
  const fetchFn: StatsResyncFetchFn = (url, init) => call(url, init as RequestInit);
  const target = { secret: SECRET, workerUrl: URL_BASE, fetchFn, put: ops.put };
  const down: StatsResyncFetchFn = async () => new Response('{"error":"not found"}', { status: 404 });
  const vote = async (email: string) => {
    assert.equal((await call(`${URL_BASE}/vote?email=${email}&edition=${EDITION}&choice=A`)).status, 200);
  };
  const total = async (edition = EDITION, brand: Brand = "diaria") => {
    const res = await call(`${URL_BASE}/stats?edition=${edition}&brand=${brand}`);
    return ((await res.json()) as { total: number }).total;
  };
  const doTotal = async (name = `diaria:${EDITION}`) => {
    const res = await counter(name).fetch(new Request("https://internal/stats"));
    return ((await res.json()) as { stats: { total: number } }).stats.total;
  };
  /** Votos gravados direto (KV + DO), pra qualquer marca/edição. */
  const seed = async (brand: Brand, edition: string, emails: string[]) => {
    const bp = brand === "diaria" ? "" : `${brand}:`;
    for (const email of emails) {
      await ops.put(`${bp}vote:${edition}:${email}`, JSON.stringify({ choice: "A", correct: true }));
      await counter(`${brand}:${edition}`).fetch(new Request("https://internal/increment", {
        method: "POST", body: JSON.stringify({ choice: "A", correct: true }),
      }));
    }
    const n = emails.length;
    await ops.put(`${bp}stats:${edition}`, JSON.stringify({ total: n, voted_a: n, voted_b: 0, correct_count: n }));
  };
  const purge = (keys: string[], bp = "", brand: Brand = "diaria", t = target) =>
    deleteVotesAndAdjustStats(ops, keys, bp, undefined, async (edition, delta) =>
      (await subtractStatsDo(brand, edition, delta, t)) === null);
  const rebuild = (extra: Partial<Parameters<typeof rebuildStats>[0]> = {}) =>
    rebuildStats({ edition: EDITION, brand: "diaria", execute: true, ops, doTarget: target, ...extra });
  return { kv, ops, call, vote, total, doTotal, seed, purge, rebuild, target, down, counter };
}

const emails = ["a@x.com", "b@x.com", "c@x.com"];
const voteKey = (email: string) => `vote:${EDITION}:${email}`;
const one = { total: 1, voted_a: 1, voted_b: 0, correct_count: 0 };

async function threeVotes(s: ReturnType<typeof setup>) {
  for (const e of emails) await s.vote(e);
  assert.equal(await s.total(), 3);
}

describe("purga: desconto no DO StatsCounter (#17331)", () => {
  it("/stats corrigido e o voto seguinte parte dele", async () => {
    const s = setup();
    await threeVotes(s);
    await s.purge([voteKey("a@x.com")]);
    assert.equal(await s.total(), 2);
    await s.vote("d@x.com");
    assert.equal(await s.total(), 3);
  });

  it("KV atrasado com DO certo: desconta do DO, não do espelho", async () => {
    const s = setup();
    await threeVotes(s);
    await s.ops.put(`stats:${EDITION}`, JSON.stringify({ total: 1, voted_a: 1, voted_b: 0, correct_count: 0 }));
    await s.purge([voteKey("a@x.com")]);
    assert.equal(await s.total(), 2);
  });

  it("resposta perdida depois do DO ajustado: a repetição não desconta duas vezes", async () => {
    const s = setup();
    await threeVotes(s);
    let calls = 0;
    const fetchFn: StatsResyncFetchFn = async (url, init) => {
      const res = await s.target.fetchFn(url, init);
      if (++calls === 1) throw new Error("timeout");
      return res;
    };
    assert.equal(await subtractStatsDo("diaria", EDITION, one, { ...s.target, fetchFn }), null);
    assert.equal(calls, 2);
    assert.equal(await s.doTotal(), 2);
  });

  it("DO nunca inicializado parte do KV, sem descontar duas vezes; nunca abaixo de zero", async () => {
    const s = setup();
    await s.ops.put(`stats:${EDITION}`, JSON.stringify({ total: 3, voted_a: 2, voted_b: 1, correct_count: 3 }));
    assert.equal(await subtractStatsDo("diaria", EDITION, one, s.target), null);
    assert.equal(await s.doTotal(), 2);
    assert.equal(await subtractStatsDo("diaria", EDITION, { ...one, total: 9, voted_a: 9 }, s.target), null);
    assert.deepEqual(JSON.parse((await s.ops.get(`stats:${EDITION}`))!), { total: 1, voted_a: 0, voted_b: 1, correct_count: 1 });
  });

  it("voto depois da falha não anula a correção; pendência só sai com o rebuild", async () => {
    const s = setup();
    await threeVotes(s);
    await s.purge([voteKey("a@x.com")], "", "diaria", { ...s.target, fetchFn: s.down });
    assert.equal(await s.total(), 2);
    await s.vote("d@x.com");
    assert.equal(await s.total(), 3, "KV corrigido + o voto novo, não o DO inflado");
    // Um desconto posterior bem-sucedido não espelha o DO ainda inflado.
    await s.purge([voteKey("b@x.com")]);
    assert.equal(await s.total(), 2);
    const [pending] = await listStatsDoPending("diaria", s.ops.list);
    assert.match(pending.message, /rebuild-stats\.ts --edition 260613 --execute/);
    assert.equal(await s.rebuild(), 0);
    assert.deepEqual(await listStatsDoPending("diaria", s.ops.list), []);
    assert.equal(await s.doTotal(), 2);
  });
});

describe("voto com a marca e recuperação zerada", () => {
  it("leitura da marca falhando: o voto conta uma vez e o espelho não é sobrescrito", async (t) => {
    const s = setup();
    t.mock.method(console, "error", () => {});
    const get = s.kv.get.bind(s.kv);
    t.mock.method(s.kv, "get", async (key: string, ...rest: unknown[]) => {
      if (key === `stats-do-stale:${EDITION}`) throw new Error("KV get falhou");
      return (get as (...a: unknown[]) => Promise<string | null>)(key, ...rest);
    });
    await s.vote("a@x.com");
    await s.vote("a@x.com");
    assert.equal(await s.doTotal(), 1);
    assert.equal(await s.ops.get(`stats:${EDITION}`), null);
  });

  it("só um voto, purga com DO fora: o comando impresso resolve sem --allow-zero", async () => {
    const s = setup();
    await s.vote("a@x.com");
    await s.purge([voteKey("a@x.com")], "", "diaria", { ...s.target, fetchFn: s.down });
    const [pending] = await listStatsDoPending("diaria", s.ops.list);
    assert.ok(!pending.command.includes("--allow-zero"));
    assert.equal(await s.rebuild(), 0);
    assert.equal(await s.doTotal(), 0);
    assert.deepEqual(await listStatsDoPending("diaria", s.ops.list), []);
  });

  it("recontagem ignora choice fora de A/B", () => {
    const stats = computeStatsFromVotes([{ choice: "A", correct: true }, { choice: "C" as "A", correct: true }]);
    assert.deepEqual(stats, { total: 1, voted_a: 1, voted_b: 0, correct_count: 1 });
  });
});

describe("marcas e ciclo da Clarice (#17382)", () => {
  for (const [brand, edition] of [["clarice", "2607-08"], ["clarice", EDITION], ["web", EDITION]] as const) {
    it(`${brand} ${edition}: desconta no KV e no DO da marca`, async () => {
      const s = setup();
      await s.seed(brand, edition, emails);
      await s.purge([`${brand}:vote:${edition}:a@x.com`], `${brand}:`, brand);
      assert.equal(await s.doTotal(`${brand}:${edition}`), 2);
      assert.equal(JSON.parse((await s.ops.get(`${brand}:stats:${edition}`))!).total, 2);
    });
  }

  it("edição não reconhecida avisa sem expor o e-mail", async (t) => {
    const s = setup();
    const warn = t.mock.method(console, "warn", () => {});
    await s.ops.put("vote:abc:a@x.com", "{}");
    await s.purge(["vote:abc:a@x.com"]);
    const text = String(warn.mock.calls[0]?.arguments[0]);
    assert.match(text, /"abc"/);
    assert.ok(!text.includes("a@x.com"));
  });
});

describe("rebuild-stats", () => {
  it("acerta o DO mesmo com o KV já corrigido", async () => {
    const s = setup();
    await threeVotes(s);
    await deleteVotesAndAdjustStats(s.ops, [voteKey("a@x.com")], "");
    assert.equal(await s.total(), 3, "o bug: KV menor, DO ainda ganha");
    assert.equal(await s.rebuild(), 0);
    assert.equal(await s.total(), 2);
  });

  it("voto durante a recontagem: DO recusa, nada é gravado", async () => {
    const s = setup();
    await threeVotes(s);
    const list = async (prefix: string) => {
      const keys = await s.ops.list(prefix);
      await s.vote("d@x.com");
      return keys;
    };
    assert.equal(await s.rebuild({ ops: { ...s.ops, list } }), 2);
    assert.equal(await s.total(), 4);
  });

  it("DO inacessível: grava o KV, marca pendência e sai 2", async () => {
    const s = setup();
    await threeVotes(s);
    await s.ops.delete(voteKey("a@x.com"));
    assert.equal(await s.rebuild({ doTarget: { ...s.target, fetchFn: s.down } }), 2);
    assert.equal(await s.total(), 2);
    assert.equal((await listStatsDoPending("diaria", s.ops.list)).length, 1);
  });

  it("zero votos com contador > 0 exige allowZero; erro de KV sai 2", async () => {
    const s = setup();
    await s.seed("diaria", EDITION, ["a@x.com"]);
    await s.ops.delete(voteKey("a@x.com"));
    assert.equal(await s.rebuild(), 2);
    assert.equal(await s.doTotal(), 1);
    assert.equal(await s.rebuild({ allowZero: true }), 0);
    assert.equal(await s.doTotal(), 0);
    const list = async () => { throw new Error("KV 500"); };
    assert.equal(await s.rebuild({ ops: { ...s.ops, list } }), 2);
  });

  it("assinatura errada é recusada sem tocar o DO", async () => {
    const s = setup();
    await s.seed("diaria", EDITION, ["a@x.com"]);
    const payload = JSON.stringify({ action: "subtract", brand: "diaria", edition: EDITION, opId: "x", delta: one });
    const res = await s.call(`${URL_BASE}/admin/stats-resync`, {
      method: "POST",
      body: JSON.stringify({ payload, sig: statsResyncSig("outro", payload) }),
    });
    assert.equal(res.status, 403);
    assert.equal(await s.doTotal(), 1);
  });
});

describe("esquecimento LGPD com stats semeado (#17331)", () => {
  async function run(s: ReturnType<typeof setup>, opts: { down?: boolean; secret?: boolean } = {}) {
    const original = globalThis.fetch;
    // KV REST falso, no formato documentado pela Cloudflare:
    // https://developers.cloudflare.com/api/resources/kv/subresources/namespaces/subresources/keys/methods/list/
    // (envelope `{ success, result: [{ name }] }`) e
    // https://developers.cloudflare.com/api/resources/kv/subresources/namespaces/subresources/values/methods/get/
    // (valor cru; chave ausente é 4xx).
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const value = url.pathname.match(/\/values\/(.+)$/)?.[1];
      if (!value) {
        const result = (await s.ops.list(url.searchParams.get("prefix") ?? "")).map((name) => ({ name }));
        return Response.json({ success: true, result });
      }
      const key = decodeURIComponent(value);
      if (init?.method === "PUT") await s.ops.put(key, String(init.body));
      else if (init?.method === "DELETE") await s.ops.delete(key);
      else {
        const v = await s.ops.get(key);
        return v === null ? new Response("", { status: 404 }) : new Response(v);
      }
      return Response.json({ success: true });
    }) as typeof fetch;
    try {
      return await runKvPoll({
        env: {
          CLOUDFLARE_ACCOUNT_ID: "acc",
          CLOUDFLARE_API_TOKEN: "tok",
          POLL_SECRET: "test-secret",
          ...(opts.secret === false ? {} : { ADMIN_SECRET: SECRET }),
        },
        subject: { emails: ["a@x.com"] },
        execute: true,
        pollFetch: async (url: string, init?: Parameters<StatsResyncFetchFn>[1]) => {
          if (String(url).endsWith("/admin/purge-score-do")) return Response.json({ ok: true });
          return opts.down ? s.down(url, init) : s.target.fetchFn(url, init);
        },
      } as unknown as RemoteCtx);
    } finally {
      globalThis.fetch = original;
    }
  }

  it("sucesso: DO e KV descontados", async () => {
    const s = setup();
    await s.seed("diaria", EDITION, emails);
    const r = await run(s);
    assert.notEqual(r.status, "falhou", r.detail);
    assert.equal(await s.doTotal(), 2);
    assert.equal(await s.total(), 2);
  });

  it("falha do DO: aviso com o comando, sem mudar o status, também na repetição", async () => {
    const s = setup();
    await s.seed("clarice", "2607-08", emails);
    for (let i = 0; i < 2; i++) {
      const r = await run(s, { down: true });
      assert.equal(r.status, i === 0 ? "ok" : "nada", r.detail);
      assert.match(r.detail, /--edition 2607-08 --brand clarice --execute/);
    }
    assert.equal(await s.total("2607-08", "clarice"), 2);
  });

  it("sem ADMIN_SECRET: não verificado com o comando, também na repetição", async () => {
    const s = setup();
    await s.seed("diaria", EDITION, emails);
    for (let i = 0; i < 2; i++) {
      const r = await run(s, { secret: false });
      assert.equal(r.status, "nao_verificado");
      assert.match(r.detail, /rebuild-stats\.ts --edition 260613 --execute/);
    }
    assert.equal(await s.total(), 2);
  });
});
