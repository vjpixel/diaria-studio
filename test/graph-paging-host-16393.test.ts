/**
 * test/graph-paging-host-16393.test.ts (#16393)
 *
 * `paging.next` só é seguido na origem pedida e sem o `access_token` da query.
 * Toda rede é `fetch` injetado. Formato `{ data, paging: { next } }`:
 * https://developers.facebook.com/docs/graph-api/results
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { safeNextPageUrl } from "../scripts/lib/shared/meta-graph.ts";
import { fetchGraphPosts } from "../scripts/mandala-semana.ts";
import { fetchInstagramFeed, fetchThreadsFeed } from "../scripts/lib/social-feed-fetch.ts";
import { listThreadsProfilePosts } from "../scripts/lib/threads-personal-video.ts";
import { coletarMeta } from "../scripts/lib/anuncios-coleta.ts";
import {
  fetchMetaAdsChannelMetrics,
  fetchMetaAdsCompleteRegistrationDaily,
} from "../scripts/lib/ads-campaign-economics-fetch.ts";

const FOREIGN = "https://example.com/next?access_token=SEGREDO";

/** 1ª chamada devolve `next`; as seguintes, página vazia. Guarda as URLs. */
function pager(next: string) {
  const urls: string[] = [];
  const fetchImpl = async (url: string | URL | Request) => {
    urls.push(String(url));
    const data = [{ id: "1", permalink: "https://example.com/p/1", timestamp: "2030-01-01T00:00:00+0000" }];
    return new Response(JSON.stringify(urls.length === 1 ? { data, paging: { next } } : { data: [] }));
  };
  return { urls, fetchImpl: fetchImpl as typeof fetch };
}

/** Cada leitor devolve o texto do erro (ou `null`) depois de paginar. */
const readers: Array<[string, string, (f: typeof fetch) => Promise<string | null>]> = [
  [
    "mandala-semana",
    "https://graph.facebook.com",
    async (f) => (await fetchGraphPosts("2029-01-01T00:00:00Z", { id: "1", token: "SEGREDO" }, f)).error,
  ],
  [
    "social-feed (Instagram)",
    "https://graph.facebook.com",
    async (f) =>
      (await fetchInstagramFeed("2029-01-01T00:00:00Z", { INSTAGRAM_BUSINESS_ACCOUNT_ID: "1", INSTAGRAM_ACCESS_TOKEN: "SEGREDO" }, f)).error,
  ],
  [
    "social-feed (Threads)",
    "https://graph.threads.net",
    async (f) => (await fetchThreadsFeed("2029-01-01T00:00:00Z", { THREADS_USER_ID: "1", THREADS_ACCESS_TOKEN: "SEGREDO" }, f)).error,
  ],
  [
    "threads-personal-video",
    "https://graph.threads.net",
    async (f) =>
      listThreadsProfilePosts({ creds: { userId: "1", accessToken: "SEGREDO", apiVersion: "v1.0" }, sinceIso: "2029-01-01T00:00:00Z", fetch: f }).then(
        () => null,
        (e: Error) => e.message,
      ),
  ],
  [
    "anuncios-coleta",
    "https://graph.facebook.com",
    async (f) => {
      const r = await coletarMeta({ fetchImpl: f, accessToken: "SEGREDO", contaId: "1" }, { de: "2030-01-01", ate: "2030-01-02" });
      return r.ok ? null : r.erro;
    },
  ],
  [
    "ads insights",
    "https://graph.facebook.com",
    async (f) => (await fetchMetaAdsChannelMetrics(f, "SEGREDO", { campaignIds: ["1"] })).error,
  ],
  [
    "ads complete_registration",
    "https://graph.facebook.com",
    async (f) => (await fetchMetaAdsCompleteRegistrationDaily(f, "SEGREDO", { campaignIds: ["1"] })).error,
  ],
];

describe("#16393 safeNextPageUrl", () => {
  it("tira o access_token e mantém o cursor", () => {
    assert.equal(
      safeNextPageUrl("https://graph.facebook.com/v25.0/x?after=c&access_token=SEGREDO"),
      "https://graph.facebook.com/v25.0/x?after=c",
    );
  });
  it("outra origem ou texto inválido lança, sem citar a query", () => {
    assert.throws(() => safeNextPageUrl(FOREIGN), (e: Error) => /fora de/.test(e.message) && !e.message.includes("SEGREDO"));
    assert.throws(() => safeNextPageUrl("p2"), /não é uma URL/);
  });
});

describe("#16393 leitores paginados", () => {
  for (const [name, origin, read] of readers) {
    it(`${name}: outra origem não é chamada e vira erro`, async () => {
      const p = pager(FOREIGN);
      const error = await read(p.fetchImpl);
      assert.match(error ?? "", /paging\.next fora de/);
      assert.ok(!(error ?? "").includes("SEGREDO"));
      assert.equal(p.urls.length, 1);
    });
    it(`${name}: mesma origem é seguida sem access_token na URL`, async () => {
      const p = pager(`${origin}/v1.0/next?after=c&access_token=SEGREDO`);
      assert.equal(await read(p.fetchImpl), null);
      assert.equal(p.urls.length, 2);
      assert.ok(p.urls.every((u) => !u.includes("SEGREDO")));
    });
  }
});

// As duas origens do Threads: https://developers.facebook.com/documentation/threads/overview
describe("#16393 Threads: graph.threads.com também é seguido", () => {
  for (const [name, , read] of readers.filter(([, origin]) => origin === "https://graph.threads.net")) {
    it(name, async () => {
      const p = pager("https://graph.threads.com/v1.0/next?after=c&access_token=SEGREDO");
      assert.equal(await read(p.fetchImpl), null);
      assert.equal(p.urls.length, 2);
      assert.ok(!p.urls[1].includes("SEGREDO"));
    });
  }
});
