/**
 * test/facebook-delete-confirm-16470.test.ts (#16470)
 *
 * Reagendamento (semanal e de destaque): `DELETE` sem 2xx só conta como
 * apagado com a ausência provada. Toda rede é `fetch` injetado.
 *
 * Formatos de resposta:
 * - `code 100` + `error_subcode 33` ("does not exist, cannot be loaded due to
 *   missing permissions, or does not support this operation"), `code 100` sem
 *   subcódigo (parâmetro inválido) e `code 200` (permissão):
 *   https://developers.facebook.com/documentation/business-messaging/messenger-platform/error-codes
 * - `{page}_{post}` inexistente → 400 `code 10` sem `error_subcode`
 *   (`OAuthException`), id solto inexistente → 400 100/33, `/scheduled_posts` e
 *   `/published_posts` → 200: GET real em 23/12/2026, Graph v25.0. A resposta a
 *   um post apagado depois de existir NÃO foi medida.
 * - `DELETE /{post-id}` → `{ success }`, itens `id`/`scheduled_publish_time` de
 *   `/scheduled_posts`:
 *   https://developers.facebook.com/docs/graph-api/reference/page-post/
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  cancelAndRecordReschedule,
  deleteFacebookScheduledPost,
  planWeeklyReschedule,
} from "../scripts/lib/weekly-social-reschedule.ts";
import { lookupFacebookPostPresence } from "../scripts/lib/facebook-publish-retry.ts";
import {
  executeDestaqueReschedule,
  planDestaqueReschedule,
  type RescheduleDeps,
} from "../scripts/lib/edition-destaque-reschedule.ts";
import type { PostEntry } from "../scripts/lib/social-published-store.ts";

const AT = "2030-01-01T12:00:00Z";
const AT_UNIX = Date.parse(AT) / 1000;
const context = { pageId: "page1", scheduledAt: AT };

const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status });
const graphError = (code: number, error_subcode?: number) =>
  json({ error: { message: "erro", type: "GraphMethodException", code, ...(error_subcode ? { error_subcode } : {}) } }, 400);
const missing = () => graphError(100, 33);
const lost = (): Response => {
  throw new TypeError("fetch failed");
};

const code10 = () => json({ error: { message: "erro", type: "OAuthException", code: 10 } }, 400);
const refused = () => graphError(200);

function graph(o: { del: () => Response; getPost?: () => Response; scheduled?: () => Response; published?: () => Response }) {
  const calls: string[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const u = new URL(String(url));
    assert.equal(u.searchParams.has("access_token"), false, "token nunca na query string");
    if (init?.method === "DELETE") {
      calls.push("delete");
      return o.del();
    }
    if (u.pathname.endsWith("/scheduled_posts")) {
      calls.push("list");
      return (o.scheduled ?? (() => json({ data: [] })))();
    }
    if (u.pathname.endsWith("/published_posts")) {
      calls.push("published");
      return (o.published ?? (() => json({ data: [] })))();
    }
    calls.push("get");
    return (o.getPost ?? missing)();
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

const run = (g: ReturnType<typeof graph>) => deleteFacebookScheduledPost("fb_old", "tok", "v25.0", context, g.fetchImpl);
const stillListed = () => json({ data: [{ id: "fb_old", scheduled_publish_time: AT_UNIX }] });

describe("#16470 deleteFacebookScheduledPost", () => {
  it("2xx: apagado, sem consulta", async () => {
    const g = graph({ del: () => json({ success: true }) });
    assert.deepEqual(await run(g), { alreadyGone: false });
    assert.deepEqual(g.calls, ["delete"]);
  });

  const exists = () => json({ id: "fb_old" });
  for (const [name, del] of [
    ["code 100 sem subcódigo", () => graphError(100)],
    ["code 200 (permissão)", () => graphError(200)],
    ["200 com success: false", () => json({ success: false })],
    ["200 com corpo vazio", () => new Response("")],
  ] as const) {
    it(`${name}: consulta a página; presente lança, ausente segue`, async () => {
      const g = graph({ del, getPost: exists });
      await assert.rejects(run(g), /segue na página/);
      assert.deepEqual(g.calls, ["delete", "get"]);
      const gone = graph({ del });
      await run(gone);
      assert.deepEqual(gone.calls, ["delete", "get", "list", "published"]);
    });
  }

  it("100/33 com o post ainda na lista de agendados: lança", async () => {
    await assert.rejects(run(graph({ del: missing, scheduled: stillListed })), /não confirmado: o post segue na página/);
  });

  it("100/33, lista com outro post no mesmo horário ou incompleta: inconclusivo, lança", async () => {
    const sameTime = () => json({ data: [{ id: "page1_9", scheduled_publish_time: AT_UNIX }] });
    await assert.rejects(run(graph({ del: missing, scheduled: sameTime })), /inconclusiva/);
    const paged = () => json({ data: [], paging: { next: "https://graph.facebook.com/next" } });
    await assert.rejects(run(graph({ del: missing, scheduled: paged })), /inconclusiva/);
  });

  it("100/33 e 404 com ausência confirmada: alreadyGone", async () => {
    assert.deepEqual(await run(graph({ del: missing })), { alreadyGone: true });
    assert.deepEqual(await run(graph({ del: () => new Response("", { status: 404 }) })), { alreadyGone: true });
  });

  it("code 10 com as duas listas ok: ausência confirmada", async () => {
    const g = graph({ del: code10, getPost: code10 });
    assert.deepEqual(await run(g), { alreadyGone: true });
    assert.deepEqual(g.calls, ["delete", "get", "list", "published"]);
  });

  for (const [name, over] of [
    ["/published_posts recusado", { published: refused }],
    ["/scheduled_posts recusado", { scheduled: refused }],
  ] as const) {
    it(`code 10 com ${name}: lança`, async () => {
      await assert.rejects(run(graph({ del: code10, getPost: code10, ...over })), /inconclusiva/);
    });
  }

  it("code 10 com o id ainda na lista: o post existe", async () => {
    await assert.rejects(run(graph({ del: code10, getPost: code10, scheduled: stillListed })), /segue na página/);
  });

  it("404 sem confirmação: lança", async () => {
    const g = graph({ del: () => new Response("", { status: 404 }), getPost: () => graphError(200) });
    await assert.rejects(run(g), /inconclusiva/);
  });

  for (const [name, del] of [
    ["exceção do fetch", lost],
    ["5xx", () => new Response("boom", { status: 500 })],
  ] as const) {
    it(`resposta perdida (${name}): ausente conta como apagado; presente lança`, async () => {
      assert.deepEqual(await run(graph({ del })), { alreadyGone: false });
      await assert.rejects(run(graph({ del, getPost: () => json({ id: "fb_old" }) })), /segue na página/);
    });
  }
});

describe("#16470 semanal: sem confirmação para e mantém a entrada", () => {
  for (const [name, del, status] of [
    ["code 100 sem subcódigo", () => graphError(100), "cancelling"],
    ["100/33 ainda agendado", missing, "cancelling"],
  ] as const) {
    it(name, async () => {
      let posts: PostEntry[] = [
        { platform: "facebook", page: "diaria", destaque: "weekly-clicked", status: "scheduled", scheduled_at: AT, fb_post_id: "fb_old", url: null },
      ];
      const plan = planWeeklyReschedule(posts, "weekly-clicked", new Date("2029-12-31T00:00:00Z"));
      assert.ok(plan.ok);
      const g = graph({ del, scheduled: stillListed });
      const errors: string[] = [];
      const ok = await cancelAndRecordReschedule(plan.targets, "weekly-clicked", ["diaria"], {
        deleteQueueKey: async () => ({ alreadyGone: false }),
        deleteFacebookPost: (_page, id, scheduledAt) =>
          deleteFacebookScheduledPost(id, "tok", "v25.0", { pageId: "page1", scheduledAt }, g.fetchImpl),
        now: () => new Date("2029-12-31T00:00:00Z"),
        rewrite: (t) => {
          posts = t(posts);
        },
        notify: null,
        log: () => {},
        error: (l) => errors.push(l),
      });
      assert.equal(ok, false, "não reagenda");
      assert.equal(posts[0].status, status);
      assert.equal(posts[0].fb_post_id, "fb_old");
      assert.match(errors.join("\n"), /abortado/);
    });
  }
});

describe("#16470 semanal: ausência confirmada conta como cancelado", () => {
  const fb = (status: string): PostEntry[] => [
    { platform: "facebook", page: "diaria", destaque: "weekly-clicked", status, scheduled_at: AT, fb_post_id: "fb_old", url: null } as PostEntry,
  ];

  async function cancel(status: string, now: Date) {
    let posts = fb(status);
    const plan = planWeeklyReschedule(posts, "weekly-clicked", new Date("2029-12-31T00:00:00Z"));
    assert.ok(plan.ok);
    const g = graph({ del: code10, getPost: code10 });
    const ok = await cancelAndRecordReschedule(plan.targets, "weekly-clicked", ["diaria"], {
      deleteQueueKey: async () => ({ alreadyGone: false }),
      deleteFacebookPost: (_page, id, scheduledAt) =>
        deleteFacebookScheduledPost(id, "tok", "v25.0", { pageId: "page1", scheduledAt }, g.fetchImpl),
      now: () => now,
      rewrite: (t) => {
        posts = t(posts);
      },
      notify: null,
      log: () => {},
      error: () => {},
    });
    return { ok, posts, calls: g.calls };
  }

  for (const status of ["scheduled", "cancelling"]) {
    it(`entrada ${status}: segue para o reagendamento`, async () => {
      const r = await cancel(status, new Date("2029-12-31T00:00:00Z"));
      assert.equal(r.ok, true);
      assert.deepEqual(r.posts, []);
    });
  }

  it("margem vencida: nem chama o DELETE", async () => {
    const r = await cancel("scheduled", new Date(AT));
    assert.equal(r.ok, false);
    assert.deepEqual(r.calls, []);
  });
});

describe("#16470 destaque: sem confirmação não apaga nem perde o registro", () => {
  const OLD = "2030-01-01T09:00:00-03:00";
  const NOW = new Date("2029-12-31T09:00:00-03:00");
  const posts: PostEntry[] = [
    { platform: "facebook", page: "diaria", destaque: "d2", status: "scheduled", scheduled_at: OLD, fb_post_id: "1_old-fb", url: null },
  ];

  async function move(getPost: () => Response, delOld: () => Response) {
    const deletes: string[] = [];
    const records: PostEntry[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      const u = new URL(String(url));
      if (init?.method === "DELETE") {
        const id = u.pathname.split("/").pop() as string;
        deletes.push(id);
        return id === "1_old-fb" ? delOld() : json({ success: true });
      }
      return /\/(scheduled|published)_posts$/.test(u.pathname) ? json({ data: [] }) : getPost();
    }) as unknown as typeof fetch;
    const deps = {
      fbMessage: async () => "legenda",
      fbMedia: () => ({ format: "photo" }),
      fbPublish: async () => ({ kind: "created", id: "1_new-fb", url: "u" }),
      fbPresence: (_p: string, postId: string, at: string) =>
        lookupFacebookPostPresence({ pageId: "page1", pageToken: "tok", apiVersion: "v25.0", postId, scheduledUnix: Date.parse(at) / 1000, fetchImpl }),
      fbDelete: (_p: string, id: string, at: string) =>
        deleteFacebookScheduledPost(id, "tok", "v25.0", { pageId: "page1", scheduledAt: at }, fetchImpl),
      record: (e: PostEntry) => void records.push(e),
      now: () => NOW,
      log: () => {},
    } as unknown as RescheduleDeps;
    const { moves } = planDestaqueReschedule(posts, "d2", "15:00", NOW);
    const error = await executeDestaqueReschedule(moves, deps).then(() => null, (e: Error) => e.message);
    return { deletes, records, error };
  }

  it("DELETE recusado e antigo existe: desfaz o novo, registro intacto", async () => {
    const r = await move(() => json({ id: "1_old-fb" }), () => graphError(200));
    assert.match(r.error ?? "", /O novo foi desfeito/);
    assert.deepEqual(r.deletes, ["1_old-fb", "1_new-fb"]);
    assert.equal(r.records.length, 0);
  });

  it("DELETE recusado e consulta inconclusiva: não apaga o novo, registro fica send_unknown", async () => {
    const r = await move(() => graphError(100), () => graphError(100));
    assert.match(r.error ?? "", /ATENÇÃO/);
    assert.deepEqual(r.deletes, ["1_old-fb"]);
    assert.deepEqual([r.records[0].status, r.records[0].fb_post_id], ["send_unknown", "1_old-fb"]);
  });

  it("100/33 com ausência confirmada: segue com o novo", async () => {
    const r = await move(missing, missing);
    assert.equal(r.error, null);
    assert.equal(r.records[0].fb_post_id, "1_new-fb");
  });
});

describe("#16503 DELETE sem resposta expira", () => {
  /** `fetch` que nunca responde: só termina se o `signal` abortar. */
  const hang = (init?: RequestInit) =>
    new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
    });

  async function withKeepAlive<T>(p: Promise<T>): Promise<T> {
    // O timer de AbortSignal.timeout é unref; este segura o loop e limita o teste.
    let guard: NodeJS.Timeout | undefined;
    const limit = new Promise<never>((_, reject) => {
      guard = setTimeout(() => reject(new Error("requisição sem prazo")), 2_000);
    });
    try {
      return await Promise.race([p, limit]);
    } finally {
      clearTimeout(guard);
    }
  }

  function hanging(getPost: () => Response) {
    const g = graph({ del: () => json({ success: true }), getPost });
    const fetchImpl = (async (url: string, init?: RequestInit) =>
      init?.method === "DELETE" ? hang(init) : g.fetchImpl(url, init)) as typeof fetch;
    return { g, fetchImpl };
  }

  it("expira e cai na consulta: post presente lança, nunca conta como apagado", async () => {
    const { g, fetchImpl } = hanging(() => json({ id: "fb_old" }));
    await assert.rejects(
      withKeepAlive(deleteFacebookScheduledPost("fb_old", "tok", "v25.0", context, fetchImpl, 20)),
      /sem resposta.*segue na página/,
    );
    assert.deepEqual(g.calls, ["get"]);
  });

  it("consulta que também não responde: inconclusiva, lança", async () => {
    const fetchImpl = ((_url: string, init?: RequestInit) => hang(init)) as typeof fetch;
    await assert.rejects(
      withKeepAlive(deleteFacebookScheduledPost("fb_old", "tok", "v25.0", context, fetchImpl, 20)),
      /inconclusiva/,
    );
  });

  it("sem prazo do caller, toda requisição leva signal", async () => {
    const signals: unknown[] = [];
    const g = graph({ del: code10, getPost: code10 });
    await deleteFacebookScheduledPost("fb_old", "tok", "v25.0", context, (async (url: string, init?: RequestInit) => {
      signals.push(init?.signal);
      return g.fetchImpl(url, init);
    }) as typeof fetch);
    assert.equal(signals.length, 4);
    assert.ok(signals.every((s) => s instanceof AbortSignal));
  });
});
