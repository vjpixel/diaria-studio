/**
 * #16511 — o carrossel com vídeo é montado antes do horário. Em 23/12/2026 o
 * container pai levou mais que o teto do disparo e o post saiu parado.
 * Formatos da Graph: os mesmos de `instagram-carousel-video-16273.test.ts`,
 * que cita a documentação da Meta. `LIMIT` é a resposta real capturada em
 * 23/12/2026 (HTTP 403, só o fbtrace_id foi retirado).
 */
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";

import { CAROUSEL_PREP_GRACE_MS, CAROUSEL_PREP_LEAD_MS } from "../src/carousel-prep.ts";
import { LinkedInScheduler } from "../src/durable-object.ts";
import { __test__, type Env, type QueueEntry } from "../src/index.ts";
import { fireQueueEntry, type FireOutcome, type PreparedCarousel } from "../src/dispatch.ts";

const MIN = 60_000;
const LIMIT = { error: { message: "(#4) Application request limit reached", code: 4, type: "OAuthException", is_transient: true } };
const CREDS = { igUserId: "acc", accessToken: "tok", apiVersion: "v25.0" };
const VIDEOS = Array.from({ length: 8 }, (_, i) => ({ type: "video" as const, url: `https://r2.test/${i}.mp4` }));
const IMAGES = Array.from({ length: 9 }, (_, i) => `https://r2.test/${i}.jpg`);
const realFetch = globalThis.fetch;
const realNow = Date.now;
let now = 0;

function entry(fireAt: number, over: Partial<QueueEntry> = {}): QueueEntry {
  return {
    text: "Legenda", image_url: IMAGES[0], image_urls: IMAGES,
    carousel_media: [...VIDEOS, { type: "image", url: IMAGES[8] }],
    scheduled_at: new Date(fireAt).toISOString(), destaque: "d1", created_at: "2026-12-23T00:00:00.000Z", channel: "instagram", ...over,
  };
}

/** DO de mentira com relógio próprio: `run` acorda o alarm na hora marcada. */
function makeDo() {
  const map = new Map<string, unknown>();
  let alarmAt: number | null = null;
  const storage = {
    get: async (k: string) => structuredClone(map.get(k)),
    put: async (k: string, v: unknown) => void map.set(k, structuredClone(v)),
    delete: async (k: string) => map.delete(k),
    deleteAll: async () => map.clear(),
    setAlarm: async (t: number) => void (alarmAt = t),
    deleteAlarm: async () => void (alarmAt = null),
  };
  const obj = new LinkedInScheduler({ storage, blockConcurrencyWhile: (f: () => unknown) => f() } as never);
  const call = async (path: string, body?: unknown) => {
    const res = await obj.fetch(new Request(`https://do${path}`, { method: "POST", ...(body !== undefined && { body: JSON.stringify(body) }) }));
    return (await res.json()) as Record<string, unknown>;
  };
  return {
    map, call, obj, alarmAt: () => alarmAt,
    arm: (e: QueueEntry) => call("/arm", {
      key: "queue:x", entry: e, webhookUrl: "https://make.test", scheduledAtMs: Date.parse(e.scheduled_at),
      instagram: CREDS, instagramVjpixel: { ...CREDS, igUserId: "pixel" },
    }),
    async run(until: number) {
      while (alarmAt !== null && alarmAt <= until) {
        now = Math.max(now, alarmAt);
        alarmAt = null;
        await obj.alarm();
      }
      now = Math.max(now, until);
    },
  };
}

