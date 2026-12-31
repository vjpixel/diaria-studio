/**
 * #11547 — capa do vertical (o Still do Premiere) nos destinos que aceitam:
 * Facebook (`/{video-id}/thumbnails`), LinkedIn perfil (`uploadThumbnail`),
 * YouTube Shorts (`thumbnails.set`), TikTok/Buffer (`thumbnailOffset`; o X ignora
 * o campo e não recebe nem registra capa, #15734) e o registro
 * por destino em `06-shorts-published.json`. Tudo com fetch falso — nenhuma
 * chamada real a Facebook/LinkedIn/Buffer/YouTube.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SHORT_COVER_FILE,
  SHORT_COVER_SOURCE_FILE,
  bufferThumbnailOffsetMs,
  carryOverCover,
  parseShortCoverSource,
  planCoverDestination,
  stillTimecodeOffsetMs,
  withMissingCoverRecord,
} from "../scripts/lib/diaria/short-cover.ts";
import { enqueueInstagramReel, publishInstagramReel } from "../scripts/publish-shorts/instagram.ts";
import { publishLinkedInProfileVideo } from "../scripts/publish-shorts/linkedin.ts";
import { setFacebookVideoThumbnail, publishFacebookReel, type GraphDeps } from "../scripts/publish-shorts/facebook.ts";
import { publishYouTubeShort } from "../scripts/publish-shorts/youtube.ts";
import {
  buildMarkEntry,
  parseThumbnailOffsetArg,
  readShortCover,
} from "../scripts/publish-shorts/run-checks.ts";
import { prepareBufferItem } from "../scripts/publish-shorts/buffer.ts";
import { writeShortCoverSourceSidecar } from "../scripts/fetch-drive-video.ts";
import { LINKEDIN_VIDEOS_FINALIZE_URL, LINKEDIN_VIDEOS_INIT_URL } from "../scripts/lib/linkedin-video.ts";
import { LINKEDIN_POSTS_URL } from "../scripts/lib/linkedin-personal.ts";
import type { YouTubeUploadDeps } from "../scripts/lib/diaria/youtube-upload.ts";
import { parseShortsPublishedFile } from "../scripts/lib/diaria/short-video.ts";

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);

describe("#11547 timecode do Still → thumbnailOffset (ms)", () => {
  it("frame 0 do Premiere (o caso da 261029) vira 0", () => {
    assert.equal(stillTimecodeOffsetMs("Diaria comentada_Instagram_V1.00_00_00_00.Still001.jpg"), 0);
  });
  it("segundos + frames a 30 fps", () => {
    assert.equal(stillTimecodeOffsetMs("261027 Vertical (Instagram).00_00_03_08.Still001.jpg"), 3267);
    assert.equal(stillTimecodeOffsetMs("x.00_01_02_15.Still001.jpg"), 62_500);
  });
  it("sem timecode ou timecode inválido → null (não chuta frame)", () => {
    assert.equal(stillTimecodeOffsetMs("capa.jpg"), null);
    assert.equal(stillTimecodeOffsetMs("x.00_00_75_00.Still001.jpg"), null);
    assert.equal(stillTimecodeOffsetMs("x.00_00_01_45.Still001.jpg"), null);
  });
  it("sidecar só vale se o tamanho bate com a capa no disco", () => {
    const raw = JSON.stringify({ name: "V1.00_00_00_00.Still001.jpg", bytes: 9 });
    assert.equal(bufferThumbnailOffsetMs(parseShortCoverSource(raw, 9)), 0);
    assert.equal(parseShortCoverSource(raw, 10), null, "capa trocada depois: o nome não diz mais nada");
    assert.equal(parseShortCoverSource("{", 9), null);
    assert.equal(parseShortCoverSource(null, 9), null);
    assert.equal(bufferThumbnailOffsetMs(null), null);
  });
});

describe("#11547 plano da capa por destino", () => {
  const ctx = { coverPath: "/e/04-youtube-short-capa.jpg", coverUploadReady: true, bufferOffsetMs: 0 };
  it("cada destino com o método certo", () => {
    assert.equal(planCoverDestination({ destination: "facebook:diaria" }, ctx), "thumbnail_upload");
    assert.equal(planCoverDestination({ destination: "linkedin_profile" }, ctx), "thumbnail_upload");
    // #12100: o plano diz que só a miniatura 16:9 muda; o feed de Shorts é manual.
    assert.match(planCoverDestination({ destination: "youtube_shorts", mode: "api" }, ctx), /^thumbnails_set \(só a miniatura 16:9; .*manual/);
    assert.match(planCoverDestination({ destination: "youtube_shorts", mode: "guided" }, ctx), /^guided/);
    assert.equal(planCoverDestination({ destination: "instagram" }, ctx), "cover_url");
    assert.equal(planCoverDestination({ destination: "tiktok" }, ctx), "thumbnail_offset 0 ms");
    assert.match(planCoverDestination({ destination: "threads_profile" }, ctx), /^unsupported/);
  });
  it("sem capa → automático; TikTok sem timecode → a Buffer escolhe", () => {
    const none = { coverPath: null, coverUploadReady: true, bufferOffsetMs: null };
    assert.equal(planCoverDestination({ destination: "facebook:diaria" }, none), "automatic");
    assert.equal(planCoverDestination({ destination: "tiktok" }, none), "automatic");
    assert.match(planCoverDestination({ destination: "tiktok" }, { ...ctx, bufferOffsetMs: null }), /^automatic/);
  });
});

/** Graph falsa: responde em sequência e grava o corpo de cada chamada. */
function fakeGraph(responses: Array<Record<string, unknown> | Error>) {
  const calls: Array<{ url: string; form: Record<string, unknown> | null }> = [];
  let i = 0;
  const deps: GraphDeps = {
    fetch: async (url, init) => {
      const form = init?.body instanceof FormData ? Object.fromEntries([...init.body]) : init?.body instanceof URLSearchParams ? Object.fromEntries(init.body) : null;
      calls.push({ url, form });
      const r = responses[i++];
      if (!r) throw new Error(`chamada inesperada: ${url}`);
      if (r instanceof Error) throw r;
      const { __http, ...json } = r as any;
      return new Response(JSON.stringify(json), { status: __http ?? 200 });
    },
    sleep: async () => {},
    now: () => new Date("2026-10-29T08:00:00Z"),
    log: () => {},
  };
  return { deps, calls };
}
const page = { slug: "diaria", enabled: true, pageId: "179", token: "tok", missing: [] as string[], utmContent: "page-diaria" };
function mp4(seconds: number): Buffer {
  const p = Buffer.alloc(100);
  p.writeUInt32BE(1000, 12);
  p.writeUInt32BE(seconds * 1000, 16);
  const mvhd = Buffer.concat([Buffer.from([0, 0, 0, 108, 0x6d, 0x76, 0x68, 0x64]), p]);
  return Buffer.concat([Buffer.from([0, 0, 0, 8, 0x66, 0x74, 0x79, 0x70]), Buffer.from([0, 0, 0, 116, 0x6d, 0x6f, 0x6f, 0x76]), mvhd]);
}

