/**
 * #15442: capa do corte (série vertical) tirada do 1º frame de cada versão do
 * vídeo quando a rodada não traz `--cover`.
 *
 * Cobre: precedência do `--cover`; 1º frame por versão de rede (nunca o de
 * outra); capa de vídeo que mudou não é usada; `thumbnailOffset: 0` na Buffer;
 * falha do ffmpeg vira aviso sem derrubar; registro com `origin: "first_frame"`
 * e, desde o #15647, com o passo B3a no YouTube (o `vertical_feed` e o aviso
 * do Studio web ficam); a capa não muda por baixo de um corte já autorizado.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CORTE_FIRST_FRAME_SIDECAR,
  corteCoverOrigin,
  corteDestinationCoverFile,
  defaultCorteFirstFrameIo,
  firstFrameCoverForDestination,
  firstFrameCoverR2Key,
  firstFrameStillFfmpegArgs,
  parseFirstFrameSidecar,
  planFirstFrameRefresh,
  readCorteFirstFrameCovers,
  refreshCorteFirstFrameCovers,
  type CorteFirstFrameIo,
} from "../scripts/lib/diaria/corte-first-frame-cover.ts";
import { SHORT_COVER_FILE, withCoverOriginEntry, withFirstFrameCoverOrigin, youtubeShortsCoverRecord, youtubeShortsVerticalCoverWarning } from "../scripts/lib/diaria/short-cover.ts";
import { CORTE_SPEC_FILE, type CorteSpec } from "../scripts/lib/diaria/short-corte.ts";
import { firstFrameCoverSkipReason, prepareCorteRun } from "../scripts/publish-shorts/corte.ts";
import { shortsSendContextWithFirstFrameCover } from "../scripts/publish-shorts/run.ts";
import type { ShortsSendContext } from "../scripts/publish-shorts/send-context.ts";

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const JPEG_HEAD = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);

/** ffmpeg falso: grava um "JPEG" cujo corpo é o conteúdo do vídeo (o 1º frame de cada versão é distinto). */
function fakeIo(calls: string[][] = [], fail: (video: string) => string | null = () => null): CorteFirstFrameIo {
  return {
    runFfmpeg: (args) => {
      calls.push(args);
      const video = args[args.indexOf("-i") + 1]!;
      const err = fail(video);
      if (err) return { ok: false, error: err };
      writeFileSync(args.at(-1)!, Buffer.concat([JPEG_HEAD, readFileSync(video)]));
      return { ok: true };
    },
  };
}

const SLUG = "ia-em-1-minuto-3";
const SPEC: CorteSpec = {
  slug: SLUG,
  date: "261213",
  hhmm: "12:00",
  title: "O que é um prompt? IA em 1 minuto #3",
  hook: "Gancho.",
  video: `${SLUG}--tiktok.mp4`,
  videos: { instagram: `${SLUG}--instagram.mp4`, youtube_shorts: `${SLUG}--youtube.mp4` },
};

function corteDir(spec: CorteSpec = SPEC): string {
  const dir = join(mkdtempSync(join(tmpdir(), "corte-15442-")), spec.slug);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, CORTE_SPEC_FILE), JSON.stringify(spec, null, 2));
  writeFileSync(join(dir, `${SLUG}--tiktok.mp4`), "video-tiktok");
  writeFileSync(join(dir, `${SLUG}--instagram.mp4`), "video-instagram");
  writeFileSync(join(dir, `${SLUG}--youtube.mp4`), "video-youtube");
  return dir;
}