function graph(status: (id: string, createdAt: number) => string) {
  const created = new Map<string, { at: number; type: string; children?: string; caption?: string | null; image: boolean }>();
  const polls = { n: 0, limitUntil: 0, account: "" };
  const published: Array<{ at: number; id: string; videos: number; caption?: string | null }> = [];
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    const params = init?.body as URLSearchParams;
    const reply = (d: unknown) => new Response(JSON.stringify(d), { status: 200 });
    if (input.includes("fields=status_code")) polls.n++;
    if (now < polls.limitUntil) return new Response(JSON.stringify(LIMIT), { status: 403 });
    if (input.includes("fields=status_code")) {
      const id = input.split("/").pop()!.split("?")[0];
      return reply({ status_code: status(created.get(id)!.type + ":" + id, created.get(id)!.at) });
    }
    if (input.endsWith("/media_publish")) {
      const c = created.get(params.get("creation_id")!)!;
      const videos = c.children!.split(",").filter((k) => created.get(k)?.type === "VIDEO").length;
      published.push({ at: now, id: params.get("creation_id")!, videos, caption: c.caption });
      return reply({ id: "post" });
    }
    const id = `c${created.size + 1}`;
    polls.account = input.split("/").at(-2)!;
    created.set(id, { at: now, type: params.get("media_type") ?? "IMAGE", children: params.get("children") ?? undefined, caption: params.get("caption"), image: params.has("image_url") });
    return reply({ id });
  }) as typeof fetch;
  return { created, published, polls };
}
/** Só o container pai demora `ms`. */
const slowParent = (ms: number) => (id: string, at: number) => (id.startsWith("CAROUSEL") && now - at < ms ? "IN_PROGRESS" : "FINISHED");

beforeEach(() => {
  now = Date.parse("2026-12-24T12:00:00Z");
  Date.now = () => now;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  Date.now = realNow;
});