const READY = [{ video_id: "v1" }, { success: true }, { success: true }, { status: { video_status: "ready" } }];
const AUTO = { id: "auto", is_preferred: true };
const isThumbPost = (c: { url: string; form: Record<string, unknown> | null }) => c.url.endsWith("/thumbnails") && !!c.form?.source;

describe("#11547 Facebook: POST /{video-id}/thumbnails logo depois do upload", () => {
  it("Reels (≤90 s): lê antes, POST {success:true} (formato real), relê; registro cover ok com 1 POST", async () => {
    const { deps, calls } = fakeGraph([...READY, { data: [AUTO] }, { success: true }, { data: [{ ...AUTO, is_preferred: false }, { id: "cover1", is_preferred: true }] }]);
    const out = await publishFacebookReel(deps, page, "v25.0", mp4(60), "legenda", null, JPEG);
    assert.match(calls[4].url, /\/v25\.0\/v1\/thumbnails\?/);
    assert.equal(calls[4].form, null, "a leitura anterior é GET");
    const thumb = calls[5];
    assert.match(thumb.url, /\/v25\.0\/v1\/thumbnails$/);
    assert.equal(thumb.form?.is_preferred, "true");
    assert.ok(thumb.form?.source instanceof Blob);
    assert.equal(calls.filter(isThumbPost).length, 1);
    assert.deepEqual(out.entry.cover, {
      method: "thumbnail_upload", ok: true,
      facebook_thumbnail_observations: out.entry.cover?.facebook_thumbnail_observations,
    });
    const persisted = parseShortsPublishedFile(JSON.stringify({ aammdd: "261217", entries: [out.entry] }), "261217");
    assert.deepEqual(persisted?.entries[0].cover?.facebook_thumbnail_observations?.map(o => o.phase), ["before", "post", "after"]);
    assert.equal(out.entry.status, "published");
  });

  it("/videos resumable (>90 s): também recebe a capa", async () => {
    const big = mp4(120);
    const { deps, calls } = fakeGraph([
      { upload_session_id: "s", video_id: "v2", start_offset: "0", end_offset: String(big.length) },
      { start_offset: String(big.length), end_offset: String(big.length) },
      { success: true },
      { status: { video_status: "ready" } },
      { data: [AUTO] },
      { success: true },
      { data: [{ id: "cover2", is_preferred: true }] },
    ]);
    const out = await publishFacebookReel(deps, page, "v25.0", big, "legenda", null, JPEG);
    assert.match(calls[5].url, /\/v2\/thumbnails$/);
    assert.equal(out.entry.cover?.ok, true);
  });

  // Formato do POST: Graph API `POST /{video-id}/thumbnails` devolve só { "success": true } (lição #15759/#15868, sem `id`).
  it("#15866: leitura anterior vazia + POST {success:true} + 'nova preferida' → NÃO confirma (pode ser a automática tardia), 1 POST", async () => {
    const { deps, calls } = fakeGraph([...READY, { data: [] }, { success: true }, { data: [{ id: "auto-late", is_preferred: true }] }]);
    const out = await publishFacebookReel(deps, page, "v25.0", mp4(60), "legenda", null, JPEG);
    assert.equal(out.entry.cover?.ok, false);
    assert.match(out.entry.cover?.error ?? "", /capa não confirmada/);
    assert.equal(calls.filter(isThumbPost).length, 1, "não repete o POST");
    assert.equal(out.entry.id, "v1");
  });

  it("#15866: leitura anterior só com não-preferidas também não confirma", async () => {
    const { deps, calls } = fakeGraph([...READY, { data: [{ id: "a", is_preferred: false }] }, { success: true }, { data: [{ id: "n", is_preferred: true }] }]);
    const out = await publishFacebookReel(deps, page, "v25.0", mp4(60), "legenda", null, JPEG);
    assert.equal(out.entry.cover?.ok, false);
    assert.equal(calls.filter(isThumbPost).length, 1);
  });

  it("#15866: GET de /thumbnails pede limit=100", async () => {
    const { deps, calls } = fakeGraph([...READY, { data: [AUTO] }, { success: true }, { data: [{ id: "n", is_preferred: true }] }]);
    await publishFacebookReel(deps, page, "v25.0", mp4(60), "legenda", null, JPEG);
    assert.match(calls[4].url, /limit=100/);
  });

  it("#15866: POST success:true e as 3 releituras falham por transporte → não repete o POST", async () => {
    const { deps, calls } = fakeGraph([...READY, { data: [AUTO] }, { success: true }, new Error("ECONNRESET"), new Error("ECONNRESET"), new Error("ECONNRESET")]);
    const out = await publishFacebookReel(deps, page, "v25.0", mp4(60), "legenda", null, JPEG);
    assert.equal(out.entry.cover?.ok, false);
    assert.match(out.entry.cover?.error ?? "", /aceito \(success:true\).*não repete o POST/);
    assert.equal(calls.filter(isThumbPost).length, 1);
  });

  it("resposta com id também serve, mas só vale a preferida com esse id", async () => {
    const { deps } = fakeGraph([...READY, { data: [AUTO] }, { success: true, id: "mine" }, { data: [AUTO, { id: "other", is_preferred: true }] }, { data: [AUTO, { id: "other", is_preferred: true }] }, { data: [{ id: "mine", is_preferred: true }] }]);
    const out = await publishFacebookReel(deps, page, "v25.0", mp4(60), "legenda", null, JPEG);
    assert.equal(out.entry.cover?.ok, true);
  });

  it("#15737 (caso real): POST success:true mas releitura sem NOVA preferida → falha registrada, vídeo preservado", async () => {
    // Só a miniatura automática segue preferida: o código antigo marcava ok com o success:true.
    const { deps, calls } = fakeGraph([
      ...READY, { data: [AUTO] },
      ...Array.from({ length: 3 }, () => [{ success: true }, { data: [AUTO] }, { data: [AUTO] }, { data: [AUTO] }]).flat(),
    ]);
    const out = await publishFacebookReel(deps, page, "v25.0", mp4(60), "legenda", null, JPEG);
    assert.equal(out.entry.id, "v1");
    assert.equal(out.entry.status, "published");
    assert.equal(out.entry.cover?.ok, false);
    assert.match(out.entry.cover?.error ?? "", /nenhuma capa nova/);
    assert.match(out.warnings?.join(" ") ?? "", /capa não aplicada/);
    assert.equal(calls.filter(isThumbPost).length, 3);
    assert.equal(calls.filter(c => c.form?.upload_phase === "start").length, 1, "vídeo não é reenviado");
  });

  it("persistência assíncrona: nova preferida só aparece na 2ª releitura → 1 POST", async () => {
    const { deps, calls } = fakeGraph([...READY, { data: [AUTO] }, { success: true }, { data: [AUTO] }, { data: [AUTO, { id: "late", is_preferred: true }] }]);
    const out = await publishFacebookReel(deps, page, "v25.0", mp4(60), "legenda", null, JPEG);
    assert.equal(out.entry.cover?.ok, true);
    assert.equal(calls.filter(isThumbPost).length, 1);
  });

  it("falha de transporte e 5xx repetem o POST; a 2ª tentativa confirma", async () => {
    for (const fail of [new Error("ECONNRESET"), { __http: 503, error: { message: "unavailable" } }]) {
      const { deps, calls } = fakeGraph([...READY, { data: [AUTO] }, fail, { success: true }, { data: [{ id: "new", is_preferred: true }] }]);
      const out = await publishFacebookReel(deps, page, "v25.0", mp4(60), "legenda", null, JPEG);
      assert.equal(out.entry.cover?.ok, true);
      assert.equal(calls.filter(isThumbPost).length, 2);
    }
  });

  it("4xx definitivo no POST: 1 chamada só, sem repetir 3x; vídeo preservado", async () => {
    const { deps, calls } = fakeGraph([...READY, { data: [AUTO] }, { __http: 400, error: { message: "bad image", code: 100 } }]);
    const out = await publishFacebookReel(deps, page, "v25.0", mp4(60), "legenda", null, JPEG);
    assert.equal(out.entry.id, "v1");
    assert.equal(out.entry.cover?.ok, false);
    assert.match(out.entry.cover?.error ?? "", /thumbnails/);
    assert.match((out.warnings ?? []).join("\n"), /capa não aplicada/);
    assert.equal(calls.filter(isThumbPost).length, 1);
  });

  it("token inválido (190) na releitura interrompe sem novo POST", async () => {
    const { deps, calls } = fakeGraph([...READY, { data: [AUTO] }, { success: true }, { __http: 400, error: { message: "token", code: 190 } }]);
    const out = await publishFacebookReel(deps, page, "v25.0", mp4(60), "legenda", null, JPEG);
    assert.equal(out.entry.cover?.ok, false);
    assert.equal(calls.filter(isThumbPost).length, 1);
  });

  it("leitura anterior falha (5xx): não posta cego, repete e depois confirma", async () => {
    const { deps, calls } = fakeGraph([...READY, { __http: 503, error: { message: "x" } }, { data: [AUTO] }, { success: true }, { data: [{ id: "new", is_preferred: true }] }]);
    const out = await publishFacebookReel(deps, page, "v25.0", mp4(60), "legenda", null, JPEG);
    assert.equal(out.entry.cover?.ok, true);
    assert.equal(calls.filter(isThumbPost).length, 1);
  });

  it("diária e vjpixel usam a própria Página nas leituras", async () => {
    for (const slug of ["diaria", "vjpixel"]) {
      const { deps, calls } = fakeGraph([
        { video_id: slug }, { success: true }, { success: true }, { status: { video_status: "ready" } },
        { data: [AUTO] }, { success: true }, { data: [{ id: "custom", is_preferred: true }] },
      ]);
      const out = await publishFacebookReel(deps, { ...page, slug }, "v25.0", mp4(60), "legenda", null, JPEG);
      assert.equal(out.entry.cover?.ok, true);
      assert.ok(calls.filter(c => c.url.includes("/thumbnails?")).every(c => c.url.includes(`/${slug}/thumbnails?`)));
    }
  });

  it("sem capa: nenhuma chamada a /thumbnails e sem campo cover", async () => {
    const { deps, calls } = fakeGraph([{ video_id: "v1" }, { success: true }, { success: true }, { status: { video_status: "ready" } }]);
    const out = await publishFacebookReel(deps, page, "v25.0", mp4(60), "legenda", null);
    assert.equal(calls.length, 4);
    assert.equal(out.entry.cover, undefined);
  });
});

