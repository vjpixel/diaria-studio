/**
 * make-webhook-auth.test.ts (#3903)
 *
 * Testa o header `x-make-apikey` opcional adicionado ao POST do webhook
 * Make.com (`src/dispatch.ts::fireLinkedIn`, compartilhado entre o cron path
 * (`fire.ts`) e o alarm path (`durable-object.ts`)) — reativa o
 * `authenticationMethod` que o scenario Make ANTERIOR (2270381) já tinha
 * configurado. #16388: a migração incremental acabou. Sem
 * `MAKE_WEBHOOK_API_KEY` a entry vai pra DLQ e o webhook não é chamado.
 *
 * Cobertura:
 *   - fireQueueEntry (unit): apiKey presente/ausente, target diaria e pixel
 *   - fireDueItems (cron path, via env.MAKE_WEBHOOK_API_KEY): header end-to-end
 *   - handleEnqueue: captura de MAKE_WEBHOOK_API_KEY no DO arm payload
 *   - alarm() (Durable Object): payload.webhookApiKey chega no header do fetch
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";

import workerDefault, {
  buildQueueKey,
  __test__,
  type Env,
  type QueueEntry,
} from "../src/index.ts";
import { fireQueueEntry } from "../src/dispatch.ts";
import { LinkedInScheduler, type DoStoredPayload } from "../src/durable-object.ts";

// ── In-memory KV mock (mesmo padrão de test/index.test.ts) ─────────────────

type KVValue = string;
class MockKV {
  store = new Map<string, KVValue>();
  async get(key: string): Promise<string | null> {
    return this.store.has(key) ? (this.store.get(key) as string) : null;
  }
  async put(key: string, value: string): Promise<void> {
    this.store.set(key, value);
  }
  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }
  async list(opts: { prefix?: string }): Promise<{ keys: { name: string }[]; list_complete: true }> {
    const prefix = opts.prefix ?? "";
    const names = Array.from(this.store.keys()).filter((k) => k.startsWith(prefix));
    names.sort();
    return { keys: names.map((name) => ({ name })), list_complete: true };
  }
}

function mkEnv(overrides: Partial<Env> = {}): { env: Env; kv: MockKV } {
  const kv = new MockKV();
  const env = {
    LINKEDIN_QUEUE: kv as unknown as KVNamespace,
    DIARIA_TOKEN: "secret-token",
    MAKE_WEBHOOK_URL: "https://make.test/diaria",
    ...overrides,
  } as Env;
  return { env, kv };
}

function authedRequest(url: string, init?: RequestInit, token = "secret-token"): Request {
  const headers = new Headers(init?.headers);
  headers.set("X-Diaria-Token", token);
  return new Request(url, { ...init, headers });
}

// ── Minimal DO storage mock pra testes de alarm() isolados (sem concorrência) ──

class SimpleDOStorage {
  store = new Map<string, unknown>();
  async get<T>(key: string): Promise<T | undefined> {
    return this.store.has(key) ? (this.store.get(key) as T) : undefined;
  }
  async put<T>(key: string, value: T): Promise<void> {
    this.store.set(key, value);
  }
  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }
  async deleteAll(): Promise<void> {
    this.store.clear();
  }
  async setAlarm(_ms: number): Promise<void> {}
  async deleteAlarm(): Promise<void> {}
}
class SimpleDOState {
  storage = new SimpleDOStorage();
  blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T> {
    return fn();
  }
}

// ── DO namespace mock que só captura o body de POST /arm ────────────────────

function mkCapturingDONamespace(): {
  namespace: DurableObjectNamespace;
  armPayloads: Array<DoStoredPayload & { scheduledAtMs: number }>;
} {
  const armPayloads: Array<DoStoredPayload & { scheduledAtMs: number }> = [];
  const namespace = {
    idFromName: (name: string) => ({ toString: () => name, name, equals: () => false }),
    get: (_id: { name: string }) => ({
      fetch: async (url: string | Request, init?: RequestInit) => {
        const u = typeof url === "string" ? url : url.url;
        if (u.endsWith("/arm") && init?.body) {
          armPayloads.push(JSON.parse(init.body as string));
        }
        return new Response(JSON.stringify({ armed: true }), { status: 200 });
      },
    }),
    idFromString: (id: string) => ({ toString: () => id, name: id, equals: () => false }),
    newUniqueId: () => ({ toString: () => "unique", name: "unique", equals: () => false }),
    jurisdiction: () => namespace,
  } as unknown as DurableObjectNamespace;
  return { namespace, armPayloads };
}

// ── fireQueueEntry (unit) ────────────────────────────────────────────────────

describe("#3903 fireQueueEntry: header x-make-apikey no POST ao webhook Make", () => {
  let originalFetch: typeof globalThis.fetch;
  let capturedHeaders: HeadersInit | undefined;
  beforeEach(() => {
    originalFetch = globalThis.fetch;
    capturedHeaders = undefined;
  });

  function mkEntry(overrides: Partial<QueueEntry> = {}): QueueEntry {
    return {
      text: "x",
      image_url: null,
      scheduled_at: new Date().toISOString(),
      destaque: "d1",
      created_at: new Date().toISOString(),
      ...overrides,
    };
  }

  it("apiKey presente: header x-make-apikey vai no fetch (target=diaria)", async () => {
    globalThis.fetch = (async (_url: string | Request, init?: RequestInit) => {
      capturedHeaders = init?.headers;
      return new Response("", { status: 200 });
    }) as typeof fetch;
    try {
      const outcome = await fireQueueEntry(mkEntry(), {
        webhookUrl: "https://make.test/diaria",
        apiKey: "wk-secret-1",
      });
      assert.equal(outcome.status, "fired");
      const headers = capturedHeaders as Record<string, string>;
      assert.equal(headers["x-make-apikey"], "wk-secret-1");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("apiKey ausente: dlq com motivo e nenhum fetch (#16388)", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response("", { status: 200 });
    }) as typeof fetch;
    try {
      const outcome = await fireQueueEntry(mkEntry(), { webhookUrl: "https://make.test/diaria" });
      assert.equal(outcome.status, "dlq");
      assert.match((outcome as { reason: string }).reason, /MAKE_WEBHOOK_API_KEY ausente/);
      assert.equal(calls, 0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("apiKey presente + webhook_target=pixel: header também vai na URL do pixel", async () => {
    globalThis.fetch = (async (_url: string | Request, init?: RequestInit) => {
      capturedHeaders = init?.headers;
      return new Response("", { status: 200 });
    }) as typeof fetch;
    try {
      const outcome = await fireQueueEntry(
        mkEntry({ webhook_target: "pixel", action: "comment", parent_destaque: "d1" }),
        {
          webhookUrl: "https://make.test/diaria",
          pixelWebhookUrl: "https://make.test/pixel",
          apiKey: "wk-secret-pixel",
        },
      );
      assert.equal(outcome.status, "fired");
      const headers = capturedHeaders as Record<string, string>;
      assert.equal(headers["x-make-apikey"], "wk-secret-pixel");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

// ── fireDueItems (cron path) — header end-to-end via env ────────────────────

describe("#3903 fireDueItems (cron): env.MAKE_WEBHOOK_API_KEY chega no header do POST", () => {
  let originalFetch: typeof globalThis.fetch;
  let capturedHeaders: HeadersInit | undefined;
  beforeEach(() => {
    originalFetch = globalThis.fetch;
    capturedHeaders = undefined;
  });

  it("MAKE_WEBHOOK_API_KEY setado no env → header presente", async () => {
    globalThis.fetch = (async (_url: string | Request, init?: RequestInit) => {
      capturedHeaders = init?.headers;
      return new Response("", { status: 200 });
    }) as typeof fetch;
    const { env, kv } = mkEnv({ MAKE_WEBHOOK_API_KEY: "env-secret-key" });
    const past = new Date(Date.now() - 60_000).toISOString();
    const entry: QueueEntry = {
      text: "post",
      image_url: null,
      scheduled_at: past,
      destaque: "d1",
      created_at: past,
      retry_count: 0,
    };
    kv.store.set(buildQueueKey(past, "uuid-apikey-present"), JSON.stringify(entry));
    try {
      const result = await __test__.fireDueItems(env);
      assert.equal(result.fired, 1);
      const headers = capturedHeaders as Record<string, string>;
      assert.equal(headers["x-make-apikey"], "env-secret-key");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("MAKE_WEBHOOK_API_KEY ausente do env → entry vai pra DLQ com motivo, sem fetch (#16388)", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response("", { status: 200 });
    }) as typeof fetch;
    const { env, kv } = mkEnv(); // sem MAKE_WEBHOOK_API_KEY
    const past = new Date(Date.now() - 60_000).toISOString();
    const entry: QueueEntry = {
      text: "post",
      image_url: null,
      scheduled_at: past,
      destaque: "d2",
      created_at: past,
      retry_count: 0,
    };
    kv.store.set(buildQueueKey(past, "uuid-apikey-absent"), JSON.stringify(entry));
    try {
      const result = await __test__.fireDueItems(env);
      assert.equal(result.fired, 0);
      assert.equal(calls, 0);
      const dlq = [...kv.store].find(([k]) => k.startsWith("dlq:"));
      assert.match(dlq?.[1] ?? "", /MAKE_WEBHOOK_API_KEY ausente/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

// ── handleEnqueue: captura MAKE_WEBHOOK_API_KEY no DO arm payload ───────────

describe("#3903 handleEnqueue: captura MAKE_WEBHOOK_API_KEY no DO arm payload", () => {
  it("env com MAKE_WEBHOOK_API_KEY → armPayload.webhookApiKey presente", async () => {
    const { env } = mkEnv({ MAKE_WEBHOOK_API_KEY: "enqueue-secret" });
    const { namespace, armPayloads } = mkCapturingDONamespace();
    (env as Env).LINKEDIN_SCHEDULER = namespace;

    const body = {
      text: "Post",
      image_url: null,
      scheduled_at: "2026-12-01T12:00:00Z",
      destaque: "d1",
    };
    const req = authedRequest("https://w.test/queue", {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "Content-Type": "application/json" },
    });
    const res = await workerDefault.fetch(req, env);
    assert.equal(res.status, 202);
    assert.equal(armPayloads.length, 1);
    assert.equal(armPayloads[0].webhookApiKey, "enqueue-secret");
  });

  it("env sem MAKE_WEBHOOK_API_KEY → armPayload.webhookApiKey OMITIDO (não undefined explícito)", async () => {
    const { env } = mkEnv(); // sem MAKE_WEBHOOK_API_KEY
    const { namespace, armPayloads } = mkCapturingDONamespace();
    (env as Env).LINKEDIN_SCHEDULER = namespace;

    const body = {
      text: "Post",
      image_url: null,
      scheduled_at: "2026-12-01T12:00:00Z",
      destaque: "d1",
    };
    const req = authedRequest("https://w.test/queue", {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "Content-Type": "application/json" },
    });
    const res = await workerDefault.fetch(req, env);
    assert.equal(res.status, 202);
    assert.equal(armPayloads.length, 1);
    assert.ok(!("webhookApiKey" in armPayloads[0]));
  });
});

// ── alarm() (Durable Object): payload.webhookApiKey chega no header ────────

describe("#3903 alarm(): payload.webhookApiKey chega no header x-make-apikey do fetch", () => {
  let originalFetch: typeof globalThis.fetch;
  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  it("payload com webhookApiKey → header presente no POST disparado pelo alarm", async () => {
    let capturedHeaders: HeadersInit | undefined;
    globalThis.fetch = (async (_url: string | Request, init?: RequestInit) => {
      capturedHeaders = init?.headers;
      return new Response("", { status: 200 });
    }) as typeof fetch;

    const state = new SimpleDOState();
    const scheduler = new LinkedInScheduler(state as unknown as DurableObjectState);
    const payload: DoStoredPayload = {
      key: "queue:test:uuid-alarm-apikey",
      entry: {
        text: "post",
        image_url: null,
        scheduled_at: new Date().toISOString(),
        destaque: "d1",
        created_at: new Date().toISOString(),
      },
      webhookUrl: "https://make.test/diaria",
      webhookApiKey: "alarm-secret",
    };
    await state.storage.put("payload", payload);

    try {
      await scheduler.alarm();
      const fired = await state.storage.get<boolean>("fired");
      assert.equal(fired, true);
      const headers = capturedHeaders as Record<string, string>;
      assert.equal(headers["x-make-apikey"], "alarm-secret");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("payload SEM webhookApiKey usa a chave do env do DO (armado antes de a chave existir)", async () => {
    let capturedHeaders: HeadersInit | undefined;
    globalThis.fetch = (async (_url: string | Request, init?: RequestInit) => {
      capturedHeaders = init?.headers;
      return new Response("", { status: 200 });
    }) as typeof fetch;

    const state = new SimpleDOState();
    const scheduler = new LinkedInScheduler(state as unknown as DurableObjectState, { MAKE_WEBHOOK_API_KEY: "env-do-key" });
    const payload: DoStoredPayload = {
      key: "queue:test:uuid-alarm-noapikey",
      entry: {
        text: "post",
        image_url: null,
        scheduled_at: new Date().toISOString(),
        destaque: "d2",
        created_at: new Date().toISOString(),
      },
      webhookUrl: "https://make.test/diaria",
    };
    await state.storage.put("payload", payload);

    try {
      await scheduler.alarm();
      assert.equal(await state.storage.get<boolean>("fired"), true);
      assert.equal((capturedHeaders as Record<string, string>)["x-make-apikey"], "env-do-key");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("#16503 alarm(): a chave do env vence a do payload", () => {
  async function fire(envKey: string | undefined, payloadKey: string | undefined) {
    const originalFetch = globalThis.fetch;
    const sent: Array<string | undefined> = [];
    globalThis.fetch = (async (_url: string | Request, init?: RequestInit) => {
      sent.push((init?.headers as Record<string, string>)["x-make-apikey"]);
      return new Response("", { status: 200 });
    }) as typeof fetch;
    const state = new SimpleDOState();
    const scheduler = new LinkedInScheduler(state as unknown as DurableObjectState, { MAKE_WEBHOOK_API_KEY: envKey });
    const now = new Date().toISOString();
    await state.storage.put("payload", {
      key: "queue:test:uuid-16503",
      entry: { text: "post", image_url: null, scheduled_at: now, destaque: "d1", created_at: now },
      webhookUrl: "https://make.example.com/diaria",
      ...(payloadKey !== undefined && { webhookApiKey: payloadKey }),
    } satisfies DoStoredPayload);
    try {
      await scheduler.alarm();
    } finally {
      globalThis.fetch = originalFetch;
    }
    return sent;
  }

  it("alarm armado com chave antiga usa a do env", async () => {
    assert.deepEqual(await fire("nova", "antiga"), ["nova"]);
  });
  it("chave vazia no payload usa a do env", async () => {
    assert.deepEqual(await fire("nova", ""), ["nova"]);
  });
  it("env vazio cai na chave do payload", async () => {
    assert.deepEqual(await fire("", "do-payload"), ["do-payload"]);
  });
  it("as duas vazias: nenhum fetch", async () => {
    assert.deepEqual(await fire("", ""), []);
  });
});