describe("#16511 montagem antecipada do carrossel com vídeo", () => {
  it("8 vídeos e pai de 4 min: publica com vídeo, no horário, uma vez só", async () => {
    const g = graph(slowParent(4 * MIN));
    const d = makeDo();
    const fireAt = now + 60 * MIN;
    await d.arm(entry(fireAt));
    assert.equal(d.alarmAt(), fireAt - CAROUSEL_PREP_LEAD_MS);
    await d.run(fireAt - 1);
    assert.equal(g.published.length, 0);
    assert.equal(d.alarmAt(), fireAt);
    await d.run(fireAt + 30 * MIN);
    assert.deepEqual(g.published.map((p) => [p.at, p.videos]), [[fireAt, 8]]);
    assert.equal(g.created.size, 10, "9 filhos e 1 pai: nada foi remontado");
    assert.equal(d.map.get("fired"), true);
    assert.equal(d.map.has("carousel_prep"), false);
  });

  it("post para agora: espera a montagem, e o cron não publica no meio", async () => {
    const g = graph(slowParent(4 * MIN));
    const d = makeDo();
    const fireAt = now;
    await d.arm(entry(fireAt));
    await d.run(fireAt + 2 * MIN);
    assert.equal((await d.call("/claim")).claimed, false);
    await d.run(fireAt + 5 * MIN);
    assert.deepEqual(g.published.map((p) => p.videos), [8]);
    assert.equal((await d.call("/claim")).claimed, false);
  });

  it("vídeo que a Meta recusa: desiste após 3 tentativas e sai com os slides parados no horário", async () => {
    const g = graph((id) => (id.startsWith("VIDEO") ? "ERROR" : "FINISHED"));
    const d = makeDo();
    const fireAt = now + 20 * MIN;
    await d.arm(entry(fireAt));
    await d.run(fireAt + MIN);
    assert.deepEqual(g.published.map((p) => [p.at, p.videos]), [[fireAt, 0]]);
  });

  it("consulta pouco a Meta, e o limite de chamadas não descarta os vídeos", async () => {
    const slow = graph((_id, at) => (now - at < 3 * MIN ? "IN_PROGRESS" : "FINISHED"));
    const d = makeDo();
    const fireAt = now + 20 * MIN;
    await d.arm(entry(fireAt));
    await d.run(fireAt);
    assert.deepEqual(slow.published.map((p) => [p.at, p.videos]), [[fireAt, 8]]);
    assert.ok(slow.polls.n <= 40, `consultas: ${slow.polls.n}`);

    // O limite vale para o app inteiro: criação, consulta e publish.
    const limited = graph(() => "FINISHED");
    const d2 = makeDo();
    const fire2 = now + 20 * MIN;
    limited.polls.limitUntil = fire2 - 5 * MIN;
    await d2.arm(entry(fire2));
    await d2.run(fire2);
    assert.deepEqual(limited.published.map((p) => [p.at, p.videos]), [[fire2, 8]]);
    assert.equal(limited.created.size, 10);
  });

  it("um arquivo que falha por erro passageiro não recria os outros", async () => {
    const g = graph(() => "FINISHED");
    const inner = globalThis.fetch;
    let n = 0;
    globalThis.fetch = (async (u: string, i?: RequestInit) => {
      if (++n === 3) throw new TypeError("fetch failed");
      return inner(u, i);
    }) as typeof fetch;
    const d = makeDo();
    const fireAt = now + 20 * MIN;
    await d.arm(entry(fireAt));
    await d.run(fireAt);
    assert.deepEqual(g.published.map((p) => p.videos), [8]);
    assert.equal(g.created.size, 10);
    const parent = [...g.created.values()].find((c) => c.type === "CAROUSEL")!;
    assert.equal(g.created.get(parent.children!.split(",")[8])!.image, true, "a ordem dos slides se mantém");
  });

  it("publica pela conta da entry (vjpixel)", async () => {
    const g = graph(() => "FINISHED");
    const d = makeDo();
    const fireAt = now + 20 * MIN;
    await d.arm(entry(fireAt, { ig_account: "vjpixel" }));
    await d.run(fireAt);
    assert.equal(g.published.length, 1);
    assert.equal(g.polls.account, "pixel");
  });

  it("fim da tolerância com o pai ainda montando: usa o container que existe, sem remontar", async () => {
    let pending = true;
    const g = graph((id) => (id.startsWith("CAROUSEL") && pending ? "IN_PROGRESS" : "FINISHED"));
    const d = makeDo();
    const fireAt = now + 20 * MIN;
    await d.arm(entry(fireAt));
    await d.run(fireAt + CAROUSEL_PREP_GRACE_MS - 1);
    assert.equal(g.published.length, 0);
    pending = false;
    await d.run(fireAt + CAROUSEL_PREP_GRACE_MS + MIN);
    assert.deepEqual(g.published.map((p) => p.videos), [8]);
    assert.equal(g.created.size, 10);
  });

  it("desistiu: re-armar o mesmo conteúdo recomeça a montagem", async () => {
    let bad = true;
    const g = graph((id) => (id.startsWith("VIDEO") && bad ? "ERROR" : "FINISHED"));
    const d = makeDo();
    const fireAt = now + 20 * MIN;
    await d.arm(entry(fireAt));
    await d.run(fireAt - 1);
    assert.equal((d.map.get("carousel_prep") as { gave_up?: boolean }).gave_up, true);
    bad = false;
    await d.arm(entry(fireAt));
    await d.run(fireAt + 2 * MIN);
    assert.deepEqual(g.published.map((p) => p.videos), [8]);
  });

  it("container pronto que venceu é montado de novo", async () => {
    let expired = "";
    const g = graph((id) => (id === expired ? "EXPIRED" : "FINISHED"));
    const d = makeDo();
    const fireAt = now + 20 * MIN;
    await d.arm(entry(fireAt));
    await d.run(fireAt - 1);
    const parent = (d.map.get("carousel_prep") as { parent: string }).parent;
    expired = `CAROUSEL:${parent}`;
    await d.run(fireAt);
    assert.equal(g.published.length, 1);
    assert.notEqual(g.published[0].id, parent);
    assert.equal(g.published[0].videos, 8);
  });

  it("alarm que morreu: passada a tolerância, o cron recebe o container pronto", async () => {
    graph(() => "FINISHED");
    const d = makeDo();
    const fireAt = now + 20 * MIN;
    await d.arm(entry(fireAt));
    await d.run(fireAt - 1);
    const parent = (d.map.get("carousel_prep") as { parent: string }).parent;
    now = fireAt + CAROUSEL_PREP_GRACE_MS;
    const claim = await d.call("/claim");
    assert.equal(claim.claimed, true);
    assert.deepEqual(claim.carousel_container, { id: parent });
  });

  it("cancelado ou com texto novo durante a montagem: o passo em andamento não grava nada", async () => {
    const d = makeDo();
    const g = graph(() => "FINISHED");
    const fireAt = now + 5 * MIN;
    const inner = globalThis.fetch;
    let during: (() => Promise<unknown>) | null = () => d.call("/cancel", { if_not_claiming: true });
    globalThis.fetch = (async (u: string, i?: RequestInit) => {
      const f = during;
      during = null;
      await f?.();
      return inner(u, i);
    }) as typeof fetch;
    await d.arm(entry(fireAt));
    await d.run(fireAt + 30 * MIN);
    assert.equal(g.published.length, 0);
    assert.equal(d.map.size, 0);

    const later = now + 5 * MIN;
    during = () => d.arm(entry(later, { text: "Legenda nova" }));
    await d.arm(entry(later));
    await d.run(later + MIN);
    assert.deepEqual(g.published.map((p) => p.caption), ["Legenda nova"]);
  });

  it("limite na hora de publicar: o cron repete o publish do mesmo container pelo fireDueItems", async () => {
    const g = graph(() => "FINISHED");
    const d = makeDo();
    const fireAt = now + 20 * MIN;
    const e = entry(fireAt);
    await d.arm(e);
    await d.run(fireAt - 1);
    g.polls.limitUntil = fireAt + 2 * MIN;
    await d.run(fireAt);
    assert.equal(g.published.length, 0);
    assert.equal(d.map.has("send_unknown"), false);

    const kv = new Map([["queue:x", JSON.stringify(e)]]);
    const env = {
      LINKEDIN_QUEUE: {
        get: async (k: string) => kv.get(k) ?? null,
        put: async (k: string, v: string) => void kv.set(k, v),
        delete: async (k: string) => void kv.delete(k),
        list: async ({ prefix = "" } = {}) => ({ keys: [...kv.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }),
      },
      LINKEDIN_SCHEDULER: {
        idFromName: (n: string) => n,
        get: () => ({ fetch: (u: string, i?: RequestInit) => d.obj.fetch(new Request(u, i)) }),
      },
      INSTAGRAM_BUSINESS_ACCOUNT_ID: "acc", INSTAGRAM_ACCESS_TOKEN: "tok",
    } as unknown as Env;
    now = fireAt + MIN;
    await __test__.fireDueItems(env);
    assert.equal(g.published.length, 0, "antes da tolerância o cron não pega");
    now = fireAt + CAROUSEL_PREP_GRACE_MS;
    await __test__.fireDueItems(env);
    await __test__.fireDueItems(env);
    assert.deepEqual(g.published.map((p) => p.videos), [8]);
    assert.equal(g.created.size, 10, "nada foi remontado");
    assert.equal(kv.has("queue:x"), false);
  });

  it("carrossel só de imagens: o alarm continua no horário", async () => {
    const d = makeDo();
    const fireAt = now + 60 * MIN;
    await d.arm(entry(fireAt, { carousel_media: undefined }));
    assert.equal(d.alarmAt(), fireAt);
    assert.equal(d.map.has("carousel_prep"), false);
  });
});

describe("#16511 disparo com container já montado", () => {
  /** Dispara com o pai `old` já criado, no status dado. */
  async function fire(status: string, prepared: Partial<PreparedCarousel>): Promise<{ out: FireOutcome; g: ReturnType<typeof graph> }> {
    const g = graph((id) => (id === "CAROUSEL:old" ? status : "FINISHED"));
    g.created.set("old", { at: now, type: "CAROUSEL", children: "", image: false });
    const out = await fireQueueEntry(entry(now), { webhookUrl: "", instagram: CREDS, carouselContainer: { id: "old", ...prepared } });
    return { out, g };
  }

  it("já publicado: não publica de novo", async () => {
    const { out, g } = await fire("PUBLISHED", {});
    assert.equal(out.status, "fired");
    assert.equal(g.published.length, 0);
  });

  it("IN_PROGRESS depois de um disparo interrompido: pode estar no ar, nada é refeito", async () => {
    const { out, g } = await fire("IN_PROGRESS", { interrupted: true });
    assert.equal(out.status, "send_unknown");
    assert.equal(g.published.length, 0);
    assert.equal(g.created.size, 1);
  });

  it("IN_PROGRESS sem disparo anterior: espera ficar pronto e publica o mesmo", async () => {
    let asked = 0;
    const g = graph((id) => (id === "CAROUSEL:old" && ++asked === 1 ? "IN_PROGRESS" : "FINISHED"));
    g.created.set("old", { at: now, type: "CAROUSEL", children: "", image: false });
    const out = await fireQueueEntry(entry(now), { webhookUrl: "", instagram: CREDS, carouselContainer: { id: "old" } });
    assert.equal(out.status, "fired");
    assert.deepEqual(g.published.map((p) => p.id), ["old"]);
  });

  it("a espera acaba sem o container ficar pronto: sai a versão parada", async () => {
    Date.now = realNow;
    const g = graph((id) => (id === "CAROUSEL:old" ? "IN_PROGRESS" : "FINISHED"));
    g.created.set("old", { at: now, type: "CAROUSEL", children: "", image: false });
    const out = await fireQueueEntry(entry(now), { webhookUrl: "", instagram: CREDS, carouselContainer: { id: "old" }, carouselDeadlineMs: 300 });
    assert.equal(out.status, "fired");
    assert.ok((out as { videoFallback?: string }).videoFallback);
    assert.deepEqual(g.published.map((p) => p.videos), [0]);
  });

  it("limite de chamadas na criação: failed, para o cron repetir, e não DLQ", async () => {
    const g = graph(() => "FINISHED");
    g.polls.limitUntil = now + MIN;
    const out = await fireQueueEntry(entry(now), { webhookUrl: "", instagram: CREDS });
    assert.equal(out.status, "failed");
  });

  it("disparo que caiu depois do claim: o próximo dono sabe que foi interrompido; falha registrada não conta", async () => {
    graph(() => "FINISHED");
    const d = makeDo();
    const fireAt = now + 20 * MIN;
    await d.arm(entry(fireAt));
    await d.run(fireAt - 1);
    now = fireAt + CAROUSEL_PREP_GRACE_MS;
    const first = await d.call("/claim");
    assert.equal((first.carousel_container as PreparedCarousel).interrupted, undefined);
    await d.call("/release-claim", { claim_token: first.claim_token });
    assert.equal(((await d.call("/claim")).carousel_container as PreparedCarousel).interrupted, undefined);
    now += 6 * MIN; // TTL vencido sem desfecho
    assert.equal(((await d.call("/claim")).carousel_container as PreparedCarousel).interrupted, true);
  });

  it("consulta de status recusada (ex.: code 100) ou erro interno da Meta na criação (-1) não descarta a montagem", async () => {
    // Códigos: developers.facebook.com/docs/graph-api/guides/error-handling/ (100) e
    // .../instagram-graph-api/reference/error-codes/ (-1).
    const g = graph(() => "FINISHED");
    const inner = globalThis.fetch;
    const once = new Set(["create", "status"]);
    globalThis.fetch = (async (u: string, i?: RequestInit) => {
      const kind = u.includes("fields=status_code") ? "status" : "create";
      if (once.delete(kind)) return new Response(JSON.stringify({ error: { code: kind === "create" ? -1 : 100, message: "x" } }), { status: 400 });
      return inner(u, i);
    }) as typeof fetch;
    const d = makeDo();
    const fireAt = now + 20 * MIN;
    await d.arm(entry(fireAt));
    await d.run(fireAt - 1);
    const prep = d.map.get("carousel_prep") as { attempts: number; ready?: boolean };
    assert.deepEqual([prep.attempts, prep.ready, g.created.size], [0, true, 10]);
  });

  it("motivo da montagem que falhou chega ao alerta da versão parada", async () => {
    graph((id) => (id.startsWith("VIDEO") ? "ERROR" : "FINISHED"));
    const out = await fireQueueEntry(entry(now), { webhookUrl: "", instagram: CREDS, carouselContainer: { note: "HTTP 400: vídeo recusado" } });
    assert.equal(out.status, "fired");
    assert.match((out as { videoFallback?: string }).videoFallback ?? "", /montagem antecipada: HTTP 400: vídeo recusado/);
  });
});