describe("#11547 Instagram: o registro diz que a capa foi (cover_url)", () => {
  it("publish direto e fila do Worker", async () => {
    const seq = [{ id: "c" }, { success: true }, { status_code: "FINISHED" }, { id: "m" }, { permalink: "p" }];
    const deps: GraphDeps = { fetch: async () => Response.json(seq.shift()), sleep: async () => {}, now: () => new Date(), log: () => {} };
    const direct = await publishInstagramReel(deps, "ig", "t", "v25.0", Buffer.from("v"), "c", [], "https://cdn/c.jpg");
    assert.deepEqual(direct.entry.cover, { method: "cover_url", ok: true });
    const queued = await enqueueInstagramReel(
      { uploadVideo: async () => "https://cdn/v.mp4", uploadCover: async () => undefined, enqueue: async () => ({ key: "k", scheduled_at: "2026-10-30T12:00:00Z" }), now: () => new Date("2026-10-29") },
      { caption: "x", scheduledAt: "2026-10-30T12:00:00Z", igAccount: "diaria", idempotencyKey: "k" },
      [],
    );
    assert.equal(queued.entry.cover, undefined, "sem capa no R2: frame automático, sem registro de capa");
  });
});

/** LinkedIn falsa com `thumbnailUploadUrl`. */
function fakeLinkedIn(
  opts: {
    thumbStatus?: number;
    finalizeFailsWithThumb?: boolean;
    initFailsWithThumb?: boolean;
    partStatus?: number;
    neverAvailable?: boolean;
    /** #11702: status do vídeo enquanto o upload declarou `uploadThumbnail: true`. */
    statusWithThumb?: "PROCESSING_FAILED" | "PROCESSING";
  } = {},
) {
  const calls: Array<{ url: string; method: string; body: any }> = [];
  let initBody: any = null;
  const fetchFn = async (url: string, init?: RequestInit): Promise<Response> => {
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : init?.body;
    calls.push({ url, method, body });
    if (url === LINKEDIN_VIDEOS_INIT_URL) {
      initBody = body;
      if (opts.initFailsWithThumb && body.initializeUploadRequest.uploadThumbnail) return new Response("bad thumbnail", { status: 400 });
      return Response.json({
        value: {
          video: "urn:li:video:V1",
          uploadToken: "",
          uploadInstructions: [{ uploadUrl: "https://up.example/p1", firstByte: 0, lastByte: 9 }],
          ...(body.initializeUploadRequest.uploadThumbnail ? { thumbnailUploadUrl: "https://up.example/thumb" } : {}),
        },
      });
    }
    if (url === "https://up.example/thumb") return new Response(null, { status: opts.thumbStatus ?? 201 });
    if (url.startsWith("https://up.example/")) return new Response(null, { status: opts.partStatus ?? 200, headers: { etag: "etag-1" } });
    if (url === LINKEDIN_VIDEOS_FINALIZE_URL) {
      return new Response(null, { status: opts.finalizeFailsWithThumb && initBody?.initializeUploadRequest.uploadThumbnail ? 400 : 200 });
    }
    if (url.startsWith("https://api.linkedin.com/rest/videos/")) {
      if (opts.statusWithThumb && initBody?.initializeUploadRequest.uploadThumbnail) return Response.json({ status: opts.statusWithThumb });
      return Response.json({ status: opts.neverAvailable ? "PROCESSING" : "AVAILABLE" });
    }
    if (url === LINKEDIN_POSTS_URL) return new Response(null, { status: 201, headers: { "x-restli-id": "urn:li:share:99" } });
    throw new Error(`URL inesperada ${url}`);
  };
  return { calls, deps: { fetchFn, sleep: async () => {}, log: () => {}, now: () => new Date("2026-10-29T15:00:00Z") } };
}
const CREDS = { accessToken: "tok", personUrn: "urn:li:person:abc", expiresAt: null };

