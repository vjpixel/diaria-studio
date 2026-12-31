/**
 * corte-first-frame-cover.ts (#15442) — capa do corte avulso (série vertical)
 * tirada do 1º frame do vídeo quando a rodada não traz `--cover`.
 *
 * Pedido do editor (12/12/2026): o episódio sem capa própria sai com o 1º frame
 * do vídeo como capa, de forma automática. Regras:
 *   - `--cover` explícito tem precedência: a capa copiada é MANUAL e nenhum
 *     1º frame é gerado nem usado (o `--cover` apaga o sidecar);
 *   - com uma versão de vídeo por destino (`corte.json` → `videos`, #15310),
 *     cada destino usa o 1º frame da PRÓPRIA versão, nunca o de outra: o do
 *     `video` vai em `SHORT_COVER_FILE` (o mesmo arquivo da impressão digital
 *     do "pode publicar", #11912) e o de cada destino com vídeo próprio em
 *     `04-youtube-short-capa--{destino}.jpg`;
 *   - o sidecar `_internal/04-youtube-short-capa.first-frame.json` diz de que
 *     vídeo (sha256) saiu cada capa. É ele que separa a capa gerada da manual:
 *     `SHORT_COVER_FILE` cujo sha256 não é o do sidecar é manual. Capa de um
 *     vídeo que mudou depois (Google Drive atrasado, `--from-drive`) não é usada;
 *   - capa é sempre opcional: falha do ffmpeg vira aviso e frame automático,
 *     nunca derruba a rodada (as funções daqui nunca lançam).
 *
 * X e TikTok (Buffer) não aceitam imagem. No TikTok o offset 0 do
 * `thumbnailOffset` já é o 1º frame por definição (`run-plan.ts`/`run.ts`); o X
 * ignora o campo (#15734).
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "../atomic-write.ts";
import { resolveCorteVideo, type CorteSpec } from "./short-corte.ts";
import { SHORT_COVER_FILE } from "./short-cover.ts";

/** Sidecar (relativo à pasta do corte) com a origem de cada capa gerada. */
export const CORTE_FIRST_FRAME_SIDECAR = "_internal/04-youtube-short-capa.first-frame.json";
/** Chave do sidecar da capa do `video` (os destinos sem vídeo próprio). */
export const FIRST_FRAME_DEFAULT_KEY = "default";
/** Teto do ffmpeg que extrai um frame (o vertical é curto; 1 frame sai em segundos). */
export const FIRST_FRAME_STILL_TIMEOUT_MS = 2 * 60_000;

export interface FirstFrameCoverEntry {
  /** Arquivo da capa, relativo à pasta do corte. */
  file: string;
  /** sha256 do vídeo de onde o frame saiu. */
  video_sha256: string;
  /** sha256 do JPEG gravado. */
  cover_sha256: string;
}

export interface FirstFrameSidecar {
  origin: "first_frame";
  /** `default` (o `video`) ou o destino com vídeo próprio → a capa dele. */
  covers: Record<string, FirstFrameCoverEntry>;
}

/** De onde vem a capa do corte: `--cover` (manual), 1º frame gerado, ou nenhuma ainda. */
export type CorteCoverOrigin = "manual" | "first_frame" | "none";

const SHA_RE = /^[0-9a-f]{64}$/;

/** Pure: arquivo da capa do 1º frame de um destino com vídeo próprio (`facebook:diaria` → `…--facebook-diaria.jpg`). */
export function corteDestinationCoverFile(destination: string): string {
  return `04-youtube-short-capa--${destination.replace(/[^a-z0-9_-]/gi, "-")}.jpg`;
}

/** Pure: arquivo da capa de uma chave do sidecar. */
export function firstFrameCoverFile(key: string): string {
  return key === FIRST_FRAME_DEFAULT_KEY ? SHORT_COVER_FILE : corteDestinationCoverFile(key);
}

/** Pure: chave do R2 da capa de uma chave do sidecar (a do `default` é a capa do corte de sempre). */
export function firstFrameCoverR2Key(slug: string, key: string): string {
  return key === FIRST_FRAME_DEFAULT_KEY ? `shorts/cortes/${slug}-cover.jpg` : `shorts/cortes/${slug}--${key.replace(/[^a-z0-9_-]/gi, "-")}-cover.jpg`;
}

