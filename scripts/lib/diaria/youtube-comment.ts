/**
 * scripts/lib/diaria/youtube-comment.ts (#15227, item c)
 *
 * Comentário do episódio no YouTube ("link nos comentários") sem depender do
 * editor no horário: um timer único no 300 (unidades `--user` gravadas em disco,
 * para sobreviver a um reboot, #17802) roda
 * `scripts/youtube-post-comment.ts --run --job DIR` no horário de publicação, que confere o canal e o vídeo PÚBLICO, não duplica
 * comentário igual já postado pelo canal, faz `commentThreads.insert` (escopo
 * `youtube.force-ssl`) e tenta de novo a cada 5 min por 1 h.
 *
 * A API não fixa comentário. Desde a #15549 (decisão do editor, 13/12/2026,
 * opção a) o comentário postado vira um PEDIDO de fixação na fila
 * `data/youtube-pin-queue/` (`youtube-pin-comment.ts`), que a task do Neo
 * fixa pelo YouTube Studio no Chrome logado; o e-mail "fixe o comentário"
 * só sai se o pedido não puder ser gravado (com o motivo), e a falha da
 * fixação o Neo avisa. Falha ou janela esgotada da POSTAGEM = `urgente` pelo
 * `notifyEditor`, issue + e-mail (requisito 1 do comentário de 10/12 na
 * #15227: o script avulso do episódio #1 só registrava no journal). No fim, com ou sem
 * sucesso, a pasta do job é apagada (requisito 2: o avulso deixava
 * `~/yt-comment-261210/` no 300).
 *
 * Episódio #1 (`v1AC7xEk8CY`) rodou com um script avulso no scratchpad; este
 * módulo é a versão do repo, com vídeo, texto e horário como argumentos.
 *
 * Tudo que fala com rede/disco entra por `deps` (testes sem rede); as unidades
 * são montadas e armadas pelo script.
 */

import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { acquireLock, releaseLock } from "../file-lock.ts";
import { writeFileAtomic } from "../atomic-write.ts";
import {
  YOUTUBE_API_BASE,
  assertExpectedChannel,
  explainYouTubeUploadError,
  YouTubeUploadError,
  fetchVideoStatus,
  isTransientYouTubeHttpError,
  refreshYouTubeAccessToken,
  type FetchLike,
  type YouTubeCredentials,
} from "./youtube-upload.ts";
import type { YouTubePinTarget } from "./youtube-pin-comment.ts";

/** Intervalo entre tentativas (o avulso do episódio #1 usava 5 min). */
export const YT_COMMENT_RETRY_INTERVAL_MS = 5 * 60_000;
/** Janela depois do horário em que o job ainda tenta (o avulso usava 1 h). */
export const YT_COMMENT_WINDOW_MS = 60 * 60_000;
/** Teto do comentário no YouTube (`textOriginal`). */
export const YT_COMMENT_MAX_CHARS = 10_000;
/** Antecedência mínima do `--at` para armar o timer. */
export const YT_COMMENT_MIN_LEAD_MS = 60_000;
/** Teto de antecedência (um job esquecido não fica armado por meses). */
export const YT_COMMENT_MAX_LEAD_MS = 30 * 24 * 3_600_000;
/** Prefixo da pasta de cada job (a limpeza só apaga pasta com ele). */
export const YT_COMMENT_JOB_PREFIX = "yt-comment-";
export const YT_COMMENT_JOB_FILE = "job.json";
/**
 * #17832: idade a partir da qual o marcador `sent` é conferido na listagem
 * antes do `already`; abaixo dela a listagem não é consultada (#17825). O
 * atraso do `commentThreads.list` não está medido: 30 min é PREMISSA, com
 * folga. Errar para menos só gera um aviso falso (nada é reenviado); errar
 * para mais deixa um comentário apagado logo após o envio sem aviso.
 */
export const YT_COMMENT_LIST_LAG_MARGIN_MS = 30 * 60_000;

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

/** Pasta dos jobs (e das travas de publicação) do comentário. */
export const YT_COMMENT_DEFAULT_JOBS_ROOT = join(homedir(), ".local", "state", "diaria", "yt-comment-jobs");