describe("#15442 capa do 1º frame: miolo puro", () => {
  it("origem: sem capa = none; capa do sidecar = first_frame; qualquer outra = manual (--cover)", () => {
    const sc = parseFirstFrameSidecar(JSON.stringify({ origin: "first_frame", covers: { default: { file: SHORT_COVER_FILE, video_sha256: sha("v"), cover_sha256: sha("c") } } }));
    assert.ok(sc);
    assert.equal(corteCoverOrigin(null, sc), "none");
    assert.equal(corteCoverOrigin(sha("c"), sc), "first_frame");
    assert.equal(corteCoverOrigin(sha("outra"), sc), "manual");
    assert.equal(corteCoverOrigin(sha("c"), null), "manual", "capa sem sidecar é manual");
  });

  it("sidecar malformado (arquivo que não casa com a chave, sha inválido) não vale", () => {
    assert.equal(parseFirstFrameSidecar("{"), null);
    assert.equal(parseFirstFrameSidecar(JSON.stringify({ origin: "first_frame", covers: { instagram: { file: SHORT_COVER_FILE, video_sha256: sha("v"), cover_sha256: sha("c") } } })), null);
    assert.equal(parseFirstFrameSidecar(JSON.stringify({ origin: "first_frame", covers: { default: { file: SHORT_COVER_FILE, video_sha256: "x", cover_sha256: sha("c") } } })), null);
  });

  it("arquivos e chaves por destino; ffmpeg grava só o 1º frame em JPEG", () => {
    assert.equal(corteDestinationCoverFile("facebook:diaria"), "04-youtube-short-capa--facebook-diaria.jpg");
    assert.equal(firstFrameCoverR2Key("s", "default"), "shorts/cortes/s-cover.jpg");
    assert.equal(firstFrameCoverR2Key("s", "youtube_shorts"), "shorts/cortes/s--youtube_shorts-cover.jpg");
    const args = firstFrameStillFfmpegArgs("/v.mp4", "/c.jpg");
    assert.deepEqual(args.slice(args.indexOf("-frames:v"), args.indexOf("-frames:v") + 2), ["-frames:v", "1"]);
    assert.equal(args[args.indexOf("-i") + 1], "/v.mp4");
    assert.equal(args.at(-1), "/c.jpg");
  });

  it("plano: capa manual não gera nada; vídeo igual e JPEG intacto mantém; vídeo novo regera; vídeo ausente sai", () => {
    const entry = { file: SHORT_COVER_FILE, video_sha256: sha("v1"), cover_sha256: sha("c1") };
    const sidecar = { origin: "first_frame" as const, covers: { default: entry } };
    const videos = [{ key: "default", path: "/d.mp4", sha256: sha("v1") }, { key: "instagram", path: "/i.mp4", sha256: null }];
    assert.deepEqual(planFirstFrameRefresh({ origin: "manual", sidecar, videos, coverShaOf: () => sha("c1") }).jobs, []);
    const kept = planFirstFrameRefresh({ origin: "first_frame", sidecar, videos, coverShaOf: () => sha("c1") });
    assert.deepEqual(Object.keys(kept.keep), ["default"]);
    assert.deepEqual(kept.jobs, []);
    assert.deepEqual(kept.missingVideo, ["instagram"]);
    const changed = planFirstFrameRefresh({ origin: "first_frame", sidecar, videos: [{ key: "default", path: "/d.mp4", sha256: sha("v2") }], coverShaOf: () => sha("c1") });
    assert.equal(changed.jobs.length, 1, "vídeo trocado regera a capa");
  });

  it("capa por destino: a da própria versão; de outro vídeo ou ausente = nenhuma (nunca a de outra rede); manual = undefined", () => {
    const covers = {
      origin: "first_frame" as const,
      covers: {
        default: { path: "/d.jpg", bytes: Buffer.from("d"), video_sha256: sha("tiktok") },
        instagram: { path: "/i.jpg", bytes: Buffer.from("i"), video_sha256: sha("instagram") },
      },
    };
    assert.equal(firstFrameCoverForDestination(covers, { destination: "instagram", ownVideo: true, videoSha256: sha("instagram") })!.cover!.path, "/i.jpg");
    assert.equal(firstFrameCoverForDestination(covers, { destination: "facebook:diaria", ownVideo: false, videoSha256: sha("tiktok") })!.cover!.path, "/d.jpg");
    assert.equal(firstFrameCoverForDestination(covers, { destination: "youtube_shorts", ownVideo: true, videoSha256: sha("youtube") })!.cover, null, "sem capa da versão YouTube, nunca a do vídeo padrão");
    assert.equal(firstFrameCoverForDestination(covers, { destination: "instagram", ownVideo: true, videoSha256: sha("instagram-v2") })!.cover, null, "capa de um vídeo que mudou não vale");
    assert.equal(firstFrameCoverForDestination({ origin: "manual", covers: {} }, { destination: "instagram", ownVideo: true, videoSha256: sha("x") }), undefined);
  });
});