/** Pure: lê o sidecar. Ausente, JSON inválido ou entrada malformada → null (nenhuma capa conta como gerada). */
export function parseFirstFrameSidecar(raw: string | null): FirstFrameSidecar | null {
  if (raw === null) return null;
  let j: unknown;
  try {
    j = JSON.parse(raw);
  } catch {
    return null;
  }
  const o = j as { origin?: unknown; covers?: unknown };
  if (!o || o.origin !== "first_frame" || !o.covers || typeof o.covers !== "object" || Array.isArray(o.covers)) return null;
  const covers: Record<string, FirstFrameCoverEntry> = {};
  for (const [k, v] of Object.entries(o.covers as Record<string, unknown>)) {
    const e = v as Partial<FirstFrameCoverEntry> | null;
    if (!e || typeof e.file !== "string" || e.file !== firstFrameCoverFile(k)) return null;
    if (typeof e.video_sha256 !== "string" || !SHA_RE.test(e.video_sha256)) return null;
    if (typeof e.cover_sha256 !== "string" || !SHA_RE.test(e.cover_sha256)) return null;
    covers[k] = { file: e.file, video_sha256: e.video_sha256, cover_sha256: e.cover_sha256 };
  }
  return { origin: "first_frame", covers };
}

/**
 * Pure: a origem da capa do corte. Sem `SHORT_COVER_FILE` → `none`; com ele e
 * o sha256 do sidecar → `first_frame`; com ele e qualquer outro sha256 (o
 * `--cover`, ou o arquivo trocado à mão) → `manual`.
 */
export function corteCoverOrigin(defaultCoverSha: string | null, sidecar: FirstFrameSidecar | null): CorteCoverOrigin {
  if (defaultCoverSha === null) return "none";
  return sidecar?.covers[FIRST_FRAME_DEFAULT_KEY]?.cover_sha256 === defaultCoverSha ? "first_frame" : "manual";
}

/** Pure: argumentos do ffmpeg que gravam o 1º frame do vídeo em JPEG. */
export function firstFrameStillFfmpegArgs(video: string, out: string): string[] {
  return ["-hide_banner", "-v", "error", "-y", "-i", video, "-frames:v", "1", "-q:v", "2", "-f", "image2", out];
}

export interface FirstFrameRefreshJob {
  key: string;
  video: string;
  video_sha256: string;
  file: string;
}

/**
 * Pure: o que gerar. Capa manual → nada. Cada vídeo com sha256 conhecido vira
 * uma capa: a do sidecar fica se o vídeo e o JPEG no disco ainda são os
 * registrados; senão entra em `jobs`. Vídeo ausente vai para `missingVideo`
 * (sem capa, e a antiga sai: seria do vídeo de antes).
 */
export function planFirstFrameRefresh(input: {
  origin: CorteCoverOrigin;
  sidecar: FirstFrameSidecar | null;
  videos: ReadonlyArray<{ key: string; path: string; sha256: string | null }>;
  coverShaOf: (file: string) => string | null;
}): { jobs: FirstFrameRefreshJob[]; keep: Record<string, FirstFrameCoverEntry>; missingVideo: string[] } {
  const jobs: FirstFrameRefreshJob[] = [];
  const keep: Record<string, FirstFrameCoverEntry> = {};
  const missingVideo: string[] = [];
  if (input.origin === "manual") return { jobs, keep, missingVideo };
  for (const v of input.videos) {
    if (v.sha256 === null) {
      missingVideo.push(v.key);
      continue;
    }
    const file = firstFrameCoverFile(v.key);
    const prev = input.sidecar?.covers[v.key];
    if (prev && prev.video_sha256 === v.sha256 && input.coverShaOf(file) === prev.cover_sha256) keep[v.key] = prev;
    else jobs.push({ key: v.key, video: v.path, video_sha256: v.sha256, file });
  }
  return { jobs, keep, missingVideo };
}

export interface CorteFirstFrameIo {
  runFfmpeg: (args: string[]) => { ok: true } | { ok: false; error: string };
}

/** I/O real: o ffmpeg do PATH (o mesmo de `short-first-frame-cover.ts`). */
export const defaultCorteFirstFrameIo: CorteFirstFrameIo = {
  runFfmpeg: (args) => {
    const r = spawnSync("ffmpeg", args, { encoding: "utf8", timeout: FIRST_FRAME_STILL_TIMEOUT_MS });
    if (r.error) return { ok: false, error: r.error.message };
    if (r.signal) return { ok: false, error: `ffmpeg encerrado por ${r.signal}` };
    if (r.status !== 0) return { ok: false, error: `ffmpeg saiu ${r.status}: ${(r.stderr ?? "").trim().split("\n").slice(-2).join(" | ") || "sem stderr"}` };
    return { ok: true };
  },
};