/** Só para dono que não dá para conferir (outra máquina ou outro namespace de PID). */
const PUBLISH_LOCK_FOREIGN_STALE_MS = 10 * 60_000;

/**
 * O que já se sabe do envio deste texto (ou, sem desfecho, de qualquer texto) neste vídeo. `sending` sem desfecho =
 * pode ter saído: nunca reenviar (a listagem do YouTube demora a mostrar).
 */
export type SentCommentMarker =
  | { state: "sending" }
  /** `at` (ISO) = quando o envio foi confirmado; na leitura, marcador sem ele usa o mtime do arquivo. */
  | { state: "sent"; commentId: string; at?: string };

/** A trava de um vídeo e o marcador de envio, que só se lê e grava com ela. */
export interface YouTubePublishGuard {
  read: (text: string) => SentCommentMarker | null;
  write: (text: string, marker: SentCommentMarker) => void;
  /** Só quando a API recusou o insert (nada saiu). */
  clear: (text: string) => void;
  release: () => void;
}

/**
 * #17825: trava por vídeo que o timer, o `--run-now` e o timer do corte
 * disputam antes de listar+publicar. Lança se outra execução a segura; dono
 * vivo nesta máquina nunca é roubado. O marcador (`.sent-*`) fica na pasta.
 */
export function youtubeCommentPublishLock(dir: string = YT_COMMENT_DEFAULT_JOBS_ROOT, timeoutMs = 1_000): (videoId: string) => YouTubePublishGuard {
  return (videoId) => {
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `.publish-${videoId}.lock`);
    acquireLock(path, timeoutMs, { foreignHostStaleMs: PUBLISH_LOCK_FOREIGN_STALE_MS });
    const markerPath = (text: string) => join(dir, `.sent-${videoId}-${createHash("sha256").update(text.replace(/\r\n/g, "\n").trim()).digest("hex").slice(0, 16)}.json`);
    const readMarker = (file: string): SentCommentMarker | null => {
      let raw: string;
      try {
        raw = readFileSync(file, "utf8");
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw e;
      }
      try {
        const m = JSON.parse(raw) as { state?: unknown; commentId?: unknown; at?: unknown };
        if (m.state === "sent" && typeof m.commentId === "string") {
          const at = typeof m.at === "string" && !Number.isNaN(Date.parse(m.at)) ? m.at : statSync(file).mtime.toISOString();
          return { state: "sent", commentId: m.commentId, at };
        }
      } catch {
        // ilegível conta como `sending`: pode ter saído
      }
      return { state: "sending" };
    };
    return {
      // Sem marcador deste texto, um envio sem desfecho de OUTRO texto no vídeo também trava o insert.
      read: (text) =>
        readMarker(markerPath(text)) ??
        (readdirSync(dir)
          .filter((n) => n.startsWith(`.sent-${videoId}-`) && n.endsWith(".json"))
          .some((n) => readMarker(join(dir, n))?.state === "sending")
          ? { state: "sending" }
          : null),
      write: (text, marker) => writeFileAtomic(markerPath(text), JSON.stringify(marker) + "\n"),
      clear: (text) => rmSync(markerPath(text), { force: true }),
      release: () => releaseLock(path),
    };
  };
}

/** O que o timer roda, gravado em `{job_dir}/job.json`. */
export interface YouTubeCommentJob {
  version: 1;
  video_id: string;
  text: string;
  /** Horário de publicação do vídeo (ISO UTC): o timer dispara nele. */
  at: string;
  /** Até quando tentar (ISO UTC): `at` + `YT_COMMENT_WINDOW_MS`. */
  deadline: string;
  created_at: string;
}

/** Pure: valida vídeo, texto e horário. `null` = ok. */
export function youtubeCommentInputError(input: { videoId: string; text: string; at: string; now: Date }): string | null {
  if (!VIDEO_ID_RE.test(input.videoId)) return `--video espera o id de 11 caracteres do vídeo do YouTube, recebeu ${JSON.stringify(input.videoId)}`;
  if (!input.text.trim()) return "texto do comentário vazio";
  const n = Array.from(input.text).length;
  if (n > YT_COMMENT_MAX_CHARS) return `texto do comentário passou de ${YT_COMMENT_MAX_CHARS} caracteres (${n})`;
  return scheduledAtError(input.at, input.now, "rode com --run-now para comentar agora");
}