describe("#15442 geração das capas na pasta do corte", () => {
  it("uma capa por versão de rede, com o sidecar; re-execução sem mudança não chama o ffmpeg", () => {
    const dir = corteDir();
    const calls: string[][] = [];
    const r = refreshCorteFirstFrameCovers(fakeIo(calls), { dir, spec: SPEC, log: () => {} });
    assert.equal(r.origin, "none");
    assert.deepEqual(r.generated.sort(), ["default", "instagram", "youtube_shorts"]);
    assert.equal(calls.length, 3);
    assert.deepEqual(readFileSync(join(dir, SHORT_COVER_FILE)).subarray(4).toString(), "video-tiktok");
    assert.equal(readFileSync(join(dir, corteDestinationCoverFile("instagram"))).subarray(4).toString(), "video-instagram");
    assert.equal(readFileSync(join(dir, corteDestinationCoverFile("youtube_shorts"))).subarray(4).toString(), "video-youtube");
    const sc = parseFirstFrameSidecar(readFileSync(join(dir, CORTE_FIRST_FRAME_SIDECAR), "utf8"))!;
    assert.equal(sc.covers.instagram!.video_sha256, sha("video-instagram"));

    const again = refreshCorteFirstFrameCovers(fakeIo(calls), { dir, spec: SPEC, log: () => {} });
    assert.equal(again.origin, "first_frame");
    assert.equal(calls.length, 3, "nada mudou: o ffmpeg não roda de novo");

    // Versão Instagram re-exportada: só ela regera.
    writeFileSync(join(dir, `${SLUG}--instagram.mp4`), "video-instagram-v2");
    refreshCorteFirstFrameCovers(fakeIo(calls), { dir, spec: SPEC, log: () => {} });
    assert.equal(calls.length, 4);
    assert.equal(readFileSync(join(dir, corteDestinationCoverFile("instagram"))).subarray(4).toString(), "video-instagram-v2");
  });

  it("falha do ffmpeg vira aviso, apaga a capa antiga daquela versão e não lança", () => {
    const dir = corteDir();
    refreshCorteFirstFrameCovers(fakeIo(), { dir, spec: SPEC, log: () => {} });
    writeFileSync(join(dir, `${SLUG}--youtube.mp4`), "video-youtube-v2");
    const log: string[] = [];
    const r = refreshCorteFirstFrameCovers(fakeIo([], (v) => (v.includes("youtube") ? "ffmpeg ausente" : null)), { dir, spec: SPEC, log: (l) => log.push(l) });
    assert.deepEqual(r.failed.map((f) => f.key), ["youtube_shorts"]);
    assert.ok(log.some((l) => /\[aviso\].*youtube_shorts.*frame automático/.test(l)));
    assert.equal(existsSync(join(dir, corteDestinationCoverFile("youtube_shorts"))), false, "a capa do vídeo antigo sai");
    const covers = readCorteFirstFrameCovers(dir, readFileSync(join(dir, SHORT_COVER_FILE)));
    assert.equal(covers.origin, "first_frame");
    assert.deepEqual(Object.keys(covers.covers).sort(), ["default", "instagram"]);
  });

  it("I/O que lança (ffmpeg quebrado) também não derruba a rodada", () => {
    const dir = corteDir();
    const r = refreshCorteFirstFrameCovers({ runFfmpeg: () => { throw new Error("spawn EACCES"); } }, { dir, spec: SPEC, log: () => {} });
    assert.equal(r.failed.length, 3);
    assert.equal(existsSync(join(dir, SHORT_COVER_FILE)), false);
  });

  it("prepareCorteRun: sem --cover gera; --cover depois tem precedência (sidecar sai e o 1º frame não volta)", () => {
    const dir = corteDir();
    const calls: string[][] = [];
    prepareCorteRun({ slug: SLUG, dir, values: {}, positionalDate: "", log: () => {}, firstFrameCover: fakeIo(calls) });
    assert.equal(calls.length, 3);
    assert.equal(readCorteFirstFrameCovers(dir, readFileSync(join(dir, SHORT_COVER_FILE))).origin, "first_frame");

    const manual = join(dir, "..", "capa-manual-15442.jpg");
    writeFileSync(manual, Buffer.concat([JPEG_HEAD, Buffer.from("manual")]));
    const log: string[] = [];
    prepareCorteRun({ slug: SLUG, dir, values: { cover: manual }, positionalDate: "", log: (l) => log.push(l), firstFrameCover: fakeIo(calls) });
    assert.equal(existsSync(join(dir, CORTE_FIRST_FRAME_SIDECAR)), false);
    const covers = readCorteFirstFrameCovers(dir, readFileSync(join(dir, SHORT_COVER_FILE)));
    assert.equal(covers.origin, "manual");
    // Rodada seguinte sem --cover: a capa manual fica, nada é gerado.
    prepareCorteRun({ slug: SLUG, dir, values: {}, positionalDate: "", log: (l) => log.push(l), firstFrameCover: fakeIo(calls) });
    assert.equal(calls.length, 3);
    assert.equal(readFileSync(join(dir, SHORT_COVER_FILE)).subarray(4).toString(), "manual");
    assert.ok(log.some((l) => /capa manual/.test(l)));
  });

  it("corte já autorizado não ganha capa nova sem vídeo novo; --from-drive adia", () => {
    assert.match(firstFrameCoverSkipReason({ publish_confirmed_at: "2026-12-12T10:00:00.000Z" }, {})!, /pode publicar/);
    assert.match(firstFrameCoverSkipReason({ publish_revoked_reason_kind: "plan" }, {})!, /plano/);
    assert.equal(firstFrameCoverSkipReason({ publish_confirmed_at: "2026-12-12T10:00:00.000Z" }, { video: "x.mp4" }), null);
    assert.equal(firstFrameCoverSkipReason({}, {}), null);
    assert.match(firstFrameCoverSkipReason({}, { "from-drive": "id" })!, /from-drive/);
  });
});

