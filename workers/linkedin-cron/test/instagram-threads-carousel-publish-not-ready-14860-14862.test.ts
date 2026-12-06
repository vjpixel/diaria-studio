/**
 * instagram-threads-carousel-publish-not-ready-14860-14862.test.ts
 *
 * #14860 — carrossel do Instagram na DLQ com
 * `media_publish HTTP 400: Media ID is not available (parent_id=...)`
 * (27/11 `um`, 05/12 D1 da retrospectiva), apesar do poll de status do #7630.
 * #14862 — carrossel do Threads na DLQ com
 * `threads_publish HTTP 400: The requested resource does not exist
 * (type=OAuthException, code=24)` (03/12 `um`).
 *
 * Nos dois casos filhos e pai já estavam `FINISHED` no endpoint de status e o
 * 400 veio no PUBLISH. O fix repete o publish do MESMO container pai (nada
 * saiu num 400, então não duplica) com espera entre as tentativas, dentro do
 * teto pré-publish do #14219. Graph mockada; nenhuma chamada real.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

import {
  fireQueueEntry,
  CAROUSEL_PUBLISH_NOT_READY_MAX_ATTEMPTS,
  CAROUSEL_PUBLISH_NOT_READY_RETRY_MS,
  isInstagramMediaNotReadyError,
  isThreadsResourceNotReadyError,
} from "../src/dispatch.ts";
import type { QueueEntry } from "../src/index.ts";

function bodyOf(init: RequestInit | undefined): string {
  return init?.body instanceof URLSearchParams ? init.body.toString() : String(init?.body ?? "");
}

const IMAGES = [1, 2, 3, 4, 5].map((n) => `https://eia.diar.ia.br/img/um-${n}-4x5.jpg`);

function entry(channel: "instagram" | "threads"): QueueEntry {
  return {
    text: "Use Melhor: legenda do carrossel",
    image_url: null,
    image_urls: IMAGES,
    scheduled_at: "2026-12-03T09:00:00-03:00",
    destaque: "um",
    created_at: "2026-12-02T23:00:00.000Z",
    channel,
  };
}

const IG_CONFIG = {
  webhookUrl: "https://make.test/diaria",
  instagram: { igUserId: "ig-user", accessToken: "tok", apiVersion: "v25.0" },
};
const THREADS_CONFIG = {
  webhookUrl: "https://make.test/diaria",
  threads: { userId: "th-user", accessToken: "tok", apiVersion: "v1.0" },
};

// Corpos de erro como a Meta devolve (a DLQ guardou a mensagem; o code/subcode
// do IG vem da captura ao vivo do #7630).
const IG_NOT_READY = {
  error: {
    message: "Media ID is not available",
    type: "OAuthException",
    code: 9007,
    error_subcode: 2207027,
    error_user_msg: "The media is not ready for publishing, please wait for a moment",
  },
};
const THREADS_NOT_READY = {
  error: {
    message: "The requested resource does not exist",
    type: "OAuthException",
    code: 24,
    error_subcode: 4279009,
    fbtrace_id: "AxYz",
  },
};

let originalFetch: typeof globalThis.fetch;
let originalSetTimeout: typeof globalThis.setTimeout;
let delays: number[];
beforeEach(() => {
  originalFetch = globalThis.fetch;
  originalSetTimeout = globalThis.setTimeout;
  delays = [];
  // Espera instantânea; registra o tempo pedido.
  (globalThis as any).setTimeout = (fn: () => void, ms?: number) => { delays.push(ms ?? 0); fn(); return 0 as any; };
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  globalThis.setTimeout = originalSetTimeout;
});

/** Graph mockada: tudo `FINISHED`; o publish falha `notReadyTimes` vezes com
 * `notReadyBody` (ou `failBody`) e depois publica. */