/** Pure: valida o `--at` de um timer one-shot (também o `one-shot-timer.ts`, #17717). `null` = ok. */
export function scheduledAtError(at: string, now: Date, pastHint: string): string | null {
  const atMs = Date.parse(at);
  if (Number.isNaN(atMs) || !/(Z|[+-]\d{2}:?\d{2})$/.test(at.trim())) {
    return `--at espera data ISO com fuso (ex.: 2026-12-10T12:05:00-03:00), recebeu ${JSON.stringify(at)}`;
  }
  const lead = atMs - now.getTime();
  if (lead < YT_COMMENT_MIN_LEAD_MS) return `--at ${at} já passou ou falta menos de 1 min: ${pastHint}`;
  if (lead > YT_COMMENT_MAX_LEAD_MS) return `--at ${at} está a mais de 30 dias`;
  return null;
}

/** Pure: monta o job (horários normalizados em UTC). */
export function buildYouTubeCommentJob(input: { videoId: string; text: string; at: string; now: Date }): YouTubeCommentJob {
  const atMs = Date.parse(input.at);
  return {
    version: 1,
    video_id: input.videoId,
    text: input.text,
    at: new Date(atMs).toISOString(),
    deadline: new Date(atMs + YT_COMMENT_WINDOW_MS).toISOString(),
    created_at: input.now.toISOString(),
  };
}

/** Pure: lê o `job.json`; inválido lança (o timer alarma, nunca comenta "qualquer coisa"). */
export function parseYouTubeCommentJob(raw: string, path: string): YouTubeCommentJob {
  let d: Record<string, unknown>;
  try {
    d = JSON.parse(raw) as Record<string, unknown>;
  } catch (e) {
    throw new Error(`${path} ilegível: ${(e as Error).message}`);
  }
  const iso = (v: unknown) => typeof v === "string" && !Number.isNaN(Date.parse(v));
  const problems: string[] = [];
  if (d?.["version"] !== 1) problems.push("version precisa ser 1");
  if (typeof d?.["video_id"] !== "string" || !VIDEO_ID_RE.test(d["video_id"] as string)) problems.push("video_id inválido");
  if (typeof d?.["text"] !== "string" || !(d["text"] as string).trim()) problems.push("text vazio");
  for (const k of ["at", "deadline", "created_at"]) if (!iso(d?.[k])) problems.push(`${k} precisa ser data ISO`);
  if (problems.length) throw new Error(`${path} inválido: ${problems.join("; ")}`);
  return d as unknown as YouTubeCommentJob;
}