describe("#15442 envio: capa por destino, offset 0 na Buffer, registro", () => {
  const base = (over: Partial<ShortsSendContext> = {}) =>
    ({
      corte: SPEC,
      videoHash: sha("video-tiktok"),
      shortCover: { path: "/manual.jpg", bytes: Buffer.from("m"), bufferOffsetMs: 3000 },
      bufferOffsetMs: 3000,
      uploadCover: async () => "https://r2/manual.jpg",
      ...over,
    }) as unknown as ShortsSendContext;
  const covers = {
    origin: "first_frame" as const,
    covers: {
      default: { path: "/d.jpg", bytes: Buffer.from("d"), video_sha256: sha("video-tiktok") },
      instagram: { path: "/i.jpg", bytes: Buffer.from("i"), video_sha256: sha("video-instagram") },
    },
  };

  it("destino com vídeo próprio sobe a capa da versão dele, na chave própria do R2, com offset 0", async () => {
    const ups: Array<[string, string]> = [];
    const ctx = shortsSendContextWithFirstFrameCover(base({ videoHash: sha("video-instagram") }), "instagram", covers, true, async (k, b) => {
      ups.push([k, b.toString()]);
      return `https://r2/${k}`;
    });
    assert.equal(ctx.shortCover.path, "/i.jpg");
    assert.equal(ctx.coverOrigin, "first_frame");
    assert.equal(ctx.bufferOffsetMs, 0);
    assert.equal(await ctx.uploadCover(), `https://r2/shorts/cortes/${SLUG}--instagram-cover.jpg`);
    assert.deepEqual(ups, [[`shorts/cortes/${SLUG}--instagram-cover.jpg`, "i"]]);
  });

  it("X/TikTok (vídeo padrão) recebem o contexto com offset 0 (o X descarta, #15734), mesmo sem JPEG; versão sem capa válida não herda a de outra", async () => {
    const x = shortsSendContextWithFirstFrameCover(base(), "x", { origin: "none", covers: {} }, false, async () => "u");
    assert.equal(x.bufferOffsetMs, 0);
    assert.equal(x.shortCover.bytes, null);
    const yt = shortsSendContextWithFirstFrameCover(base({ videoHash: sha("video-youtube") }), "youtube_shorts", covers, true, async () => "u");
    assert.equal(yt.shortCover.bytes, null, "sem a capa da versão YouTube: frame automático, nunca a do TikTok");
    assert.equal(yt.coverOrigin, undefined);
    assert.equal(await yt.uploadCover(), undefined);
  });

  it("capa manual (--cover) ou rodada fora do corte: o contexto passa igual", () => {
    const b = base();
    assert.equal(shortsSendContextWithFirstFrameCover(b, "instagram", { origin: "manual", covers: {} }, true, async () => "u"), b);
    const edition = base({ corte: null });
    assert.equal(shortsSendContextWithFirstFrameCover(edition, "instagram", covers, true, async () => "u"), edition);
  });

  it("registro: origin first_frame; no Short o vertical_feed e o aviso do B3a ficam (#15647)", () => {
    const thumb = youtubeShortsCoverRecord({ attempted: true, ok: true });
    assert.ok(youtubeShortsVerticalCoverWarning("abc", thumb), "sem a origem, o aviso do Studio web acende");
    const ff = withFirstFrameCoverOrigin(thumb)!;
    assert.deepEqual(ff, { method: "thumbnails_set", ok: true, vertical_feed: "manual", origin: "first_frame" });
    assert.ok(youtubeShortsVerticalCoverWarning("abc", ff), "com a origem 1º frame, o aviso do Studio web segue aceso");
    const fb = withCoverOriginEntry({ destination: "facebook:diaria", status: "scheduled", id: "1", scheduled_at: null, at: "t", cover: { method: "thumbnail_upload", ok: true } }, "first_frame");
    assert.equal(fb.cover?.origin, "first_frame");
    const missing = withCoverOriginEntry({ destination: "instagram", status: "scheduled", id: "1", scheduled_at: null, at: "t", cover: { method: "missing_local", ok: false } }, "first_frame");
    assert.equal(missing.cover?.origin, undefined, "missing_local não ganha origem");
  });
});