describe("#11547 LinkedIn perfil: uploadThumbnail + PUT do JPEG", () => {
  it("pede uploadThumbnail:true, sobe o JPEG antes do finalize e registra a capa", async () => {
    const li = fakeLinkedIn();
    const out = await publishLinkedInProfileVideo(li.deps, CREDS, "202608", Buffer.alloc(10), "Texto", "Título", JPEG);
    assert.equal(li.calls[0].body.initializeUploadRequest.uploadThumbnail, true);
    const iThumb = li.calls.findIndex((c) => c.url === "https://up.example/thumb");
    const iFin = li.calls.findIndex((c) => c.url === LINKEDIN_VIDEOS_FINALIZE_URL);
    assert.ok(iThumb > 0 && iThumb < iFin, "miniatura sobe antes do finalizeUpload");
    assert.equal(li.calls[iThumb].method, "PUT");
    assert.equal(out.entry.status, "published");
    assert.deepEqual(out.entry.cover, { method: "thumbnail_upload", ok: true });
  });

  it("PUT da miniatura falhou: vídeo sai mesmo assim, cover ok=false + aviso", async () => {
    const li = fakeLinkedIn({ thumbStatus: 500 });
    const out = await publishLinkedInProfileVideo(li.deps, CREDS, "202608", Buffer.alloc(10), "Texto", "Título", JPEG);
    assert.equal(out.entry.status, "published");
    assert.equal(out.entry.cover?.ok, false);
    assert.match((out.warnings ?? []).join("\n"), /capa não aplicada/);
  });

  it("upload com capa recusado antes do envio → tenta de novo SEM capa (nada no perfil ainda)", async () => {
    const li = fakeLinkedIn({ finalizeFailsWithThumb: true });
    const out = await publishLinkedInProfileVideo(li.deps, CREDS, "202608", Buffer.alloc(10), "Texto", "Título", JPEG);
    const inits = li.calls.filter((c) => c.url === LINKEDIN_VIDEOS_INIT_URL);
    assert.deepEqual(inits.map((c) => c.body.initializeUploadRequest.uploadThumbnail), [true, false]);
    assert.equal(li.calls.filter((c) => c.url === LINKEDIN_POSTS_URL).length, 1, "um post só");
    assert.equal(out.entry.status, "published");
    assert.equal(out.entry.cover?.ok, false);
  });

  it("#11660: initializeUpload recusado com uploadThumbnail:true → repete sem capa", async () => {
    const li = fakeLinkedIn({ initFailsWithThumb: true });
    const out = await publishLinkedInProfileVideo(li.deps, CREDS, "202608", Buffer.alloc(10), "Texto", "Título", JPEG);
    const inits = li.calls.filter((c) => c.url === LINKEDIN_VIDEOS_INIT_URL);
    assert.deepEqual(inits.map((c) => c.body.initializeUploadRequest.uploadThumbnail), [true, false]);
    assert.equal(out.entry.status, "published");
  });

  it("#11660: parte do vídeo falhou (não é a capa) → NÃO sobe o vertical de novo", async () => {
    const li = fakeLinkedIn({ partStatus: 500 });
    await publishLinkedInProfileVideo(li.deps, CREDS, "202608", Buffer.alloc(10), "Texto", "Título", JPEG).catch(() => null);
    assert.equal(li.calls.filter((c) => c.url === LINKEDIN_VIDEOS_INIT_URL).length, 1, "uma tentativa só");
    assert.equal(li.calls.filter((c) => c.url === LINKEDIN_POSTS_URL).length, 0);
  });

  it("#11660: timeout do processamento (nunca AVAILABLE) → NÃO repete sem capa", async () => {
    const li = fakeLinkedIn({ neverAvailable: true });
    await publishLinkedInProfileVideo(li.deps, CREDS, "202608", Buffer.alloc(10), "Texto", "Título", JPEG).catch(() => null);
    assert.equal(li.calls.filter((c) => c.url === LINKEDIN_VIDEOS_INIT_URL).length, 1, "uma tentativa só");
    assert.equal(li.calls.filter((c) => c.url === LINKEDIN_POSTS_URL).length, 0);
  });

  it("#11702: PUT da miniatura falhou + PROCESSING_FAILED → repete sem capa e publica", async () => {
    const li = fakeLinkedIn({ thumbStatus: 500, statusWithThumb: "PROCESSING_FAILED" });
    const out = await publishLinkedInProfileVideo(li.deps, CREDS, "202608", Buffer.alloc(10), "Texto", "Título", JPEG);
    const inits = li.calls.filter((c) => c.url === LINKEDIN_VIDEOS_INIT_URL);
    assert.deepEqual(inits.map((c) => c.body.initializeUploadRequest.uploadThumbnail), [true, false]);
    assert.equal(li.calls.filter((c) => c.url === LINKEDIN_POSTS_URL).length, 1, "um post só");
    assert.equal(out.entry.status, "published");
    assert.equal(out.entry.cover?.ok, false);
  });

  it("#11702: PUT da miniatura falhou + nunca AVAILABLE → repete sem capa e publica", async () => {
    const li = fakeLinkedIn({ thumbStatus: 500, statusWithThumb: "PROCESSING" });
    const out = await publishLinkedInProfileVideo(li.deps, CREDS, "202608", Buffer.alloc(10), "Texto", "Título", JPEG);
    const inits = li.calls.filter((c) => c.url === LINKEDIN_VIDEOS_INIT_URL);
    assert.deepEqual(inits.map((c) => c.body.initializeUploadRequest.uploadThumbnail), [true, false]);
    assert.equal(out.entry.status, "published");
    assert.match(out.entry.cover?.error ?? "", /PUT da miniatura/);
  });

  it("#11702: capa ACEITA + nunca AVAILABLE segue sem repetir (decisão da #11660)", async () => {
    const li = fakeLinkedIn({ statusWithThumb: "PROCESSING" });
    await publishLinkedInProfileVideo(li.deps, CREDS, "202608", Buffer.alloc(10), "Texto", "Título", JPEG).catch(() => null);
    assert.equal(li.calls.filter((c) => c.url === LINKEDIN_VIDEOS_INIT_URL).length, 1, "uma tentativa só");
    assert.equal(li.calls.filter((c) => c.url === LINKEDIN_POSTS_URL).length, 0);
  });

  it("sem capa: uploadThumbnail:false e sem campo cover (comportamento anterior)", async () => {
    const li = fakeLinkedIn();
    const out = await publishLinkedInProfileVideo(li.deps, CREDS, "202608", Buffer.alloc(10), "Texto", "Título");
    assert.equal(li.calls[0].body.initializeUploadRequest.uploadThumbnail, false);
    assert.equal(out.entry.cover, undefined);
  });
});