/** Pure: `OnCalendar` do systemd para o instante (em UTC, explícito). */
export function systemdOnCalendarUtc(iso: string): string {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} UTC`;
}

/** Pure: nome estável da pasta e da unit do job (vídeo + horário). */
export function youtubeCommentJobName(job: Pick<YouTubeCommentJob, "video_id" | "at">): string {
  return `${YT_COMMENT_JOB_PREFIX}${job.video_id}-${utcStamp(job.at)}`;
}

/** Pure: instante ISO UTC como `AAAAMMDD-HHMMSSZ`, para nome de pasta e unit. */
export function utcStamp(isoUtc: string): string {
  return isoUtc.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z").replace("T", "-");
}

/**
 * Pure (#17802): job cujo timer só rodou depois da janela (300 desligado no
 * horário) ganha uma janela nova: comentário atrasado ainda serve, e a
 * tentativa confere antes se ele já existe.
 */
export function lateYouTubeCommentJob(job: YouTubeCommentJob, now: Date): YouTubeCommentJob {
  if (now.getTime() + YT_COMMENT_RETRY_INTERVAL_MS <= Date.parse(job.deadline)) return job;
  return { ...job, deadline: new Date(now.getTime() + YT_COMMENT_WINDOW_MS).toISOString() };
}

/** Desfecho de uma tentativa. */
export type CommentAttempt =
  | { kind: "posted"; commentId: string }
  | { kind: "already"; commentId: string }
  /** #17832: o envio confirmado não está mais na listagem completa. Nunca reenviado. */
  | { kind: "missing"; commentId: string; reason: string }
  /**
   * `unknown` = um insert pode ter entrado: o comentário nunca é reenviado.
   * `sentId` = o envio foi confirmado antes, mas não deu para conferir se continua lá.
   */
  | { kind: "wait"; reason: string; unknown?: true; sentId?: string }
  | { kind: "fatal"; reason: string; unknown?: true; sentId?: string };

export interface YouTubeCommentDeps {
  fetch: FetchLike;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  /** `youtubeCommentPublishLock` (#17825); toda execução real passa. */
  lockPublish?: (videoId: string) => YouTubePublishGuard;
}

interface CommentThreadItem {
  id?: string;
  snippet?: { topLevelComment?: { id?: string; snippet?: { textOriginal?: string; authorChannelId?: { value?: string } } } };
}

/** Pure: o canal já comentou este mesmo texto no vídeo? (idempotência entre tentativas). */
export function findOwnComment(items: readonly CommentThreadItem[], channelId: string, text: string): string | null {
  const norm = (s: string) => s.replace(/\r\n/g, "\n").trim();
  for (const it of items) {
    const top = it.snippet?.topLevelComment;
    if (top?.snippet?.authorChannelId?.value === channelId && norm(top.snippet.textOriginal ?? "") === norm(text)) {
      return it.id ?? top.id ?? "?";
    }
  }
  return null;
}

async function snippet(res: Response): Promise<string> {
  try {
    return (await res.text()).slice(0, 300);
  } catch {
    return "";
  }
}

/**
 * Pure: os comentários de um 200 do `commentThreads.list`; `null` = ilegível.
 * A documentação não diz se `items` vem em vídeo sem comentário: resposta do
 * tipo certo, sem `items` e sem total positivo, conta como vazia (senão o
 * comentário nunca sairia).
 */
function listedCommentThreads(json: unknown): CommentThreadItem[] | null {
  const d = json as { kind?: unknown; items?: unknown; pageInfo?: { totalResults?: number } } | null;
  if (Array.isArray(d?.items)) return d.items as CommentThreadItem[];
  const empty = d?.kind === "youtube#commentThreadListResponse" && d.items === undefined && !((d.pageInfo?.totalResults ?? 0) > 0);
  return empty ? [] : null;
}

/** Erro da API que não melhora tentando de novo (escopo, comentários desligados, vídeo inexistente). */
function isFatalStatus(status: number, body: string): boolean {
  return status >= 400 && !isTransientYouTubeHttpError(status, body);
}

/**
 * Pure (#15246): erro do token/canal vira `wait` ou `fatal` pelo campo
 * `transient` do `YouTubeUploadError` (sem rede, 5xx, 429), nunca por regex
 * sobre o texto. Erro de outra classe é inesperado: `fatal`, que alarma.
 */
export function classifyTokenOrChannelError(e: unknown): CommentAttempt {
  const reason = e instanceof Error ? e.message : String(e);
  return e instanceof YouTubeUploadError && e.transient ? { kind: "wait", reason } : { kind: "fatal", reason };
}

/**
 * Uma tentativa: trava → marcador → token → canal → vídeo público → já comentado? → insert.
 * Nunca lança: erro de rede/5xx é `wait`, erro que não melhora é `fatal`.
 */
export async function attemptYouTubeComment(deps: YouTubeCommentDeps, creds: YouTubeCredentials, job: YouTubeCommentJob): Promise<CommentAttempt> {
  let guard: YouTubePublishGuard | undefined;
  try {
    guard = deps.lockPublish?.(job.video_id);
  } catch (e) {
    return { kind: "wait", reason: `outra execução pode estar comentando este vídeo (trava): ${(e as Error).message}` };
  }
  try {
    let marker: SentCommentMarker | null;
    try {
      marker = guard?.read(job.text) ?? null;
    } catch (e) {
      return { kind: "wait", reason: `marcador de envio ilegível, não publico sem ele: ${(e as Error).message}` };
    }
    const sent = marker?.state === "sent" ? marker : null;
    if (sent && !(deps.now().getTime() - Date.parse(sent.at ?? "") > YT_COMMENT_LIST_LAG_MARGIN_MS)) {
      return { kind: "already", commentId: sent.commentId };
    }
    const a = await checkThenInsert(deps, creds, job, guard, marker !== null, sent?.commentId);
    // Mesmo id: não regrava, o `at` continua sendo o do envio.
    if (a.kind === "already" && a.commentId !== sent?.commentId) {
      tryMarker(() => guard?.write(job.text, { state: "sent", commentId: a.commentId, at: deps.now().toISOString() }));
    }
    if (sent && (a.kind === "wait" || a.kind === "fatal")) {
      return { kind: a.kind, sentId: sent.commentId, reason: `comentário ${sent.commentId} já enviado, não consegui conferir se continua no vídeo: ${a.reason}` };
    }
    if (marker && (a.kind === "wait" || a.kind === "fatal")) {
      return { ...a, unknown: true, reason: `envio anterior sem confirmação, não reenvio: ${a.reason}` };
    }
    return a;
  } finally {
    guard?.release();
  }
}

/** Falha ao atualizar o marcador deixa o `sending`, que é o lado seguro. */
function tryMarker(write: () => void): void {
  try {
    write();
  } catch (e) {
    console.error(`[aviso] marcador do comentário não atualizado: ${(e as Error).message}`);
  }
}

async function checkThenInsert(deps: YouTubeCommentDeps, creds: YouTubeCredentials, job: YouTubeCommentJob, guard: YouTubePublishGuard | undefined, sentBefore: boolean, sentId?: string): Promise<CommentAttempt> {
  const up = { fetch: deps.fetch, now: deps.now };
  let token: string;
  try {
    token = await refreshYouTubeAccessToken(up, creds);
    await assertExpectedChannel(up, token, creds.channelId);
  } catch (e) {
    return classifyTokenOrChannelError(e);
  }
  let status: Awaited<ReturnType<typeof fetchVideoStatus>>;
  try {
    status = await fetchVideoStatus(up, token, job.video_id);
  } catch (e) {
    return { kind: "wait", reason: `releitura do vídeo falhou: ${(e as Error).message}` };
  }
  if (!status) return { kind: "fatal", reason: `o vídeo ${job.video_id} não aparece no canal (apagado ou id errado)` };
  if (status.privacyStatus !== "public") {
    return { kind: "wait", reason: `vídeo ainda não público (privacy ${status.privacyStatus ?? "?"}${status.publishAt ? `, publishAt ${status.publishAt}` : ""}): vídeo privado não aceita comentário` };
  }
  return listThenInsert(deps, creds, job, token, guard, sentBefore, sentId);
}

/**
 * Procura o nosso comentário em TODAS as páginas (#17825) e só publica se a
 * listagem acabou sem ele. Falha em qualquer página nunca vale como "não existe".
 */
async function listThenInsert(
  deps: YouTubeCommentDeps,
  creds: YouTubeCredentials,
  job: YouTubeCommentJob,
  token: string,
  guard: YouTubePublishGuard | undefined,
  sentBefore: boolean,
  sentId?: string,
): Promise<CommentAttempt> {
  const auth = { Authorization: `Bearer ${token}` };
  const listUrl = `${YOUTUBE_API_BASE}/commentThreads?part=snippet&videoId=${encodeURIComponent(job.video_id)}&maxResults=100&order=time`;
  try {
    const seen = new Set<string>();
    let pageToken: string | undefined;
    do {
      const res = await deps.fetch(pageToken ? `${listUrl}&pageToken=${encodeURIComponent(pageToken)}` : listUrl, { headers: auth });
      if (!res.ok) {
        const body = await snippet(res);
        const reason = `commentThreads.list: ${explainYouTubeUploadError(res.status, body, "reread")}`;
        return isFatalStatus(res.status, body) ? { kind: "fatal", reason } : { kind: "wait", reason };
      }
      // 200 ilegível não é "nenhum comentário": postar em cima disso duplicaria.
      const json = await res.json().catch(() => null);
      const items = listedCommentThreads(json);
      if (!items) return { kind: "wait", reason: "commentThreads.list: resposta 200 sem `items` legível" };
      // Pelo id também: texto editado no Studio não é comentário apagado (#17832).
      const own = items.some((it) => it.id === sentId) ? sentId : findOwnComment(items, creds.channelId, job.text);
      if (own) return { kind: "already", commentId: own };
      pageToken = (json as { nextPageToken?: string }).nextPageToken || undefined;
      if (pageToken) {
        if (seen.has(pageToken)) return { kind: "wait", reason: "commentThreads.list repetiu o nextPageToken; listagem incompleta" };
        seen.add(pageToken);
      }
    } while (pageToken);
  } catch (e) {
    return { kind: "wait", reason: `sem rede para listar os comentários: ${(e as Error).message}` };
  }
  if (sentId) return { kind: "missing", commentId: sentId, reason: `o comentário ${sentId}, já enviado, não aparece na listagem do vídeo (apagado ou oculto)` };
  if (sentBefore) return { kind: "wait", reason: "o comentário não aparece na listagem" };
  try {
    guard?.write(job.text, { state: "sending" });
  } catch (e) {
    return { kind: "wait", reason: `marcador de envio não gravado, não publico sem ele: ${(e as Error).message}` };
  }
  try {
    const res = await deps.fetch(`${YOUTUBE_API_BASE}/commentThreads?part=snippet`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ snippet: { videoId: job.video_id, topLevelComment: { snippet: { textOriginal: job.text } } } }),
    });
    if (!res.ok) {
      const body = await snippet(res);
      const reason = `commentThreads.insert: ${explainYouTubeUploadError(res.status, body, "comment")}`;
      // 408 e 5xx não dizem se o comentário entrou.
      if (res.status === 408 || res.status >= 500) return { kind: "wait", unknown: true, reason };
      tryMarker(() => guard?.clear(job.text));
      return isFatalStatus(res.status, body) ? { kind: "fatal", reason } : { kind: "wait", reason };
    }
    const json = (await res.json().catch(() => null)) as { id?: string } | null;
    const commentId = json?.id ?? "?";
    tryMarker(() => guard?.write(job.text, { state: "sent", commentId, at: deps.now().toISOString() }));
    return { kind: "posted", commentId };
  } catch (e) {
    return { kind: "wait", unknown: true, reason: `sem rede no commentThreads.insert (pode ter entrado): ${(e as Error).message}` };
  }
}

/**
 * O aviso de cada desfecho (entregue por `deliverYouTubeCommentNotice`).
 * - `pin` (#15549): o comentário está no vídeo e falta só fixar. Vira pedido
 *   na fila do Neo (`pin`), sem e-mail; `subject`/`body` são o e-mail de
 *   fallback, que só sai se o pedido não puder ser gravado.
 * - `urgente`: o comentário não saiu. Issue + e-mail pelo `notifyEditor`.
 */
export interface YouTubeCommentNotice {
  channel: "pin" | "urgente";
  fingerprint: string;
  subject: string;
  body: string;
  /** Só no `pin`: o pedido de fixação. */
  pin?: YouTubePinTarget;
}

export interface RunYouTubeCommentJobResult {
  outcome: "posted" | "already" | "failed";
  commentId?: string;
  attempts: number;
  reason?: string;
  notice: YouTubeCommentNotice;
}

/** #17832: envio confirmado que não está na listagem (`missing`) ou que não deu para conferir. */
export interface SentCommentCheck {
  commentId: string;
  missing: boolean;
}

/** Pure: o aviso de cada desfecho. `source` identifica o pedido de fixação (#15549). */
export function youtubeCommentNotice(
  job: YouTubeCommentJob,
  r: { outcome: "posted" | "already" | "failed"; commentId?: string; reason?: string; attempts: number; unknown?: boolean; sent?: SentCommentCheck },
  source = "youtube-post-comment",
): YouTubeCommentNotice {
  const url = `https://www.youtube.com/watch?v=${job.video_id}`;
  if (r.outcome === "failed" && r.sent) {
    const { commentId, missing } = r.sent;
    return {
      channel: "urgente",
      fingerprint: `${job.video_id}:${missing ? "missing" : "unverified"}:${commentId}`,
      subject: missing ? `Comentário do YouTube sumiu do vídeo: ${job.video_id}` : `Comentário do YouTube enviado, mas sem conferência: ${job.video_id}`,
      body:
        (missing
          ? `O comentário ${commentId}, já enviado a ${url}, não aparece mais na listagem: apagado ou oculto. Nada é reenviado sozinho.`
          : `O comentário ${commentId} já foi enviado a ${url}, mas não consegui conferir se continua lá. Isso não quer dizer que foi apagado. Nada é reenviado sozinho.`) +
        `\n\nMotivo: ${r.reason ?? "?"}\n\nConfira o vídeo ANTES de comentar. Se ele não estiver lá e você quiser o comentário de volta, comente e fixe à mão, ` +
        `ou apague os arquivos .sent-${job.video_id}-* em ${YT_COMMENT_DEFAULT_JOBS_ROOT} (no 300) e rode youtube-post-comment.ts --run-now. Texto:\n\n${job.text}`,
    };
  }
  if (r.outcome === "failed" && r.unknown) {
    return {
      channel: "urgente",
      fingerprint: `${job.video_id}:unknown`,
      subject: `Comentário do YouTube sem confirmação (pode ter saído): ${job.video_id}`,
      body:
        `O insert do comentário em ${url} ficou sem desfecho, e o comentário não apareceu na listagem. Nada é reenviado sozinho.\n\n` +
        `Motivo: ${r.reason ?? "?"}\n\nConfira o vídeo ANTES de comentar: se o comentário estiver lá, só fixe; se não estiver, comente e fixe à mão. Texto:\n\n${job.text}`,
    };
  }
  if (r.outcome === "failed") {
    return {
      channel: "urgente",
      fingerprint: `${job.video_id}:failed`,
      subject: `Comentário do YouTube NÃO saiu: ${job.video_id}`,
      body:
        `O timer do comentário (#15227) desistiu depois de ${r.attempts} tentativa(s) em ${url}.\n\n` +
        `Motivo da última: ${r.reason ?? "?"}\n\nComente e fixe à mão (app do YouTube ou Studio). Texto:\n\n${job.text}`,
    };
  }
  return {
    channel: "pin",
    fingerprint: `${job.video_id}:pin`,
    subject: `Fixar o comentário do YouTube: ${job.video_id}`,
    body:
      `${r.outcome === "posted" ? "Comentário postado" : "O comentário já estava no vídeo"} pela API em ${url}` +
      `${r.commentId ? ` (id ${r.commentId})` : ""}, mas o pedido de fixação para a task do Neo (#15549) não foi gravado. Fixe à mão (app do YouTube: ⋮ do comentário → Fixar).\n\nTexto:\n\n${job.text}`,
    pin: { video_id: job.video_id, comment_id: r.commentId && r.commentId !== "?" ? r.commentId : null, text: job.text, source },
  };
}