function sha256Hex(b: Buffer): string {
  return createHash("sha256").update(b).digest("hex");
}

function fileSha(path: string): string | null {
  try {
    return existsSync(path) && statSync(path).size > 0 ? sha256Hex(readFileSync(path)) : null;
  } catch {
    return null;
  }
}

function readSidecar(dir: string): FirstFrameSidecar | null {
  const p = join(dir, CORTE_FIRST_FRAME_SIDECAR);
  try {
    return existsSync(p) ? parseFirstFrameSidecar(readFileSync(p, "utf8")) : null;
  } catch {
    return null;
  }
}

/** Os vídeos do corte por chave do sidecar: o `video` em `default` e cada vídeo próprio de destino. */
function corteVideosByKey(dir: string, spec: Pick<CorteSpec, "video" | "videos">): Array<{ key: string; path: string }> {
  return [
    { key: FIRST_FRAME_DEFAULT_KEY, path: resolveCorteVideo(dir, spec.video) },
    ...Object.entries(spec.videos ?? {}).map(([dest, ref]) => ({ key: dest, path: resolveCorteVideo(dir, ref) })),
  ];
}

/**
 * #15668: a capa do corte (`SHORT_COVER_FILE`) está no modo 1º frame — o
 * sidecar existe e a capa no disco é a gerada dele, ou foi apagada por ele
 * (vídeo comum ausente). Nesse modo o destino com vídeo próprio usa a capa da
 * própria versão, nunca esta. Capa manual (`--cover`, ou JPEG trocado à mão)
 * vale para todos os destinos: `false`.
 */
export function corteDefaultCoverIsFirstFrame(dir: string): boolean {
  const sidecar = readSidecar(dir);
  return sidecar !== null && corteCoverOrigin(fileSha(join(dir, SHORT_COVER_FILE)), sidecar) !== "manual";
}

/** O `--cover` desta rodada torna a capa manual: o sidecar sai e nenhum 1º frame vale mais. */
export function dropFirstFrameSidecar(dir: string, log: (line: string) => void): void {
  const p = join(dir, CORTE_FIRST_FRAME_SIDECAR);
  try {
    if (existsSync(p)) {
      rmSync(p, { force: true });
      log(`[premissa] corte: --cover manual tem precedência; capas do 1º frame deixam de valer (${p} apagado, #15442)`);
    }
  } catch (e) {
    log(`[aviso] corte: ${p} não apagado (${(e as Error).message}); a capa do --cover segue manual porque o sha256 não casa (#15442)`);
  }
}

export interface FirstFrameRefreshResult {
  origin: CorteCoverOrigin;
  generated: string[];
  kept: string[];
  failed: Array<{ key: string; error: string }>;
  missingVideo: string[];
}

/**
 * Gera (ou mantém) as capas do 1º frame do corte. NUNCA lança: falha do
 * ffmpeg vira aviso e o destino sai com o frame automático. Capa manual
 * (`SHORT_COVER_FILE` fora do sidecar) → nada é tocado.
 */
