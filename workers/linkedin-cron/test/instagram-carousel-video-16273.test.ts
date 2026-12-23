/**
 * #16273 — carrossel do Instagram com vídeo (`carousel_media`): containers
 * filhos de vídeo, queda para os slides parados e validação no enqueue.
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";

import { fireQueueEntry } from "../src/dispatch.ts";
import { recordDispatch } from "../src/dispatch-record.ts";
import worker, { validateCarouselMedia, type CarouselMediaItem, type QueueEntry } from "../src/index.ts";
import { alertInstagramVideoFallback } from "../src/maintenance.ts";

const CONFIG = { webhookUrl: "https://make.test/diaria", instagram: { igUserId: "acc", accessToken: "tok", apiVersion: "v25.0" } };
const MEDIA: CarouselMediaItem[] = [
  { type: "video", url: "https://r2.test/1.mp4" },
  { type: "video", url: "https://r2.test/2.mp4" },
  { type: "image", url: "https://r2.test/3.jpg" },
];
const STILL = ["https://r2.test/1.jpg", "https://r2.test/2.jpg", "https://r2.test/3.jpg"];
const entry = (over: Partial<QueueEntry> = {}): QueueEntry => ({
  text: "Legenda",
  image_url: null,
  image_urls: STILL,
  carousel_media: MEDIA,
  scheduled_at: new Date().toISOString(),
  destaque: "d1",
  created_at: new Date().toISOString(),
  channel: "instagram",
  ...over,
});

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const reply = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });

/**
 * Graph API de mentira. Formatos conferidos na documentação da Meta:
 * `{id}` de `/media` e `/media_publish` e `status_code` do container em
 * developers.facebook.com/docs/instagram-platform/content-publishing/ e
 * .../instagram-graph-api/reference/ig-container/; erros 400 em
 * .../instagram-graph-api/reference/error-codes/. O fluxo de sucesso (vídeo +
 * imagem até o pai FINISHED) rodou contra a API real em 22/12/2026.
 *
 * `status` decide o status_code por container e `publish` a resposta do publish. */
function installGraph(opts: { status?: (id: string, nth: number) => string; publish?: (id: string) => Response } = {}) {
  const log: Array<{ step: "child" | "status" | "parent" | "publish"; params: URLSearchParams; id: string }> = [];
  const polls = new Map<string, number>();
  let n = 0;
  globalThis.fetch = (async (input: string | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.url;
    const params = init?.body instanceof URLSearchParams ? init.body : new URLSearchParams();
    if (url.includes("fields=status_code")) {
      const id = url.split("/").pop()!.split("?")[0];
      polls.set(id, (polls.get(id) ?? 0) + 1);
      log.push({ step: "status", params, id });
      return reply({ status_code: opts.status?.(id, polls.get(id)!) ?? "FINISHED" });
    }
    if (url.endsWith("/media_publish")) {
      const id = params.get("creation_id")!;
      log.push({ step: "publish", params, id });
      return opts.publish?.(id) ?? reply({ id: `post-${id}` });
    }
    const id = `c${++n}`;
    log.push({ step: params.get("media_type") === "CAROUSEL" ? "parent" : "child", params, id });
    return reply({ id });
  }) as typeof fetch;
  return log;
}

