/**
 * test/publish-shorts-linkedin-x-10772.test.ts (#10772)
 *
 * Vertical nativo no LinkedIn pessoal (Videos API) + repost da página + X via
 * Buffer, dentro do `publish-shorts.ts`. Nenhum teste toca rede: a LinkedIn é
 * um `fetch` falso que grava as chamadas.
 */

import { describe, it } from "node:test";

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  LINKEDIN_PAGE_ACCOUNT,
  buildShortSocialText,
  isDestinationDone,
  loadShortsConfig,
  parseShortsPublishedFile,
  planLinkedInRepostSlot,
  upsertShortEntry,
} from "../scripts/lib/diaria/short-video.ts";
import { planShortsPublish } from "../scripts/publish-shorts/plan.ts";
import {
  blockRepostOnProfileFailure,
  publishLinkedInProfileVideo,
} from "../scripts/publish-shorts/linkedin.ts";
import { buildMarkEntry, parseMarkArg } from "../scripts/publish-shorts/run-checks.ts";
import { prepareBufferItem } from "../scripts/publish-shorts/buffer.ts";
import { postVideoToPersonalProfile, validateUploadInstructions, LINKEDIN_VIDEOS_FINALIZE_URL, LINKEDIN_VIDEOS_INIT_URL } from "../scripts/lib/linkedin-video.ts";
import { LINKEDIN_POSTS_URL } from "../scripts/lib/linkedin-personal.ts";
import { gridFromLinkedInPersonalIntent, gridFromShortsPublished, type ScheduledSlot } from "../scripts/lib/social-slot-planner.ts";
import { computeTwitterWeightedLength } from "../scripts/lib/twitter-weight.ts";
import { resolveShortEntryState } from "../scripts/lib/publish-state.ts";
import type { ResolvedFacebookPage } from "../scripts/lib/facebook-pages.ts";

// #10998: janela do cenário, independente do default e da config de produção.
const SCHEDULE = {
  rotation_times: ["12:00", "19:00"],
  rotation_start: "2026-10-22",
  rotation_end: "2026-11-04",
  default_time: "12:00",
};

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const D1 = { title: "Você já viu IA mentir. Já viu roubar?", body: "Um modelo da **OpenAI** gastou o saldo de terceiros. O caso foi descoberto depois." };
const EDITION_URL = "https://diar.ia.br/p/voce-ja-viu-ia-mentir-ja-viu-roubar";
const YT = "https://youtu.be/MMyBVHVQELI";
const REVIEWED = `DESTAQUE 1 | 🔐 SEGURANÇA

[${D1.title}](https://alignment.openai.com/x)

${D1.body}

Por que isso importa: porque sim.
`;

function page(slug: string): ResolvedFacebookPage {
  return { slug, enabled: true, pageId: `id-${slug}`, token: "tok", missing: [], utmContent: null };
}

const CREDS = { accessToken: "tok-pessoal", personUrn: "urn:li:person:abc", expiresAt: null };
const brt = (hhmm: string) => new Date(`2026-10-22T${hhmm}:00-03:00`).toISOString();