export function refreshCorteFirstFrameCovers(
  io: CorteFirstFrameIo,
  input: { dir: string; spec: Pick<CorteSpec, "slug" | "video" | "videos">; log: (line: string) => void },
): FirstFrameRefreshResult {
  const { dir, spec, log } = input;
  const result: FirstFrameRefreshResult = { origin: "none", generated: [], kept: [], failed: [], missingVideo: [] };
  try {
    const sidecar = readSidecar(dir);
    result.origin = corteCoverOrigin(fileSha(join(dir, SHORT_COVER_FILE)), sidecar);
    if (result.origin === "manual") {
      log(`[premissa] corte "${spec.slug}": capa manual em ${join(dir, SHORT_COVER_FILE)} (--cover); o 1º frame não é gerado (#15442)`);
      return result;
    }
    const videos = corteVideosByKey(dir, spec).map((v) => ({ ...v, sha256: fileSha(v.path) }));
    const plan = planFirstFrameRefresh({ origin: result.origin, sidecar, videos, coverShaOf: (f) => fileSha(join(dir, f)) });
    const covers: Record<string, FirstFrameCoverEntry> = { ...plan.keep };
    result.kept = Object.keys(plan.keep);
    result.missingVideo = plan.missingVideo;
    // Capa antiga de chave sem vídeo agora, ou com job que falhar, é de outro vídeo: sai do disco.
    const removeStale = (key: string) => {
      const prev = sidecar?.covers[key];
      if (!prev) return;
      try {
        rmSync(join(dir, prev.file), { force: true });
      } catch (e) {
        log(`[aviso] corte "${spec.slug}": capa antiga ${prev.file} não apagada (${(e as Error).message}); fora do sidecar ela não é usada (#15442)`);
      }
    };
    for (const key of plan.missingVideo) {
      removeStale(key);
      log(`[aviso] corte "${spec.slug}": sem o vídeo de ${key} nesta máquina, sem capa do 1º frame para ele; sai o frame automático (#15442)`);
    }
    for (const job of plan.jobs) {
      const out = join(dir, job.file);
      const tmp = `${out}.tmp-${process.pid}.jpg`;
      let error: string | null = null;
      try {
        mkdirSync(dirname(out), { recursive: true });
        const r = io.runFfmpeg(firstFrameStillFfmpegArgs(job.video, tmp));
        if (!r.ok) error = r.error;
        else {
          const bytes = existsSync(tmp) ? readFileSync(tmp) : Buffer.alloc(0);
          if (bytes.length < 2 || bytes[0] !== 0xff || bytes[1] !== 0xd8) error = "o ffmpeg não gravou um JPEG";
          else {
            renameSync(tmp, out);
            covers[job.key] = { file: job.file, video_sha256: job.video_sha256, cover_sha256: sha256Hex(bytes) };
            result.generated.push(job.key);
          }
        }
      } catch (e) {
        error = (e as Error).message;
      } finally {
        try {
          rmSync(tmp, { force: true });
        } catch {
          // temporário já renomeado ou sem permissão: não derruba a rodada
        }
      }
      if (error !== null) {
        removeStale(job.key);
        result.failed.push({ key: job.key, error });
        log(`[aviso] corte "${spec.slug}": 1º frame de ${job.key} não extraído (${error}); ${job.key === FIRST_FRAME_DEFAULT_KEY ? "os destinos do vídeo padrão saem" : `${job.key} sai`} com o frame automático (#15442)`);
      } else {
        log(`[ok] corte "${spec.slug}": capa do 1º frame de ${job.key} em ${out} (#15442)`);
      }
    }
    // Chaves do sidecar sem vídeo neste corte (destino que perdeu o vídeo próprio): a capa sai.
    for (const key of Object.keys(sidecar?.covers ?? {})) {
      if (!videos.some((v) => v.key === key)) removeStale(key);
    }
    const sidecarPath = join(dir, CORTE_FIRST_FRAME_SIDECAR);
    if (Object.keys(covers).length) {
      mkdirSync(dirname(sidecarPath), { recursive: true });
      writeFileAtomic(sidecarPath, JSON.stringify({ origin: "first_frame", covers } satisfies FirstFrameSidecar, null, 2) + "\n");
    } else if (existsSync(sidecarPath)) rmSync(sidecarPath, { force: true });
  } catch (e) {
    log(`[aviso] corte "${spec.slug}": capa do 1º frame não preparada (${(e as Error).message}); sai o frame automático (#15442)`);
  }
  return result;
}

/** A capa de 1º frame de uma chave, lida e conferida no disco. */
export interface FirstFrameCoverRead {
  path: string;
  bytes: Buffer;
  video_sha256: string;
}

export interface CorteFirstFrameCovers {
  origin: CorteCoverOrigin;
  covers: Record<string, FirstFrameCoverRead>;
  /**
   * #15478: chave do sidecar → motivo, para a capa do 1º frame RECUSADA no envio
   * (o JPEG no disco não tem o sha256 do sidecar: trocado à mão depois da
   * geração, ou ilegível). O destino sai com o frame automático; o motivo vira
   * aviso no resultado do destino e alarme do timer do corte, nunca silêncio.
   */
  rejected?: Record<string, string>;
}

/** #15478: prefixo do aviso no resultado do destino cuja capa do 1º frame foi recusada (o timer do corte o lê). */
export const CORTE_COVER_REJECTED_WARNING = "capa do 1º frame recusada (#15478)";

/**
 * Lê as capas do 1º frame do corte para o envio. Só valem as do sidecar cujo
 * JPEG no disco tem o sha256 registrado. Nunca lança (leitura falha = sem capa).
 */