describe("#11547 YouTube Shorts: thumbnails.set com o Still", () => {
  const ENV = { GOOGLE_CLIENT_ID: "id", GOOGLE_CLIENT_SECRET: "s", YOUTUBE_REFRESH_TOKEN: "r", YOUTUBE_CHANNEL_ID: "UC1" };
  const SLOT = "2026-10-29T15:00:00.000Z";
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  function ytDeps(thumbStatus: number) {
    const calls: string[] = [];
    const d: YouTubeUploadDeps = {
      now: () => new Date("2026-10-29T10:00:00Z"),
      fetch: async (url) => {
        calls.push(url);
        if (url === "https://oauth2.googleapis.com/token") return json(200, { access_token: "tok" });
        if (url.includes("/youtube/v3/channels")) return json(200, { items: [{ id: "UC1" }] });
        if (url.includes("uploadType=resumable")) return new Response(null, { status: 200, headers: { Location: "https://up/sess" } });
        if (url === "https://up/sess") return json(200, { id: "s1", status: { uploadStatus: "uploaded", privacyStatus: "private", publishAt: SLOT } });
        if (url.includes("thumbnails/set")) return json(thumbStatus, thumbStatus === 200 ? { items: [] } : { error: { message: "quota" } });
        if (url.includes("/youtube/v3/videos?part=status")) return json(200, { items: [{ id: "s1", status: { uploadStatus: "uploaded", privacyStatus: "private", publishAt: SLOT } }] });
        throw new Error(`rota não mockada: ${url}`);
      },
    };
    return { d, calls };
  }
  const run = (d: YouTubeUploadDeps) =>
    publishYouTubeShort({ deps: d, env: ENV, aammdd: "261029", title: "T #Shorts", description: "d", scheduledAt: SLOT, file: Buffer.from("mp4"), force: true, cover: JPEG });

  it("ok → registro thumbnails_set ok", async () => {
    const { d, calls } = ytDeps(200);
    const out = await run(d);
    assert.ok(calls.some((u) => u.includes("thumbnails/set?videoId=s1")));
    assert.deepEqual(out.entry.cover, { method: "thumbnails_set", ok: true, vertical_feed: "manual" }); // #12100
    assert.equal(out.entry.status, "scheduled");
  });

  it("falha do thumbnails.set não desfaz o Short", async () => {
    const { d } = ytDeps(403);
    const out = await run(d);
    assert.equal(out.entry.status, "scheduled");
    assert.equal(out.entry.cover?.ok, false);
    assert.match((out.warnings ?? []).join("\n"), /capa não aplicada/);
  });
});