// Fixture real: um MP4 de 2 frames (vermelho, depois azul) gerado pelo ffmpeg; o JPEG tem que ser o vermelho.
const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
describe("#15442 ffmpeg real (fixture)", { skip: hasFfmpeg ? false : "ffmpeg ausente nesta máquina" }, () => {
  it("o JPEG gravado é o 1º frame do vídeo", () => {
    const dir = corteDir({ ...SPEC, videos: undefined });
    const video = join(dir, `${SLUG}--tiktok.mp4`);
    const gen = spawnSync("ffmpeg", [
      "-hide_banner", "-v", "error", "-y",
      "-f", "lavfi", "-i", "color=c=red:s=64x112:d=0.1:r=10",
      "-f", "lavfi", "-i", "color=c=blue:s=64x112:d=0.1:r=10",
      "-filter_complex", "[0:v][1:v]concat=n=2:v=1[v]", "-map", "[v]", "-pix_fmt", "yuv420p", video,
    ]);
    assert.equal(gen.status, 0, String(gen.stderr));
    const r = refreshCorteFirstFrameCovers(defaultCorteFirstFrameIo, { dir, spec: { ...SPEC, videos: undefined }, log: () => {} });
    assert.deepEqual(r.generated, ["default"]);
    const rgb = spawnSync("ffmpeg", ["-hide_banner", "-v", "error", "-i", join(dir, SHORT_COVER_FILE), "-vf", "scale=1:1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]);
    assert.equal(rgb.status, 0);
    const [red, , blue] = [...rgb.stdout];
    assert.ok(red! > 180 && blue! < 80, `1º frame vermelho esperado, veio rgb(${[...rgb.stdout].join(",")})`);
  });
});