describe("#10772/#11617 texto do vertical no LinkedIn e no X (sem link)", () => {
  it("LinkedIn: título, gancho e hashtags, sem link", () => {
    const t = buildShortSocialText({ platform: "linkedin", d1: D1 });
    assert.equal(t, ["Você já viu IA mentir. Já viu roubar?", "Um modelo da OpenAI gastou o saldo de terceiros.", "#IA #inteligênciaartificial"].join("\n\n"));
    assert.doesNotMatch(t, /https?:\/\/|utm_|youtu|diar\.ia\.br/);
  });

  it("X: título e gancho, sem link", () => {
    const t = buildShortSocialText({ platform: "x", d1: D1 });
    assert.equal(t, "Você já viu IA mentir. Já viu roubar?\n\nUm modelo da OpenAI gastou o saldo de terceiros.");
    assert.doesNotMatch(t, /https?:\/\/|utm_|youtu|diar\.ia\.br/);
  });

  it("X: ≤280 ponderado mesmo com título enorme (corta o título, sem link)", () => {
    const t = buildShortSocialText({ platform: "x", d1: { title: "palavra ".repeat(60), body: "" } });
    assert.ok(computeTwitterWeightedLength(t) <= 280);
    assert.ok(t.endsWith("…"));
    assert.doesNotMatch(t, /https?:\/\//);
  });

  it("X: gancho que não cabe sai, o título fica inteiro", () => {
    // Gancho de até 220 (firstSentence) + título de ~95 passa de 280 ponderado.
    const title = "palavra ".repeat(12).trim();
    const t = buildShortSocialText({ platform: "x", d1: { title, body: `${"frase longa ".repeat(30)}.` } });
    assert.equal(t, title);
  });
});

describe("#10772 config", () => {
  const mk = (extra: object) => ({ publishing: { shorts: { facebook_pages: ["diaria"], instagram: true, ...extra } } });
  it("o platform.config.json real liga LinkedIn pessoal, repost e X (decisão do briefing 261022b)", () => {
    const cfg = loadShortsConfig(JSON.parse(readFileSync(resolve(ROOT, "platform.config.json"), "utf8")));
    assert.equal(cfg.linkedinProfile, true);
    assert.equal(cfg.linkedinPageRepost, true);
    assert.equal(cfg.x, true);
  });
  it("repost sem o vídeo do perfil lança; não-boolean lança", () => {
    assert.throws(() => loadShortsConfig(mk({ linkedin_profile: false, linkedin_page_repost: true })), /exige linkedin_profile/);
    assert.throws(() => loadShortsConfig(mk({ x: "sim" })), /x precisa ser boolean/);
  });
});

describe("#10772 plano", () => {
  const PINNED_CONFIG = {
    publishing: { shorts: {
      facebook_pages: ["diaria", "vjpixel"], instagram: true,
      instagram_author_page: "vjpixel", instagram_collaborators: ["diar.ia.br"],
      linkedin_profile: true, linkedin_page_repost: true, x: true,
      schedule: SCHEDULE,
    } },
  };
  // 4 posts da página no dia (rotação #10305): 08:00, 10:00, 12:15, 17:15 BRT.
  const pageGrid: ScheduledSlot[] = ["08:00", "10:00", "12:15", "17:15"].map((h) => ({ account: LINKEDIN_PAGE_ACCOUNT, at: brt(h) }));
  const base = {
    aammdd: "261022",
    reviewedMd: REVIEWED,
    // Fixa a janela do teste de horário em 261022 (12:00): o plano do #10772 não pode depender da rotação viva do platform.config.json (#10939).
    config: PINNED_CONFIG,
    pages: [page("diaria"), page("vjpixel")],
    instagramReady: true,
    published: { aammdd: "261022", entries: [] },
    video: { path: "v.mp4", exists: true, sizeBytes: 10 },
    editionUrl: EDITION_URL,
    linkedinPersonal: { ready: true } as const,
    publicVideo: { ready: true } as const,
    grid: pageGrid,
  };
  const by = (p: ReturnType<typeof planShortsPublish>) => Object.fromEntries(p.items.map((i) => [i.destination, i])) as Record<string, any>;

  it("antes do horário: LinkedIn pessoal pendente (Posts API não agenda), X vai pra Buffer com dueAt", () => {
    const p = by(planShortsPublish({ ...base, now: new Date("2026-10-22T03:00:00Z") }));
    assert.equal(p.linkedin_profile.action, "pending_schedule");
    assert.equal(p.x.action, "buffer");
    assert.equal(p.x.scheduledAt, brt("12:00"));
    assert.doesNotMatch(p.x.caption, /https?:\/\//, "#11617: sem link no texto do X");
  });

  it("depois do horário (ou --now): LinkedIn pessoal publica com o texto e o título do D1", () => {
    const p = by(planShortsPublish({ ...base, now: new Date("2026-10-22T03:00:00Z"), forceNow: true }));
    assert.equal(p.linkedin_profile.action, "publish");
    assert.equal(p.linkedin_profile.title, D1.title);
    assert.doesNotMatch(p.linkedin_profile.caption, /https?:\/\//, "#11617: sem link no texto do LinkedIn");
    // #12465/#13033: com `mention_verified` (ligado desde a medição de 15/11/2026) o
    // perfil pessoal leva a frase com a menção nativa da página, nunca a URL (o LinkedIn
    // a encurta em lnkd.in e autolinka `diar.ia.br` para o site). O X (@diariabr) nunca
    // leva a linha.
    assert.ok(
      p.linkedin_profile.caption.includes("Siga a @[diar.ia.br](urn:li:organization:110742958) para receber dicas e notícias de IA todos os dias"),
      p.linkedin_profile.caption,
    );
    assert.doesNotMatch(p.linkedin_profile.caption, /linkedin\.com\/company|lnkd\.in/);
    assert.doesNotMatch(p.x.caption, /Siga/);
    assert.equal(p.x.scheduledAt, null);
  });

  it("repost da página: ≥30 min depois do perfil e ≥2 h de cada um dos 4 posts da página", () => {
    const plan = planShortsPublish({ ...base, now: new Date("2026-10-22T03:00:00Z") });
    const repost = by(plan).linkedin_page_repost;
    assert.equal(repost.action, "guided");
    const t = Date.parse(repost.at);
    assert.ok(t >= Date.parse(brt("12:30")), `repost ${repost.at} antes de 30 min do perfil (12:00)`);
    for (const s of pageGrid) assert.ok(Math.abs(t - Date.parse(s.at)) >= 120 * 60_000, `repost ${repost.at} colado em ${s.at}`);
    assert.ok(!plan.slots.some((s) => s.destination === "linkedin_page_repost"), "o repost não é slot do vertical");
  });

  it("sem credencial do LinkedIn e sem R2: os dois são pulados com aviso, nunca somem", () => {
    const p = planShortsPublish({
      ...base,
      now: new Date("2026-10-22T16:00:00Z"),
      linkedinPersonal: { ready: false, reason: "LINKEDIN_PERSONAL_ACCESS_TOKEN ausente" },
      publicVideo: { ready: false, reason: "falta SHORTS_R2_BUCKET" },
    });
    const items = by(p);
    assert.equal(items.linkedin_profile.action, "skip_missing_credentials");
    assert.equal(items.x.action, "skip_missing_credentials");
    assert.ok(p.warnings.some((w) => w.startsWith("linkedin_profile: LINKEDIN_PERSONAL_ACCESS_TOKEN ausente")));
    assert.ok(p.warnings.some((w) => w.startsWith("x:") && w.includes("SHORTS_R2_BUCKET")));
  });

  it("envio ambíguo registrado (send_unknown) nunca é re-postado na rodada seguinte", () => {
    const published = upsertShortEntry({ aammdd: "261022", entries: [] }, { destination: "linkedin_profile", status: "send_unknown", id: "send_unknown-x", at: "2026-10-22T15:00:00Z" });
    const roundTrip = parseShortsPublishedFile(JSON.stringify(published), "261022");
    assert.equal(isDestinationDone(roundTrip, "linkedin_profile"), true);
    const p = by(planShortsPublish({ ...base, now: new Date("2026-10-22T16:00:00Z"), published: roundTrip }));
    assert.equal(p.linkedin_profile.action, "skip_done");
  });

  // F1: repost de um vídeo que não existe nunca é oferecido.
  it("F1: perfil pulado (sem credencial) e não registrado → repost skip_invalid com o motivo", () => {
    const p = planShortsPublish({ ...base, now: new Date("2026-10-22T03:00:00Z"), linkedinPersonal: { ready: false, reason: "token ausente" } });
    const repost = by(p).linkedin_page_repost;
    assert.equal(repost.action, "skip_invalid");
    assert.match(repost.detail, /linkedin_profile.*não sai nesta rodada/);
    assert.ok(!p.premises.some((x) => x.startsWith("linkedin_page_repost:")), "sem premissa de horário pro repost pulado");
  });

  it("F1: --only linkedin_page_repost sem o perfil registrado → skip_invalid; com o perfil registrado → guiado", () => {
    const sem = by(planShortsPublish({ ...base, now: new Date("2026-10-22T16:00:00Z"), only: ["linkedin_page_repost"] }));
    assert.equal(sem.linkedin_page_repost.action, "skip_invalid");
    assert.match(sem.linkedin_page_repost.detail, /não está registrado/);
    const published = upsertShortEntry({ aammdd: "261022", entries: [] }, { destination: "linkedin_profile", status: "published", id: "urn", url: "https://www.linkedin.com/feed/update/urn/", at: "2026-10-22T15:00:00Z" });
    const com = by(planShortsPublish({ ...base, now: new Date("2026-10-22T16:00:00Z"), only: ["linkedin_page_repost"], published, linkedinPersonal: { ready: false, reason: "x" } }));
    assert.equal(com.linkedin_page_repost.action, "guided");
    assert.ok(com.linkedin_page_repost.detail.includes("https://www.linkedin.com/feed/update/urn/"));
  });

  it("F1 em runtime: perfil falhou no --publish (sem registro) → repost vira skip_invalid; com sucesso, fica guiado", () => {
    const items = planShortsPublish({ ...base, now: new Date("2026-10-22T03:00:00Z"), forceNow: true }).items;
    const failed = blockRepostOnProfileFailure(items, [{ destination: "linkedin_profile", ok: false, error: "PROCESSING_FAILED" }]);
    assert.equal(failed.find((i) => i.destination === "linkedin_page_repost")!.action, "skip_invalid");
    assert.strictEqual(blockRepostOnProfileFailure(items, [{ destination: "linkedin_profile", ok: true, entry: {} }]), items);
    // Registro não gravado com a plataforma já tendo aceitado (ok:false + entry) não bloqueia: o vídeo existe.
    assert.strictEqual(blockRepostOnProfileFailure(items, [{ destination: "linkedin_profile", ok: false, entry: {}, error: "registro" }]), items);
  });

  // F4: teto de atraso do vídeo do perfil.
  it("F4: mais de 3 h depois do horário do perfil → skip_late (passo manual), e o repost não é oferecido", () => {
    const p = planShortsPublish({ ...base, now: new Date("2026-10-22T03:00:00Z") });
    const slotAt = Date.parse(p.slots.find((s) => s.destination === "linkedin_profile")!.at);
    const late = planShortsPublish({ ...base, now: new Date(slotAt + 3 * 3_600_000 + 60_000) });
    const items = by(late);
    assert.equal(items.linkedin_profile.action, "skip_late");
    assert.match(items.linkedin_profile.detail, /--mark linkedin_profile=URL/);
    assert.ok(late.warnings.some((w) => w.startsWith("linkedin_profile:") && w.includes("teto 3 h")));
    assert.equal(items.linkedin_page_repost.action, "skip_invalid");
  });

  it("F4: dentro do teto publica; --now publica mesmo bem atrasado", () => {
    const p = planShortsPublish({ ...base, now: new Date("2026-10-22T03:00:00Z") });
    const slotAt = Date.parse(p.slots.find((s) => s.destination === "linkedin_profile")!.at);
    assert.equal(by(planShortsPublish({ ...base, now: new Date(slotAt + 3 * 3_600_000 - 60_000) })).linkedin_profile.action, "publish");
    assert.equal(by(planShortsPublish({ ...base, now: new Date(slotAt + 20 * 3_600_000), forceNow: true })).linkedin_profile.action, "publish");
  });
});

describe("#10772 grade", () => {
  it("destinos do vertical viram contas da grade; o 4º post pessoal ocupa linkedin:pessoal", () => {
    const g = gridFromShortsPublished({
      entries: [
        { destination: "linkedin_profile", at: "2026-10-22T15:00:00Z" },
        { destination: "linkedin_page_repost", at: "2026-10-22T17:00:00Z" },
        { destination: "x", scheduled_at: "2026-10-22T15:00:00Z", at: "2026-10-22T03:00:00Z" },
      ],
    });
    assert.deepEqual(g.map((s) => s.account), ["linkedin:pessoal", "linkedin:diaria", "twitter:diaria"]);
    assert.equal(g[2].at, "2026-10-22T15:00:00Z");
    assert.deepEqual(gridFromLinkedInPersonalIntent({ status: "armed", scheduled_at: "2026-10-22T20:15:00Z" }).map((s) => s.account), ["linkedin:pessoal"]);
    assert.deepEqual(gridFromLinkedInPersonalIntent({ status: "expired", scheduled_at: "2026-10-22T20:15:00Z" }), []);
  });

  it("repost sem horário com 2 h de folga na janela: cai em 30 min depois do perfil, com aviso", () => {
    const s = planLinkedInRepostSlot({ aammdd: "261022", profileAt: brt("21:50"), grid: [] });
    assert.equal(s.at, brt("22:20"));
    assert.match(s.warning ?? "", /não achou horário/);
  });
});

/** LinkedIn falsa: grava cada chamada e responde pela URL. */
function fakeLinkedIn(opts: { statuses?: string[]; postStatus?: number; postThrows?: boolean } = {}) {
  const calls: Array<{ url: string; method: string; body: any }> = [];
  const statuses = [...(opts.statuses ?? ["PROCESSING", "AVAILABLE"])];
  const fetchFn = async (url: string, init?: RequestInit): Promise<Response> => {
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : init?.body;
    calls.push({ url, method, body });
    if (url === LINKEDIN_VIDEOS_INIT_URL) {
      return Response.json({
        value: {
          video: "urn:li:video:V1",
          uploadToken: "",
          uploadInstructions: [
            { uploadUrl: "https://up.example/p1", firstByte: 0, lastByte: 5 },
            { uploadUrl: "https://up.example/p2", firstByte: 6, lastByte: 9 },
          ],
        },
      });
    }
    if (url.startsWith("https://up.example/")) return new Response(null, { status: 200, headers: { etag: `etag-${url.slice(-2)}` } });
    if (url === LINKEDIN_VIDEOS_FINALIZE_URL) return new Response(null, { status: 200 });
    if (url.startsWith("https://api.linkedin.com/rest/videos/")) return Response.json({ status: statuses.shift() ?? "AVAILABLE" });
    if (url === LINKEDIN_POSTS_URL) {
      if (opts.postThrows) throw new Error("socket hang up");
      return new Response(null, { status: opts.postStatus ?? 201, headers: { "x-restli-id": "urn:li:share:99" } });
    }
    throw new Error(`URL inesperada ${url}`);
  };
  return { calls, deps: { fetchFn, sleep: async () => {}, log: () => {}, now: () => new Date("2026-10-22T15:00:00Z") } };
}

describe("#10772 Videos API do LinkedIn", () => {
  const bytes = new Uint8Array(10);

  it("initializeUpload → PUT das partes → finalize com os ETags → espera AVAILABLE → post com a URN do vídeo", async () => {
    const li = fakeLinkedIn();
    const r = await postVideoToPersonalProfile({ deps: li.deps, creds: CREDS, apiVersion: "202608", text: "Texto", title: "Título", bytes });
    assert.deepEqual(r, { ok: true, postUrn: "urn:li:share:99", imageUsed: false });
    assert.equal(li.calls[0].body.initializeUploadRequest.owner, "urn:li:person:abc");
    assert.equal(li.calls[0].body.initializeUploadRequest.fileSizeBytes, 10);
    const fin = li.calls.find((c) => c.url === LINKEDIN_VIDEOS_FINALIZE_URL)!;
    assert.deepEqual(fin.body.finalizeUploadRequest.uploadedPartIds, ["etag-p1", "etag-p2"]);
    const post = li.calls.find((c) => c.url === LINKEDIN_POSTS_URL)!;
    assert.equal(post.body.author, "urn:li:person:abc");
    assert.deepEqual(post.body.content, { media: { id: "urn:li:video:V1", title: "Título" } });
  });

  it("PROCESSING_FAILED aborta ANTES do post (nada no perfil)", async () => {
    const li = fakeLinkedIn({ statuses: ["PROCESSING_FAILED"] });
    await assert.rejects(publishLinkedInProfileVideo(li.deps, CREDS, "202608", Buffer.alloc(10), "Texto", "Título"), /PROCESSING_FAILED/);
    assert.ok(!li.calls.some((c) => c.url === LINKEDIN_POSTS_URL));
  });

  it("timeout no POST do post vira send_unknown (registrado, nunca re-tentado)", async () => {
    const li = fakeLinkedIn({ postThrows: true });
    const out = await publishLinkedInProfileVideo(li.deps, CREDS, "202608", Buffer.alloc(10), "Texto", "Título");
    assert.equal(out.entry.status, "send_unknown");
    assert.match(out.warnings?.[0] ?? "", /confira o perfil/);
    assert.equal(resolveShortEntryState(out.entry), "unknown");
  });

  it("sucesso registra published com a URL do post", async () => {
    const out = await publishLinkedInProfileVideo(fakeLinkedIn().deps, CREDS, "202608", Buffer.alloc(10), "Texto", "Título");
    assert.equal(out.entry.status, "published");
    assert.equal(out.entry.url, "https://www.linkedin.com/feed/update/urn:li:share:99/");
  });

  it("instruções de upload com buraco ou que não cobrem o arquivo são recusadas antes do 1º PUT", () => {
    assert.throws(() => validateUploadInstructions([{ uploadUrl: "https://a", firstByte: 0, lastByte: 3 }, { uploadUrl: "https://b", firstByte: 5, lastByte: 9 }], 10), /não contíguas/);
    assert.throws(() => validateUploadInstructions([{ uploadUrl: "https://a", firstByte: 0, lastByte: 3 }], 10), /cobrem 4 bytes/);
  });
});

describe("#10772 registro e estado", () => {
  it("--mark x=buffer:{id} aceita o id do post da Buffer (ainda sem URL)", () => {
    assert.deepEqual(parseMarkArg("x=buffer:abc_123"), { destination: "x", url: null, bufferId: "abc_123" });
    assert.deepEqual(parseMarkArg("linkedin_page_repost=https://www.linkedin.com/feed/update/x"), { destination: "linkedin_page_repost", url: "https://www.linkedin.com/feed/update/x" });
    assert.throws(() => parseMarkArg("youtube_shorts=buffer:abc"), /DESTINO=URL/);
  });

  it("F6: --mark x=buffer:{id} --scheduled-at grava entrada scheduled com o horário normalizado", () => {
    const at = "2026-10-22T03:00:00.000Z";
    const r = buildMarkEntry(parseMarkArg("x=buffer:abc_123"), "2026-10-22T12:00:00-03:00", at);
    assert.deepEqual(r, { ok: true, entry: { destination: "x", status: "scheduled", id: "buffer:abc_123", scheduled_at: "2026-10-22T15:00:00.000Z", at } });
    const reg = upsertShortEntry({ aammdd: "261022", entries: [] }, (r as { ok: true; entry: any }).entry);
    assert.equal(isDestinationDone(parseShortsPublishedFile(JSON.stringify(reg), "261022"), "x"), true);
    assert.equal(resolveShortEntryState((r as { ok: true; entry: any }).entry, new Date(at)), "scheduled");
  });

  it("F6: --mark x=buffer sem --scheduled-at grava scheduled_at null; --scheduled-at inválido ou fora do buffer é recusado", () => {
    const sem = buildMarkEntry(parseMarkArg("x=buffer:abc"), undefined, "2026-10-22T03:00:00.000Z");
    assert.equal(sem.ok && sem.entry.scheduled_at, null);
    assert.deepEqual(buildMarkEntry(parseMarkArg("x=buffer:abc"), "amanhã", "t"), { ok: false, error: "--scheduled-at só vale com --mark x=buffer:{id} (ou tiktok=buffer:{id}) e precisa ser ISO 8601" });
    assert.equal(buildMarkEntry(parseMarkArg("youtube_shorts=https://youtu.be/AbCdEfGhIjK"), "2026-10-22T15:00:00Z", "t").ok, false);
    const url = buildMarkEntry(parseMarkArg("youtube_shorts=https://youtu.be/AbCdEfGhIjK"), undefined, "t");
    assert.deepEqual(url, { ok: true, entry: { destination: "youtube_shorts", status: "published", id: "AbCdEfGhIjK", url: "https://youtu.be/AbCdEfGhIjK", at: "t" } });
  });

  it("F6: ramo buffer do --publish sobe o vídeo e devolve text/dueAt/videoUrl; erro do R2 (síncrono ou não) vira ok:false", async () => {
    const item = { destination: "x", mode: "guided", action: "buffer", caption: "Texto", scheduledAt: "2026-10-22T15:00:00.000Z", detail: "d" } as const;
    let calls = 0;
    const ok = await prepareBufferItem(item, async () => {
      calls++;
      return "https://pub.r2.dev/shorts/v.mp4";
    });
    assert.deepEqual(ok, { destination: "x", status: "handoff", ok: true, pending_buffer_create: true, buffer: { text: "Texto", dueAt: "2026-10-22T15:00:00.000Z", videoUrl: "https://pub.r2.dev/shorts/v.mp4" } });
    assert.equal(calls, 1);
    const sync = await prepareBufferItem(item, () => {
      throw new Error("R2 não configurado (SHORTS_R2_BUCKET)");
    });
    assert.deepEqual(sync, { destination: "x", status: "failed", ok: false, error: "R2 não configurado (SHORTS_R2_BUCKET)" });
    const async_ = await prepareBufferItem(item, async () => Promise.reject(new Error("PUT 403")));
    assert.equal(async_.ok, false);
    assert.equal(async_.status, "failed");
    assert.equal("buffer" in async_, false);
  });

  it("estado normalizado (#573): agendado no passado ou sem horário não é 'publicado'", () => {
    const now = new Date("2026-10-22T16:00:00Z");
    assert.equal(resolveShortEntryState({ status: "published" }, now), "published");
    assert.equal(resolveShortEntryState({ status: "scheduled", scheduled_at: "2026-10-22T22:00:00Z" }, now), "scheduled");
    assert.equal(resolveShortEntryState({ status: "scheduled", scheduled_at: "2026-10-22T15:00:00Z" }, now), "unknown");
    assert.equal(resolveShortEntryState({ status: "scheduled", scheduled_at: null }, now), "unknown");
  });
});