function mockGraph(opts: {
  platform: "instagram" | "threads";
  notReadyTimes: number;
  failBody?: unknown;
}) {
  const g = { publishes: 0, containers: 0, publishBodies: [] as string[] };
  const notReady = opts.failBody ?? (opts.platform === "instagram" ? IG_NOT_READY : THREADS_NOT_READY);
  globalThis.fetch = (async (url: string | Request, init?: RequestInit) => {
    const u = typeof url === "string" ? url : url.url;
    const body = bodyOf(init);
    if (u.endsWith("/media_publish") || u.endsWith("/threads_publish")) {
      g.publishes++;
      g.publishBodies.push(body);
      if (g.publishes <= opts.notReadyTimes) return new Response(JSON.stringify(notReady), { status: 400 });
      return new Response(JSON.stringify({ id: `published-${g.publishes}` }), { status: 200 });
    }
    if (u.includes("fields=status_code")) return new Response(JSON.stringify({ status_code: "FINISHED" }), { status: 200 });
    if (u.includes("fields=status")) return new Response(JSON.stringify({ status: "FINISHED" }), { status: 200 });
    if (u.endsWith("/media") || u.endsWith("/threads")) {
      g.containers++;
      const isParent = body.includes("media_type=CAROUSEL");
      return new Response(JSON.stringify({ id: isParent ? "parent-1" : `child-${g.containers}` }), { status: 200 });
    }
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  return g;
}

for (const platform of ["instagram", "threads"] as const) {
  const config = platform === "instagram" ? IG_CONFIG : THREADS_CONFIG;
  const issue = platform === "instagram" ? "#14860" : "#14862";

  describe(`${issue} ${platform} carrossel: publish repete no 400 "ainda não disponível"`, () => {
    it("400 na 1ª tentativa e sucesso na 2ª: fired, mesmo pai, nenhum container recriado", async () => {
      const g = mockGraph({ platform, notReadyTimes: 1 });
      const out = await fireQueueEntry(entry(platform), config);
      assert.equal(out.status, "fired", JSON.stringify(out));
      assert.equal(out.postId, "published-2");
      assert.equal(g.publishes, 2);
      assert.equal(g.containers, IMAGES.length + 1, "5 filhos + 1 pai, criados uma vez só");
      for (const b of g.publishBodies) assert.equal(new URLSearchParams(b).get("creation_id"), "parent-1");
      assert.ok(delays.includes(CAROUSEL_PUBLISH_NOT_READY_RETRY_MS), "espera antes de repetir o publish");
    });

    it("400 em todas as tentativas: dlq após o teto, com as tentativas anteriores no reason", async () => {
      const g = mockGraph({ platform, notReadyTimes: Number.POSITIVE_INFINITY });
      const out = await fireQueueEntry(entry(platform), config);
      assert.equal(out.status, "dlq");
      assert.equal(g.publishes, CAROUSEL_PUBLISH_NOT_READY_MAX_ATTEMPTS);
      assert.equal(g.containers, IMAGES.length + 1);
      const reason = (out as { reason: string }).reason;
      assert.match(reason, /parent_id=parent-1/);
      assert.match(reason, new RegExp(`após ${CAROUSEL_PUBLISH_NOT_READY_MAX_ATTEMPTS} tentativas`));
      assert.match(reason, platform === "instagram" ? /Media ID is not available/ : /code=24/);
    });

    it("400 genérico (code 100) no publish: dlq sem repetir", async () => {
      const g = mockGraph({
        platform,
        notReadyTimes: Number.POSITIVE_INFINITY,
        failBody: { error: { message: "Invalid parameter", type: "OAuthException", code: 100 } },
      });
      const out = await fireQueueEntry(entry(platform), config);
      assert.equal(out.status, "dlq");
      assert.equal(g.publishes, 1);
      assert.doesNotMatch((out as { reason: string }).reason, /tentativas/);
    });

    it("sem orçamento pré-publish sobrando: não repete (o disparo fica abaixo do TTL do claim)", async () => {
      const realNow = Date.now;
      let fakeNow = realNow();
      const g = mockGraph({ platform, notReadyTimes: Number.POSITIVE_INFINITY });
      // Criar o pai "leva" 190 s: dos 200 s do teto sobram 10 s, menos que a
      // espera + o fetch mínimo de uma nova tentativa.
      const inner = globalThis.fetch;
      globalThis.fetch = (async (u: string | Request, i?: RequestInit) => {
        if (bodyOf(i).includes("media_type=CAROUSEL")) fakeNow += 190_000;
        return inner(u, i);
      }) as typeof fetch;
      Date.now = () => fakeNow;
      try {
        const out = await fireQueueEntry(entry(platform), config);
        assert.equal(out.status, "dlq");
        assert.equal(g.publishes, 1, "sem tempo para espera + fetch, não há 2ª tentativa");
      } finally {
        Date.now = realNow;
      }
    });
  });
}

describe("#14860/#14862 classificação do erro 'ainda não disponível'", () => {
  it("Instagram: code 9007, subcode 2207027 ou a mensagem da DLQ", () => {
    assert.equal(isInstagramMediaNotReadyError({ code: 9007 }), true);
    assert.equal(isInstagramMediaNotReadyError({ error_subcode: 2207027 }), true);
    assert.equal(isInstagramMediaNotReadyError({ message: "Media ID is not available" }), true);
    assert.equal(isInstagramMediaNotReadyError({ message: "Invalid parameter", code: 100 }), false);
    assert.equal(isInstagramMediaNotReadyError({ code: 190 }), false);
    assert.equal(isInstagramMediaNotReadyError(undefined), false);
  });
  it("Threads: code 24 ou a mensagem da DLQ", () => {
    assert.equal(isThreadsResourceNotReadyError({ code: 24 }), true);
    assert.equal(isThreadsResourceNotReadyError({ message: "The requested resource does not exist" }), true);
    assert.equal(isThreadsResourceNotReadyError({ message: "Invalid parameter", code: 100 }), false);
    assert.equal(isThreadsResourceNotReadyError(null), false);
  });
});

describe("#14862 Threads imagem única: code 24 no publish segue 1 tentativa (#3995)", () => {
  it("failed retriable, sem repetição dentro do disparo", async () => {
    const g = mockGraph({ platform: "threads", notReadyTimes: Number.POSITIVE_INFINITY });
    const out = await fireQueueEntry({ ...entry("threads"), image_urls: [IMAGES[0]] }, THREADS_CONFIG);
    assert.equal(out.status, "failed");
    assert.equal(g.publishes, 1);
  });
});
