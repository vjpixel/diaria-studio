/**
 * test/resposta-perdida-16427.test.ts (#16427)
 *
 * Resposta perdida (o pedido chega ao destino e a resposta não volta) é
 * "desconhecido", nunca "falhou": a 2ª rodada não envia de novo. Toda rede é
 * `fetch` mockado.
 *
 * Formatos de resposta: Worker (`GET /list`, `POST /queue`, `/queue-cancel`)
 * em `workers/linkedin-cron/src/index.ts`; Brevo `{ messageId }`
 * (https://developers.brevo.com/reference/send-transac-email).
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { main as reschedule } from "../scripts/reschedule-worker-queue-post.ts";
import {
  dispatchEntry,
  postToMakeWebhook,
  MakeWebhookAmbiguousError,
  type DispatchContext,
  type DispatchInput,
} from "../scripts/publish-linkedin.ts";
import { rescheduleFacebookPosts } from "../scripts/publish-facebook.ts";
import { RESUME_SKIP_STATUSES } from "../scripts/lib/social-published-store.ts";
import { deriveChannelStatusFromPostEntry } from "../scripts/publish-artigo-especial-linkedin.ts";
import { executeBrevoSends } from "../scripts/onboarding-welcome-run.ts";
import { buildRunPlan } from "../scripts/lib/onboarding-state.ts";
import type { OnboardingEntry } from "../scripts/lib/onboarding-store.ts";

const realFetch = globalThis.fetch;
const realLog = console.log;
const realError = console.error;
const realWarn = console.warn;
const dirs: string[] = [];
const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p));
  dirs.push(d);
  return d;
};
const quiet = () => {
  console.log = console.error = console.warn = () => {};
};
afterEach(() => {
  globalThis.fetch = realFetch;
  console.log = realLog;
  console.error = realError;
  console.warn = realWarn;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const timeout = () => new DOMException("The operation was aborted due to timeout", "TimeoutError");
const refused = () => Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });

describe("#16427 — reagendar na fila do Worker", () => {
  const KEY = "queue:2026-11-11T12:00:00.000Z:abc";
  const ORIGINAL = {
    key: KEY,
    text: "comentário",
    image_url: null,
    scheduled_at: "2026-11-11T12:00:00.000Z",
    destaque: "d1",
    channel: "linkedin",
    action: "comment",
    webhook_target: "pixel",
    parent_destaque: "d1",
    idempotency_key: "linkedin-daily:261111:d1:comment_pixel",
    created_at: "2026-11-10T00:00:00.000Z",
    retry_count: 1,
  };
  const args = ["--key", KEY, "--scheduled-at", "2026-11-12T12:00:00.000Z", "--worker-url", "https://w.invalid", "--token", "t"];

  function worker(opts: { list?: unknown[] | "500"; post?: (body: Record<string, unknown>) => Response; cancel?: (key: string) => Response }) {
    const calls: { method: string; path: string; body?: Record<string, unknown> }[] = [];
    globalThis.fetch = (async (u: string, init?: RequestInit) => {
      const path = new URL(String(u)).pathname;
      const method = init?.method ?? "GET";
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      calls.push({ method, path, body });
      if (path === "/list") {
        if (opts.list === "500") return new Response("kv", { status: 500 });
        const items = opts.list ?? [ORIGINAL];
        return json({ count: items.length, items });
      }
      if (path === "/queue") return opts.post!(body!);
      if (path.startsWith("/queue-cancel/")) return opts.cancel!(decodeURIComponent(path.slice("/queue-cancel/".length)));
      throw new Error(`rota inesperada: ${method} ${path}`);
    }) as typeof fetch;
    return calls;
  }
  const NEW_KEY = "queue:2026-11-12T12:00:00.000Z:abc";
  const accepted = (extra: Record<string, unknown> = {}) => () =>
    json({ queued: true, key: NEW_KEY, scheduled_at: "2026-11-12T12:00:00.000Z", destaque: "d1", ...extra }, 202);

  it("comentário mantém action, webhook_target e idempotency_key; não manda campos de estado", async () => {
    quiet();
    const calls = worker({ post: accepted({ previous_key: KEY }) });
    assert.equal(await reschedule(args), 0);
    const sent = calls.find((c) => c.path === "/queue")!.body!;
    assert.equal(sent.action, "comment");
    assert.equal(sent.webhook_target, "pixel");
    assert.equal(sent.parent_destaque, "d1");
    assert.equal(sent.idempotency_key, ORIGINAL.idempotency_key);
    assert.equal(sent.text, "comentário");
    assert.equal(sent.scheduled_at, "2026-11-12T12:00:00.000Z");
    for (const k of ["key", "created_at", "retry_count"]) assert.ok(!(k in sent), k);
    assert.ok(!calls.some((c) => c.method === "DELETE"), "a original nunca é apagada antes");
  });

  it("leitura da fila falha → nada é alterado", async () => {
    quiet();
    const calls = worker({ list: "500" });
    assert.equal(await reschedule(args), 4);
    assert.equal(calls.length, 1);
  });

  it("original ausente → exit 3, nada enfileirado", async () => {
    quiet();
    const calls = worker({ list: [] });
    assert.equal(await reschedule(args), 3);
    assert.equal(calls.length, 1);
  });

  // Corpos do `POST /queue-cancel/:key` como o Worker responde (`conditionalQueueDelete`).
  const cancelOk = (k: string) =>
    json({ deleted: true, conditional: true, key: k, do_alarm_cancelled: true, kv_deleted: true, tombstoned: false });
  const cancel404 = (k: string) => json({ error: "key not found", key: k }, 404);
  const cancel409 = (k: string, reason: string, marks: Record<string, unknown>) =>
    json({ ...marks, deleted: false, refused: true, reason, key: k }, 409);
  const cancel502 = (k: string) => json({ deleted: false, key: k, error: "DO cancel respondeu 500 — nada alterado" }, 502);

  const captureErrors = () => {
    quiet();
    const errors: string[] = [];
    console.error = (m: string) => void errors.push(m);
    return () => errors.join("\n");
  };
  const cancelledKeys = (calls: { path: string }[]) =>
    calls.filter((c) => c.path.startsWith("/queue-cancel/")).map((c) => decodeURIComponent(c.path.slice("/queue-cancel/".length)));

  it("caminho feliz sem idempotency_key: enfileira com chave derivada, cancela a original, exit 0", async () => {
    quiet();
    const out: string[] = [];
    console.log = (m: string) => void out.push(m);
    const { idempotency_key: _drop, ...semChave } = ORIGINAL;
    const calls = worker({ list: [semChave], post: accepted(), cancel: cancelOk });
    assert.equal(await reschedule(args), 0);
    assert.match(String(calls.find((c) => c.path === "/queue")!.body!.idempotency_key), /^resched:[0-9a-f]{32}$/);
    assert.deepEqual(cancelledKeys(calls), [KEY]);
    assert.equal(JSON.parse(out.join("\n")).deleted_old_key, KEY);
  });

  for (const [reason, marks] of [
    ["already_fired", { fired: true }],
    ["send_unknown", { fired: true, send_unknown: "timeout" }],
  ] as const) {
    it(`original disparou (409 ${reason}) → a nova é cancelada`, async () => {
      const errors = captureErrors();
      const calls = worker({ post: accepted(), cancel: (k) => (k === KEY ? cancel409(k, reason, marks) : cancelOk(k)) });
      assert.equal(await reschedule(args), 1);
      assert.deepEqual(cancelledKeys(calls), [KEY, NEW_KEY]);
      assert.match(errors(), /ABORTADO: a original .* já disparou .*foi cancelada/);
    });
  }

  it("original disparou e o cancelamento da nova falha → erro com as duas keys", async () => {
    const errors = captureErrors();
    worker({
      post: accepted(),
      cancel: (k) => (k === KEY ? cancel409(k, "already_fired", { fired: true }) : cancel502(k)),
    });
    assert.equal(await reschedule(args), 1);
    assert.match(errors(), /cancelamento da nova falhou \(error\)\. AS DUAS/);
    assert.ok(errors().includes(KEY) && errors().includes(NEW_KEY));
  });

  for (const [label, respond] of [
    ["404 (disparou, foi removida ou KV defasado)", cancel404],
    ["409 fire_in_progress", (k: string) => cancel409(k, "fire_in_progress", { claiming: true })],
  ] as const) {
    it(`sem prova de disparo, ${label} → a nova NÃO é cancelada`, async () => {
      const errors = captureErrors();
      const calls = worker({ post: accepted(), cancel: respond });
      assert.equal(await reschedule(args), 1);
      assert.deepEqual(cancelledKeys(calls), [KEY]);
      assert.match(errors(), /não dá para saber se a original .*foi MANTIDA.*Payload:/);
      assert.ok(errors().includes(KEY) && errors().includes(NEW_KEY));
    });
  }

  for (const [outcome, respond] of [
    ["error", cancel502],
    ["unconfirmed", (k: string) => json({ deleted: true, key: k })],
  ] as const) {
    it(`cancelamento da original sem confirmação (${outcome}) → erro com as duas keys`, async () => {
      const errors = captureErrors();
      const calls = worker({ post: accepted(), cancel: respond });
      assert.equal(await reschedule(args), 1);
      assert.deepEqual(cancelledKeys(calls), [KEY]);
      assert.match(errors(), new RegExp(`não se confirmou \\(${outcome}\\)\\. AS DUAS`));
      assert.ok(errors().includes(KEY) && errors().includes(NEW_KEY));
    });
  }

  for (const [flag, value] of [
    ["--image-url", "https://example.com/nova.jpg"],
    ["--image-urls", "https://example.com/1.jpg,https://example.com/2.jpg"],
  ]) {
    it(`POST sem resposta trocando só ${flag} no mesmo horário: a original não conta como a nova`, async () => {
      const errors = captureErrors();
      const calls = worker({
        post: () => {
          throw timeout();
        },
      });
      const sameTime = ["--key", KEY, "--scheduled-at", ORIGINAL.scheduled_at, ...args.slice(4), flag, value];
      assert.equal(await reschedule(sameTime), 1);
      assert.match(errors(), /DESCONHECIDO/);
      assert.deepEqual(cancelledKeys(calls), []);
    });
  }

  it("POST sem resposta mas a fila mostra a nova → cancela a original, exit 0", async () => {
    quiet();
    // Como o Worker grava: mesmos campos do pedido, `image_url: null` e campos de estado.
    let stored: Record<string, unknown> | undefined;
    const items: unknown[] = [ORIGINAL];
    const calls = worker({
      list: items,
      post: (body) => {
        stored ??= { ...body, image_url: body.image_url ?? null, created_at: "2026-11-11T00:00:00.000Z", retry_count: 0, key: NEW_KEY };
        if (!items.includes(stored)) items.push(stored);
        throw timeout();
      },
      cancel: cancelOk,
    });
    assert.equal(await reschedule(args), 0);
    assert.deepEqual(cancelledKeys(calls), [KEY]);
  });

  it("POST sem resposta e fila sem a nova → desconhecido, original intocada", async () => {
    quiet();
    const errors: string[] = [];
    console.error = (m: string) => void errors.push(m);
    const calls = worker({
      post: () => {
        throw timeout();
      },
    });
    assert.equal(await reschedule(args), 1);
    assert.match(errors.join("\n"), /DESCONHECIDO/);
    assert.ok(!calls.some((c) => c.method === "DELETE" || c.path.startsWith("/queue-cancel/")));
  });
});

describe("#16427 — webhook do Make", () => {
  for (const [label, respond] of [
    ["timeout", () => Promise.reject(timeout())],
    ["5xx", () => Promise.resolve(new Response("down", { status: 502 }))],
  ] as const) {
    it(`${label}: 1 POST só e erro ambíguo`, async () => {
      quiet();
      let posts = 0;
      globalThis.fetch = (async () => {
        posts++;
        return respond();
      }) as typeof fetch;
      await assert.rejects(postToMakeWebhook("https://hook.invalid/x", {} as never, 2), MakeWebhookAmbiguousError);
      assert.equal(posts, 1);
    });
  }

  it("conexão recusada (nada saiu) continua repetindo", async () => {
    quiet();
    let posts = 0;
    globalThis.fetch = (async () => {
      posts++;
      if (posts === 1) throw refused();
      return new Response("", { status: 200 });
    }) as typeof fetch;
    await postToMakeWebhook("https://hook.invalid/x", {} as never, 2);
    assert.equal(posts, 2);
  });

  it("dispatchEntry grava send_unknown, que a retomada pula", async () => {
    quiet();
    const dir = tmp("make-16427-");
    globalThis.fetch = (async () => {
      throw timeout();
    }) as typeof fetch;
    const entry = await dispatchEntry(
      {
        destaque: "d1",
        subtype: "main",
        text: "post",
        imageUrl: null,
        scheduledAt: null,
        webhookTarget: "diaria",
        action: "post",
      } as DispatchInput,
      { publishedPath: join(dir, "06.json"), webhookUrl: "https://hook.invalid/x", editionDate: "261111", rootDir: dir, useWorkerForScheduled: false } as DispatchContext,
    );
    assert.equal(entry.status, "send_unknown");
    assert.ok(RESUME_SKIP_STATUSES.has(entry.status));
    assert.equal(deriveChannelStatusFromPostEntry(entry), "unknown");
  });
});

describe("#16427 — reagendamento do Facebook", () => {
  it("foto aceita sem resposta vira send_unknown; a 2ª rodada não apaga nem reposta", async () => {
    quiet();
    const dir = tmp("fb-16427-");
    mkdirSync(join(dir, "_internal"), { recursive: true });
    const publishedPath = join(dir, "_internal", "06-social-published.json");
    writeFileSync(
      publishedPath,
      JSON.stringify({
        posts: [{ platform: "facebook", destaque: "d1", url: "u", status: "scheduled", scheduled_at: "2030-01-01T00:00:00.000Z", fb_post_id: "1_2" }],
      }),
    );
    writeFileSync(join(dir, "04-d1-4x5.jpg"), "x");
    let photoPosts = 0;
    let deletes = 0;
    globalThis.fetch = (async (u: string, init?: RequestInit) => {
      const url = String(u);
      // #16512: leitura antes do DELETE (`is_published`, `scheduled_publish_time`):
      // https://developers.facebook.com/docs/graph-api/reference/page-post/
      if (url.includes("fields=is_published")) return json({ is_published: false, scheduled_publish_time: 1_900_000_000 });
      if (init?.method === "DELETE") {
        deletes++;
        return json({ success: true });
      }
      if (url.includes("/photos")) {
        photoPosts++;
        throw timeout();
      }
      return new Response("down", { status: 500 }); // consulta indisponível
    }) as typeof fetch;
    const run = () =>
      rescheduleFacebookPosts({
        editionDir: dir,
        editionDate: "300110",
        publishedPath,
        socialMd: "# Facebook\n\n## d1\nTexto do d1.\n",
        config: { publishing: { social: { timezone: "America/Sao_Paulo", fallback_schedule: { d1_time: "10:00", d2_time: "12:00", d3_time: "18:00", day_offset: 0 } } } },
        page: { slug: "diaria", pageId: "1", token: "t", missing: [] } as never,
        apiVersion: "v25.0",
        sleep: async () => {},
      });
    const first = await run();
    assert.equal(first.posts[0].status, "send_unknown");
    await run();
    assert.equal(photoPosts, 1);
    assert.equal(deletes, 1);
  });
});

describe("#16427 — onboarding", () => {
  const entry = (id: string): OnboardingEntry => ({
    subscription_id: id,
    email: `${id}@example.com`,
    status_detectado: "active",
    created_at: 1_700_000_000,
    detected_at: "2023-11-14T00:00:00.000Z",
    email1_sent_at: null,
    email1_brevo_id: null,
    email2_sent_at: null,
    email2_brevo_id: null,
    email3_state: "pending",
    email3_campaign_id: null,
    email3_decided_at: null,
  });
  const snippets = { 1: { assunto: "a", body: "<p>x</p>" }, 2: null, 3: null };
  const run = async (entries: OnboardingEntry[]) => {
    const saved: string[] = [];
    const result = await executeBrevoSends({
      actions: entries.map((e) => ({ kind: "email1" as const, entry: e })),
      snippets,
      apiKey: "k",
      cfg: {},
      sender: { email: "s@example.com", name: "s" },
      nowSec: 1_700_000_000,
      isoNow: "2023-11-14T00:00:00.000Z",
      notes: [],
      persist: () => saved.push(JSON.stringify(entries)),
    });
    return { result, saved };
  };

  it("grava antes e depois de cada envio; resposta perdida não é reenviada", async () => {
    quiet();
    const [a, b] = [entry("a"), entry("b")];
    let posts = 0;
    globalThis.fetch = (async () => {
      posts++;
      if (posts === 2) throw timeout();
      return json({ messageId: "m-1" }, 201);
    }) as typeof fetch;
    const { result, saved } = await run([a, b]);
    assert.equal(result.unconfirmed, 1);
    assert.equal(saved.length, 4);
    assert.ok(JSON.parse(saved[0])[0].email1_unconfirmed_at, "marca gravada antes do 1º POST");
    assert.ok(JSON.parse(saved[1])[0].email1_sent_at, "1º envio gravado antes do 2º POST");
    assert.equal(a.email1_unconfirmed_at, null);
    assert.equal(b.email1_sent_at, null);
    assert.ok(b.email1_unconfirmed_at);
    const plan = buildRunPlan({ entries: [b], statsById: {}, nowSec: 1_700_000_100, email2Days: 3, email3Days: 10, email3GraceDays: 10, snippets: { ...snippets, 1: { assunto: "a", body: "<p>x</p>", hasPendingMarker: false } as never } });
    assert.equal(plan.actions.length, 0);
    assert.equal(plan.skips[0].motivo, "envio_nao_confirmado");
  });

  it("4xx é falha certa: limpa a marca e a próxima rodada repete", async () => {
    quiet();
    const a = entry("a");
    globalThis.fetch = (async () => json({ message: "bad" }, 400)) as typeof fetch;
    const { result } = await run([a]);
    assert.equal(result.unconfirmed, 0);
    assert.equal(a.email1_unconfirmed_at, null);
    assert.equal(a.email1_sent_at, null);
    const plan = buildRunPlan({ entries: [a], statsById: {}, nowSec: 1_700_000_100, email2Days: 3, email3Days: 10, email3GraceDays: 10, snippets: { ...snippets, 1: { assunto: "a", body: "<p>x</p>", hasPendingMarker: false } as never } });
    assert.deepEqual(plan.actions.map((x) => x.kind), ["email1"]);
  });
});