/**
 * Roda o job até postar, desistir (`fatal`) ou esgotar a janela. Não apaga
 * nem avisa: devolve o desfecho e o aviso (o CLI faz os dois).
 */
export async function runYouTubeCommentJob(deps: YouTubeCommentDeps, creds: YouTubeCredentials, job: YouTubeCommentJob, log: (l: string) => void = () => {}): Promise<RunYouTubeCommentJobResult> {
  const deadlineMs = Date.parse(job.deadline);
  let attempts = 0;
  let unknown = false;
  let sentId: string | undefined;
  for (;;) {
    attempts++;
    const a = await attemptYouTubeComment(deps, creds, job);
    if (a.kind === "posted" || a.kind === "already") {
      const r = { outcome: a.kind, commentId: a.commentId, attempts } as const;
      log(`[ok] ${a.kind === "posted" ? "comentário postado" : "comentário já existia"} em ${job.video_id} (${a.commentId})`);
      return { ...r, notice: youtubeCommentNotice(job, r) };
    }
    if (a.kind === "missing") {
      log(`[erro] tentativa ${attempts}: ${a.reason}`);
      const r = { outcome: "failed", commentId: a.commentId, reason: a.reason, attempts } as const;
      return { ...r, notice: youtubeCommentNotice(job, { ...r, sent: { commentId: a.commentId, missing: true } }) };
    }
    if (a.unknown) unknown = true;
    sentId ??= a.sentId;
    log(`[${a.kind === "fatal" ? "erro" : "aviso"}] tentativa ${attempts}: ${a.reason}`);
    if (a.kind === "fatal" || deps.now().getTime() + YT_COMMENT_RETRY_INTERVAL_MS > deadlineMs) {
      const reason = a.kind === "fatal" ? a.reason : `${a.reason} (janela de ${YT_COMMENT_WINDOW_MS / 60_000} min esgotada)`;
      const r = { outcome: "failed", reason, attempts, unknown } as const;
      const sent = sentId ? { commentId: sentId, missing: false } : undefined;
      return { ...r, notice: youtubeCommentNotice(job, { ...r, sent }) };
    }
    await deps.sleep(YT_COMMENT_RETRY_INTERVAL_MS);
  }
}