export function readCorteFirstFrameCovers(dir: string, defaultCoverBytes: Buffer | null, log: (line: string) => void = () => {}): CorteFirstFrameCovers {
  const sidecar = readSidecar(dir);
  const origin = corteCoverOrigin(defaultCoverBytes && defaultCoverBytes.length ? sha256Hex(defaultCoverBytes) : null, sidecar);
  const covers: Record<string, FirstFrameCoverRead> = {};
  const rejected: Record<string, string> = {};
  if (origin === "manual" || !sidecar) return { origin, covers };
  for (const [key, e] of Object.entries(sidecar.covers)) {
    const path = join(dir, e.file);
    try {
      if (!existsSync(path)) continue;
      const bytes = readFileSync(path);
      if (sha256Hex(bytes) !== e.cover_sha256) {
        // #15478: capa trocada à mão depois da geração (fora da impressão digital do "pode publicar"): recusada, com alarme.
        rejected[key] = `${path} não tem o sha256 registrado no sidecar (trocada à mão depois da geração?): sai o frame automático; para usar uma capa própria, --cover`;
        log(`[aviso] capa do 1º frame de ${key} (${path}) não é a registrada no sidecar; ${key} sai com o frame automático (#15442, #15478)`);
        continue;
      }
      covers[key] = { path, bytes, video_sha256: e.video_sha256 };
    } catch (e2) {
      rejected[key] = `${path} ilegível (${(e2 as Error).message}): sai o frame automático`;
      log(`[aviso] capa do 1º frame de ${key} ilegível (${(e2 as Error).message}); sai o frame automático (#15442, #15478)`);
    }
  }
  return Object.keys(rejected).length ? { origin, covers, rejected } : { origin, covers };
}

/**
 * Pure (#15478): o aviso do destino cuja capa do 1º frame foi recusada no
 * envio (`rejected` de `readCorteFirstFrameCovers`), ou `null`. A chave é a
 * mesma de `firstFrameCoverForDestination`: a do próprio destino com vídeo
 * próprio, senão `default`. Capa manual: nunca (o 1º frame não vale).
 */
export function corteCoverRejectedWarning(covers: CorteFirstFrameCovers | null, input: { destination: string; ownVideo: boolean }): string | null {
  if (!covers || covers.origin === "manual") return null;
  const key = input.ownVideo ? input.destination : FIRST_FRAME_DEFAULT_KEY;
  const why = covers.rejected?.[key];
  return why === undefined ? null : `${CORTE_COVER_REJECTED_WARNING}: ${why}`;
}

/**
 * Pure: a capa de 1º frame de um destino. `undefined` = a capa do corte é
 * manual (o destino segue com ela, como antes). `null` = modo 1º frame sem
 * capa válida para este destino (sem arquivo, ou de outro vídeo): frame
 * automático, nunca a capa de outra versão.
 */
export function firstFrameCoverForDestination(
  covers: CorteFirstFrameCovers,
  input: { destination: string; ownVideo: boolean; videoSha256: string | null },
): { key: string; cover: FirstFrameCoverRead | null } | undefined {
  if (covers.origin === "manual") return undefined;
  const key = input.ownVideo ? input.destination : FIRST_FRAME_DEFAULT_KEY;
  const c = covers.covers[key];
  return { key, cover: c && input.videoSha256 !== null && c.video_sha256 === input.videoSha256 ? c : null };
}

/**
 * Pure (#15476 achado 3): a capa de 1º frame a aplicar a um destino JÁ
 * AGENDADO (`--update-scheduled`), pelo sha256 do vídeo do registro. Prefere a
 * capa da chave do próprio destino, senão a `default`; só vale a de
 * `video_sha256` igual ao do registro. Registro sem sha só aceita a `default`
 * quando o corte não tem capas por destino (nunca a de outra versão).
 * `undefined` = capa manual (segue como antes); `null` = sem capa válida.
 */
export function firstFrameCoverForScheduledEntry(
  covers: CorteFirstFrameCovers,
  input: { destination: string; entryVideoSha256: string | null },
): FirstFrameCoverRead | null | undefined {
  if (covers.origin === "manual") return undefined;
  const own = covers.covers[input.destination];
  const def = covers.covers[FIRST_FRAME_DEFAULT_KEY];
  if (input.entryVideoSha256 === null) {
    const diverges = Object.keys(covers.covers).some((k) => k !== FIRST_FRAME_DEFAULT_KEY);
    return diverges ? null : def ?? null;
  }
  for (const c of [own, def]) if (c && c.video_sha256 === input.entryVideoSha256) return c;
  return null;
}
