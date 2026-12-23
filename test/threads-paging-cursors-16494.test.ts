/**
 * test/threads-paging-cursors-16494.test.ts (#16494)
 *
 * Leitura de posts do Threads sem `paging.next`. Toda rede é `fetch` injetado.
 * Formato `{ data, paging: { cursors: { before, after }, next } }`:
 *   - exemplos da documentação, só com `cursors`:
 *     https://developers.facebook.com/docs/threads/retrieve-and-discover-posts/retrieve-posts
 *   - `after` como parâmetro da paginação por cursor da Graph:
 *     https://developers.facebook.com/docs/graph-api/results
 *   - resposta real de 23/12/2026 (GET `/{user-id}/threads?limit=2`): `paging`
 *     veio com `cursors{before,after}` E `next`.
 *   - GET real do revisor da PR #16544: a última página vem sem `next`, e o
 *     pedido seguinte devolve `data: []` sem `paging`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { fetchThreadsFeed } from "../scripts/lib/social-feed-fetch.ts";
import { listThreadsProfilePosts, threadsProfilePreflight } from "../scripts/lib/threads-personal-video.ts";

const SINCE = "2029-01-01T00:00:00Z";
const ENV = { THREADS_USER_ID: "1", THREADS_ACCESS_TOKEN: "t" };
const CREDS = { userId: "1", accessToken: "t", apiVersion: "v1.0" };

function posts(n: number, prefix: string) {
  return Array.from({ length: n }, (_, i) => ({
    id: `${prefix}${i}`,
    permalink: `https://example.com/p/${prefix}${i}`,
    timestamp: "2030-01-01T00:00:00+0000",
    media_type: "TEXT_POST",
    text: "x",
  }));
}

/** Uma página por chamada; depois da última, `{ data: [] }`. */
function pager(...bodies: unknown[]) {
  const urls: string[] = [];
  const fetchImpl = (async (url: string | URL | Request) => {
    urls.push(String(url));
    return new Response(JSON.stringify(bodies[urls.length - 1] ?? { data: [] }));
  }) as typeof fetch;
  return { urls, fetchImpl };
}

const onlyAfter = (data: unknown[], after: string) => ({ data, paging: { cursors: { before: "b", after } } });

const readers = [
  [
    "social-feed",
    async (f: typeof fetch) => {
      const r = await fetchThreadsFeed(SINCE, ENV, f);
      assert.equal(r.error, null);
      return { ids: r.items.map((i) => i.id), coveredSince: r.coveredSince };
    },
  ],
  [
    "threads-personal-video",
    async (f: typeof fetch) => ({
      ids: (await listThreadsProfilePosts({ creds: CREDS, sinceIso: SINCE, fetch: f })).map((p) => p.id),
      coveredSince: null,
    }),
  ],
] as const;

describe("#16494 páginas ligadas só por cursors.after", () => {
  for (const [name, read] of readers) {
    for (const size of [50, 1]) {
      it(`${name}: as duas são lidas (1ª com ${size} post(s))`, async () => {
        const p = pager(onlyAfter(posts(size, "a"), "c1"), onlyAfter(posts(1, "z"), "c2"));
        const r = await read(p.fetchImpl);
        assert.equal(r.ids.length, size + 1);
        assert.ok(r.ids.includes("z0"));
        assert.equal(new URL(p.urls[1]).searchParams.get("after"), "c1");
      });
    }
  }
});

describe("#16494 página cheia sem next nem after é leitura parcial", () => {
  it("social-feed: não cobre desde sempre", async () => {
    const r = await fetchThreadsFeed(SINCE, ENV, pager({ data: posts(50, "a") }).fetchImpl);
    assert.equal(r.items.length, 50);
    assert.equal(r.coveredSince, "2030-01-01T00:00:00.000Z");
  });
  it("social-feed: página incompleta sem paging é o fim", async () => {
    const r = await fetchThreadsFeed(SINCE, ENV, pager({ data: posts(2, "a") }).fetchImpl);
    assert.equal(r.coveredSince, "1970-01-01T00:00:00.000Z");
  });
  it("threads-personal-video: a conferência de duplicata não libera o envio", async () => {
    await assert.rejects(
      threadsProfilePreflight({
        creds: CREDS,
        sinceIso: SINCE,
        markers: ["utm_campaign=290101"],
        fetch: pager({ data: posts(50, "a") }).fetchImpl,
        now: () => new Date(SINCE),
      }),
      (e: Error & { failure?: string }) => e.failure === "read-failed" && /leitura parcial/.test(e.message),
    );
  });
});

describe("#16494 teto de páginas da leitura do perfil", () => {
  const four = (last: number) => [
    { data: posts(50, "a"), paging: { next: "https://graph.threads.net/v1.0/n?after=1" } },
    { data: posts(50, "b"), paging: { next: "https://graph.threads.net/v1.0/n?after=2" } },
    { data: posts(50, "c"), paging: { next: "https://graph.threads.net/v1.0/n?after=3" } },
    onlyAfter(posts(last, "d"), "c4"),
  ];
  const read = (f: typeof fetch) => listThreadsProfilePosts({ creds: CREDS, sinceIso: SINCE, fetch: f });

  it("4ª página incompleta: o pedido que confirma o fim vem vazio e a leitura passa", async () => {
    const p = pager(...four(3));
    assert.equal((await read(p.fetchImpl)).length, 153);
    assert.equal(p.urls.length, 5);
  });
  it("4ª página incompleta seguida de mais posts: falha", async () => {
    await assert.rejects(read(pager(...four(3), { data: posts(1, "e") }).fetchImpl), /mais de 4 páginas/);
  });
  it("4ª página cheia com after: falha sem pedir a 5ª", async () => {
    const p = pager(...four(50));
    await assert.rejects(read(p.fetchImpl), /mais de 4 páginas/);
    assert.equal(p.urls.length, 4);
  });
});