describe("#11547 TikTok/Buffer: thumbnailOffset em results[].buffer e no registro", () => {
  const item = { destination: "tiktok", mode: "guided" as const, action: "buffer" as const, caption: "texto", scheduledAt: "2026-10-29T15:00:00.000Z", detail: "" };
  it("offset conhecido vai no buffer; null não aparece", async () => {
    const withOffset = await prepareBufferItem(item, async () => "https://media/v.mp4", 0);
    assert.ok(withOffset.status === "handoff");
    assert.equal(withOffset.buffer.thumbnailOffset, 0);
    const without = await prepareBufferItem(item, async () => "https://media/v.mp4");
    assert.ok(without.status === "handoff");
    assert.equal("thumbnailOffset" in without.buffer, false);
  });

  it("--mark tiktok=buffer grava a capa; a confirmação tiktok=URL mantém o registro", () => {
    const built = buildMarkEntry({ destination: "tiktok", url: null, bufferId: "abc" }, "2026-10-29T15:00:00Z", "2026-10-29T10:00:00Z", 0);
    assert.ok(built.ok);
    if (!built.ok) return;
    assert.deepEqual(built.entry.cover, { method: "thumbnail_offset", ok: true, offset_ms: 0 });
    const confirmed = buildMarkEntry({ destination: "tiktok", url: "https://tiktok.com/@diar.ia.br/video/1" }, undefined, "2026-10-29T16:00:00Z");
    assert.ok(confirmed.ok);
    if (!confirmed.ok) return;
    assert.deepEqual(carryOverCover(confirmed.entry, built.entry).cover, built.entry.cover);
    assert.equal(carryOverCover(confirmed.entry, { ...built.entry, destination: "instagram" }).cover, undefined);
  });

  it("#18110: a capa antiga do X e do X pessoal não é herdada ao remarcar", () => {
    for (const destination of ["x", "x_profile"] as const) {
      const confirmed = buildMarkEntry({ destination, url: "https://x.com/diaria/status/1" }, undefined, "2026-12-31T16:00:00Z");
      assert.ok(confirmed.ok);
      if (!confirmed.ok) return;
      const legacy = { ...confirmed.entry, cover: { method: "thumbnail_offset" as const, ok: true, offset_ms: 2500 } };
      assert.equal(carryOverCover(confirmed.entry, legacy).cover, undefined, destination);
    }
  });

  it("--thumbnail-offset: só com x=buffer, inteiro ≥ 0; ausente = sem registro de capa", () => {
    assert.deepEqual(parseThumbnailOffsetArg(undefined, true), { ok: true, value: null });
    assert.deepEqual(parseThumbnailOffsetArg("0", true), { ok: true, value: 0 });
    assert.deepEqual(parseThumbnailOffsetArg("3267", true), { ok: true, value: 3267 });
    assert.equal(parseThumbnailOffsetArg("-1", true).ok, false);
    assert.equal(parseThumbnailOffsetArg("1.5", true).ok, false);
    assert.equal(parseThumbnailOffsetArg("0", false).ok, false);
    const noOffset = buildMarkEntry({ destination: "x", url: null, bufferId: "abc" }, undefined, "t");
    assert.ok(noOffset.ok && noOffset.entry.cover === undefined, "sem o offset informado, o registro não afirma capa");
  });

  it("registro com cover continua legível pelo parser estrito", () => {
    const raw = JSON.stringify({ aammdd: "261029", entries: [{ destination: "x", status: "scheduled", id: "buffer:abc", at: "t", cover: { method: "thumbnail_offset", ok: true, offset_ms: 0 } }] });
    assert.equal(parseShortsPublishedFile(raw, "261029").entries[0].cover?.offset_ms, 0);
  });
});