/** Pure: a pasta é de um job deste script? (a limpeza nunca apaga outra coisa). */
export function isYouTubeCommentJobDir(dir: string): boolean {
  const base = dir.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? "";
  // O nome inteiro de `youtubeCommentJobName` (a pasta-mãe `yt-comment-jobs` também começa com o prefixo).
  return new RegExp(`^${YT_COMMENT_JOB_PREFIX}[A-Za-z0-9_-]{11}-\\d{8}-\\d{6}Z$`).test(base);
}

/** O que a entrega do aviso usa (o CLI liga na fila, no Gmail e no `notifyEditor`). */
export interface YouTubeCommentNoticeDeps {
  /** Grava o pedido de fixação na fila do Neo (`enqueueYouTubePinRequest`, #15549); nunca lança. */
  enqueuePin: (target: YouTubePinTarget) => Promise<{ ok: boolean; error?: string; action?: "created" | "exists" }>;
  /** E-mail direto ao editor (`sendPushNotification`); nunca lança. */
  sendEmail: (m: { subject: string; body: string }) => Promise<{ ok: boolean; error?: string }>;
  /** Alarme pelo portão (`notifyEditor`, issue + e-mail no `urgente`); `ok: false` = a issue não abriu. */
  notify: (n: { severity: "acao" | "urgente"; fingerprint: string; subject: string; body: string }) => Promise<{ ok: boolean; error?: string }>;
}