describe("#16273 carrossel com vídeo no Instagram", () => {
  it("cria todos os filhos (vídeo e imagem) antes de esperar, e publica na ordem", async () => {
    const log = installGraph();
    const outcome = await fireQueueEntry(entry(), CONFIG);
    assert.equal(outcome.status, "fired");
    assert.equal((outcome as { videoFallback?: string }).videoFallback, undefined);
    assert.deepEqual(log.map((l) => l.step), ["child", "child", "child", "status", "status", "status", "parent", "status", "publish"]);
    const [v1, , img] = log;
    assert.equal(v1.params.get("media_type"), "VIDEO");
    assert.equal(v1.params.get("video_url"), MEDIA[0].url);
    assert.equal(v1.params.get("is_carousel_item"), "true");
    assert.equal(v1.params.get("image_url"), null);
    assert.equal(img.params.get("image_url"), MEDIA[2].url);
    assert.equal(img.params.get("media_type"), null);
    assert.equal(log[6].params.get("children"), "c1,c2,c3");
    assert.equal(log[6].params.get("caption"), "Legenda");
  });

  it("vídeo recusado pela Meta: publica os slides parados e devolve o motivo", async () => {
    const log = installGraph({ status: (id) => (id === "c2" ? "ERROR" : "FINISHED") });
    const outcome = await fireQueueEntry(entry(), CONFIG);
    assert.equal(outcome.status, "fired");
    assert.match((outcome as { videoFallback?: string }).videoFallback ?? "", /child container 2\/3.*ERROR/);
    const children = log.filter((l) => l.step === "child").slice(3);
    assert.deepEqual(children.map((c) => c.params.get("image_url")), STILL);
    assert.equal(log.filter((l) => l.step === "publish").length, 1);
  });

  it("vídeo que nunca fica pronto: o teto de tempo ainda deixa sair a versão parada", async () => {
    installGraph({ status: (id) => (id === "c1" ? "IN_PROGRESS" : "FINISHED") });
    const outcome = await fireQueueEntry(entry(), { ...CONFIG, carouselDeadlineMs: 1500 });
    assert.equal(outcome.status, "fired");
    assert.match((outcome as { videoFallback?: string }).videoFallback ?? "", /teto total/);
  });

  it("publish ambíguo não cai na versão parada (duplicaria o post)", async () => {
    const log = installGraph({ publish: () => reply({ error: { message: "oops" } }, 500) });
    const outcome = await fireQueueEntry(entry(), CONFIG);
    assert.equal(outcome.status, "send_unknown");
    assert.equal(log.filter((l) => l.step === "publish").length, 1);
    assert.equal(log.filter((l) => l.step === "parent").length, 1);
  });

  const error400 = (code: number, sub: number, message: string) => () =>
    reply({ error: { message, type: "OAuthException", code, error_subcode: sub } }, 400);

  it("publish 400 com o container PUBLISHED: o post saiu, não publica de novo", async () => {
    let published = false;
    const log = installGraph({
      publish: () => ((published = true), error400(-1, 2207001, "Instagram server error")()),
      status: () => (published ? "PUBLISHED" : "FINISHED"),
    });
    const outcome = await fireQueueEntry(entry(), CONFIG);
    assert.equal(outcome.status, "fired");
    assert.equal((outcome as { videoFallback?: string }).videoFallback, undefined);
    assert.equal(log.filter((l) => l.step === "publish").length, 1);
  });

  it("publish 400 de erro interno da Meta, ou sem status legível: ambíguo, não publica de novo", async () => {
    let calls = 0;
    const internal = installGraph({ publish: error400(-1, 2207001, "Instagram server error") });
    assert.equal((await fireQueueEntry(entry(), CONFIG)).status, "send_unknown");
    calls += internal.filter((l) => l.step === "publish").length;

    let tried = false;
    const unreadable = installGraph({
      publish: () => ((tried = true), error400(9, 2207042, "limite de publicações")()),
      status: () => (tried ? (undefined as never) : "FINISHED"),
    });
    const graph = globalThis.fetch;
    globalThis.fetch = (async (u: string, init?: RequestInit) =>
      tried && String(u).includes("fields=status_code") ? reply({}, 500) : graph(u, init)) as typeof fetch;
    assert.equal((await fireQueueEntry(entry(), CONFIG)).status, "send_unknown");
    calls += unreadable.filter((l) => l.step === "publish").length;
    assert.equal(calls, 2);
  });

  it("publish 400 com o container IN_PROGRESS: ainda pode sair, não publica de novo", async () => {
    let tried = false;
    const log = installGraph({
      publish: () => ((tried = true), error400(36003, 2207009, "proporção")()),
      status: () => (tried ? "IN_PROGRESS" : "FINISHED"),
    });
    assert.equal((await fireQueueEntry(entry(), CONFIG)).status, "send_unknown");
    assert.equal(log.filter((l) => l.step === "publish").length, 1);
  });

  it("publish 400 definitivo com o container não publicado: saem os slides parados", async () => {
    let n = 0;
    const log = installGraph({ publish: (id) => (++n === 1 ? error400(36003, 2207009, "proporção")() : reply({ id: `post-${id}` })) });
    const outcome = await fireQueueEntry(entry(), CONFIG);
    assert.equal(outcome.status, "fired");
    assert.match((outcome as { videoFallback?: string }).videoFallback ?? "", /proporção/);
    // Os parados também são criados todos antes da espera: sobra pouco tempo.
    const after = log.slice(log.findIndex((l) => l.step === "publish") + 1).filter((l) => l.id !== "c4");
    assert.deepEqual(after.map((l) => l.step), ["child", "child", "child", "status", "status", "status", "parent", "status", "publish"]);
  });

  it("fallback fica registrado e sai em GET /video-fallbacks; disparo normal não", async () => {
    const kv = new Map<string, string>();
    const LINKEDIN_QUEUE = {
      put: async (k: string, v: string) => void kv.set(k, v),
      get: async (k: string) => kv.get(k) ?? null,
      list: async ({ prefix }: { prefix: string }) => ({ keys: [...kv.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }),
    };
    await recordDispatch(LINKEDIN_QUEUE as never, "queue:a", entry(), { status: "fired", postId: "1" });
    await recordDispatch(LINKEDIN_QUEUE as never, "queue:b", entry(), { status: "fired", postId: "2", videoFallback: "vídeo 2 ERROR" });
    const get = (token: string) =>
      worker.fetch(new Request("https://w.test/video-fallbacks", { headers: { "X-Diaria-Token": token } }), { LINKEDIN_QUEUE, DIARIA_TOKEN: "t" } as never, {} as never);
    assert.equal((await get("errado")).status, 401);
    const { items } = (await (await get("t")).json()) as { items: Array<{ key: string; reason: string }> };
    assert.deepEqual(items.map((i) => [i.key, i.reason]), [["video-fallback:queue:b", "vídeo 2 ERROR"]]);
  });

  it("as duas versões falham: dlq com os dois motivos, sem publicar", async () => {
    const log = installGraph({ status: () => "ERROR" });
    const outcome = await fireQueueEntry(entry(), CONFIG);
    assert.equal(outcome.status, "dlq");
    assert.match((outcome as { reason: string }).reason, /antes, com vídeo/);
    assert.equal(log.filter((l) => l.step === "publish").length, 0);
  });

  it("alerta do fallback leva a key e o motivo", async () => {
    const bodies: string[] = [];
    globalThis.fetch = (async (_u: string, init?: RequestInit) => {
      bodies.push(String(init?.body));
      return reply({});
    }) as typeof fetch;
    assert.equal(await alertInstagramVideoFallback({ ALERT_WEBHOOK_URL: "https://hook.test/a" }, "queue:k1", entry(), "vídeo 2 ERROR"), true);
    assert.match(bodies[0], /queue:k1/);
    assert.match(bodies[0], /vídeo 2 ERROR/);
  });
});

describe("#16273 validateCarouselMedia", () => {
  it("aceita o payload completo e a ausência do campo", () => {
    assert.equal(validateCarouselMedia(entry()), null);
    assert.equal(validateCarouselMedia(entry({ carousel_media: undefined })), null);
  });
  const bad: Array<[string, Partial<QueueEntry>, RegExp]> = [
    ["outro canal", { channel: "threads" }, /channel='instagram'/],
    ["junto de REELS", { media_type: "REELS" }, /without media_type/],
    ["1 item", { carousel_media: MEDIA.slice(0, 1) }, /2 to 10/],
    ["11 itens", { carousel_media: Array(11).fill(MEDIA[0]) }, /2 to 10/],
    ["tipo desconhecido", { carousel_media: [MEDIA[0], { type: "gif", url: "https://x.test/a" }] as never }, /'image' or 'video'/],
    ["url sem https", { carousel_media: [MEDIA[0], MEDIA[1], { type: "video", url: "http://x.test/a" }] }, /https/],
    ["sem os slides parados", { image_urls: undefined }, /static fallback/],
    ["slides parados em outra contagem", { image_urls: STILL.slice(0, 2) }, /same number/],
  ];
  for (const [name, over, re] of bad) it(`recusa: ${name}`, () => assert.match(validateCarouselMedia(entry(over)) ?? "", re));
});