describe("#11547 leitura da capa + sidecar do fetch do Drive", () => {
  it("sidecar escrito pelo fetch vira o offset; capa trocada depois invalida", () => {
    const dir = mkdtempSync(join(tmpdir(), "cover-11547-"));
    try {
      assert.deepEqual(readShortCover(dir), { path: null, bytes: null, bufferOffsetMs: null });
      writeFileSync(join(dir, SHORT_COVER_FILE), JPEG);
      writeShortCoverSourceSidecar(dir, "Diaria comentada_Instagram_V1.00_00_00_00.Still001.jpg", JPEG.length, () => {});
      const r = readShortCover(dir);
      assert.equal(r.path, join(dir, SHORT_COVER_FILE));
      assert.equal(r.bytes?.length, JPEG.length);
      assert.equal(r.bufferOffsetMs, 0);
      writeFileSync(join(dir, SHORT_COVER_FILE), Buffer.concat([JPEG, JPEG]));
      assert.equal(readShortCover(dir).bufferOffsetMs, null);
      writeFileSync(join(dir, SHORT_COVER_FILE), "");
      assert.equal(readShortCover(dir).path, null, "capa vazia = sem capa");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falha ao gravar o sidecar só avisa", () => {
    const dir = mkdtempSync(join(tmpdir(), "cover-11547-"));
    try {
      // `_internal` como ARQUIVO: o mkdir do sidecar falha.
      writeFileSync(join(dir, "_internal"), "x");
      const lines: string[] = [];
      writeShortCoverSourceSidecar(dir, "a.00_00_00_00.Still001.jpg", 1, (l) => lines.push(l));
      assert.match(lines.join("\n"), /origem da capa não registrada/);
      assert.ok(SHORT_COVER_SOURCE_FILE.startsWith("_internal/"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("#11660 capa ausente na pasta da edição vira registro explícito", () => {
  const base = { status: "published", id: "x1", scheduled_at: null, at: "t" } as const;
  it("destinos que aceitam capa por arquivo ganham cover missing_local ok=false", () => {
    for (const destination of ["facebook:diaria", "instagram", "linkedin_profile", "youtube_shorts"]) {
      const e = withMissingCoverRecord({ ...base, destination } as any, false);
      assert.equal(e.cover?.method, "missing_local", destination);
      assert.equal(e.cover?.ok, false);
      assert.match(e.cover?.error ?? "", /04-youtube-short-capa\.jpg ausente/);
    }
  });
  it("capa presente, X/Threads ou registro de capa já existente → intocado", () => {
    assert.equal(withMissingCoverRecord({ ...base, destination: "linkedin_profile" } as any, true).cover, undefined);
    assert.equal(withMissingCoverRecord({ ...base, destination: "x" } as any, false).cover, undefined);
    assert.equal(withMissingCoverRecord({ ...base, destination: "threads_profile" } as any, false).cover, undefined);
    const prior = { method: "thumbnail_upload", ok: true } as const;
    assert.deepEqual(withMissingCoverRecord({ ...base, destination: "instagram", cover: prior } as any, false).cover, prior);
  });
});


describe("#15877 observações persistidas da capa Facebook", () => {
  it("registra sequência, horários e IDs no registro que sobrevive ao JSON, sem token", async () => {
    const { deps, calls } = fakeGraph([
      { data: [AUTO] }, { success: true }, { data: [AUTO] },
      { data: [{ id: "cover", is_preferred: true }] },
    ]);
    let tick = 0;
    deps.now = () => new Date(Date.UTC(2026, 11, 17, 18, 0, tick++));
    const record = await setFacebookVideoThumbnail(deps, "video", "secret-token", "v25.0", JPEG);
    assert.equal(record.ok, true);
    const observations = JSON.parse(JSON.stringify(record)).facebook_thumbnail_observations;
    assert.deepEqual(observations.map((o: any) => [o.phase, o.attempt, o.read]), [
      ["before", 1, undefined], ["post", 1, undefined], ["after", 1, 1], ["after", 1, 2],
    ]);
    assert.deepEqual(observations[0].thumbnails, [AUTO]);
    assert.deepEqual(observations[3].thumbnails, [{ id: "cover", is_preferred: true }]);
    assert.equal(observations[1].success, true);
    assert.equal(observations[1].status, 200);
    for (const o of observations) {
      assert.equal(o.video_id, "video");
      assert.equal(o.outcome, "response");
      assert.ok(Date.parse(o.completed_at) > Date.parse(o.started_at));
    }
    assert.equal(calls.length, 4);
    assert.ok(!JSON.stringify(record).includes("secret-token"));
  });
  it("baseline vazia permanece não confirmada e registra que não houve releitura", async () => {
    const { deps, calls } = fakeGraph([{ data: [] }, { success: true }]);
    const record = await setFacebookVideoThumbnail(deps, "video", "tok", "v25.0", JPEG);
    assert.equal(record.ok, false);
    assert.deepEqual(record.facebook_thumbnail_observations?.map(o => o.phase), ["before", "post"]);
    assert.deepEqual(record.facebook_thumbnail_observations?.[0].thumbnails, []);
    assert.equal(calls.length, 2);
  });
  it("falhas de leitura ficam distintas de lista vazia, sem persistir mensagem bruta", async () => {
    const { deps } = fakeGraph([{ data: [AUTO] }, { success: true },
      new Error("transport"), new Error("transport"), new Error("transport")]);
    const record = await setFacebookVideoThumbnail(deps, "video", "tok", "v25.0", JPEG);
    assert.equal(record.ok, false);
    const reads = record.facebook_thumbnail_observations!.filter(o => o.phase === "after");
    assert.equal(reads.length, 3);
    assert.ok(reads.every(o => o.outcome === "error" && o.thumbnails === undefined && o.completed_at));
  });
});

describe("#15734 o X ignora thumbnailOffset: fora do payload, do plano e do registro", () => {
  for (const destination of ["x", "x_profile"] as const) {
    it(`${destination}: offset não-zero não vai à Buffer nem vira capa registrada`, async () => {
      const item = { destination, mode: "guided" as const, action: "buffer" as const, caption: "texto", scheduledAt: null, detail: "" };
      const prep = await prepareBufferItem(item, async () => "https://media/v.mp4", 2500);
      assert.ok(prep.status === "handoff");
      assert.equal("thumbnailOffset" in prep.buffer, false);
      const built = buildMarkEntry({ destination, url: null, bufferId: "abc" }, undefined, "t", 2500);
      assert.ok(built.ok && built.entry.cover === undefined);
      const plan = planCoverDestination({ destination }, { coverPath: "/c.jpg", coverUploadReady: true, bufferOffsetMs: 2500 });
      assert.match(plan, /^unsupported .*#15734/);
    });
  }
});