/** Como o aviso chegou (ou não) ao editor. */
export type YouTubeCommentDelivery =
  /** `created` = pedido novo; `exists` = o mesmo pedido já estava pendente na fila. */
  | { via: "fila"; action: "created" | "exists" }
  | { via: "email"; queueError: string }
  | { via: "alarme"; ok: boolean; queueError?: string; emailError?: string; error?: string };

/**
 * Entrega o aviso. Sucesso (#15549) vira pedido na fila do Neo, sem e-mail;
 * se o pedido não for gravado, o e-mail "fixe à mão" sai com o motivo, e se
 * o e-mail também falhar cai no alarme `acao` (issue), para o "fixe o
 * comentário" nunca sumir em silêncio (#15246). Falha da postagem vai sempre
 * pelo `urgente`.
 */
export async function deliverYouTubeCommentNotice(notice: YouTubeCommentNotice, deps: YouTubeCommentNoticeDeps): Promise<YouTubeCommentDelivery> {
  const { fingerprint, subject } = notice;
  if (notice.channel === "pin") {
    let queueError: string;
    if (notice.pin) {
      let q: { ok: boolean; error?: string; action?: "created" | "exists" };
      try {
        q = await deps.enqueuePin(notice.pin);
      } catch (e) {
        q = { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
      if (q.ok) return { via: "fila", action: q.action ?? "created" };
      queueError = q.error ?? "erro desconhecido";
    } else {
      queueError = "aviso sem pedido de fixação";
    }
    const body = `${notice.body}\n\n(Pedido de fixação não gravado: ${queueError}.)`;
    const sent = await deps.sendEmail({ subject, body });
    if (sent.ok) return { via: "email", queueError };
    const r = await deps.notify({ severity: "acao", fingerprint, subject, body: `${body}\n\n(O e-mail deste aviso não saiu: ${sent.error ?? "erro desconhecido"}.)` });
    return { via: "alarme", ok: r.ok, queueError, emailError: sent.error ?? "erro desconhecido", error: r.error };
  }
  const r = await deps.notify({ severity: "urgente", fingerprint, subject, body: notice.body });
  return { via: "alarme", ok: r.ok, error: r.error };
}
