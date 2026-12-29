/**
 * scripts/lib/diaria/corte-youtube-comment.ts (#15227, item 2; #15246 item 5)
 *
 * Comentário do Short de um CORTE AVULSO ("link nos comentários") postado
 * pelo timer do corte no 300 (`scripts/shorts-corte-timer.ts`, task
 * `Diaria-Shorts-Cortes`), sem o editor e sem um `systemd-run` por episódio.
 *
 * O texto vem do `corte.json` (`youtube_comment`, gravado por
 * `publish-shorts.ts --corte SLUG --youtube-comment-file TXT`). Depois que o
 * `youtube_shorts` do corte está no registro, cada execução do timer:
 *   1. `decideCorteYoutubeComment` (puro): sem texto, sem Short registrado,
 *      corte cancelado, antes do horário ou já resolvido → nada; desfecho final
 *      com o aviso ainda não entregue → só reentrega; id ilegível, envio
 *      ambíguo (`send_unknown`) ou passado o horizonte de 48 h sem estado →
 *      aviso `urgente` único gravado no estado (#15312, nunca saída calada);
 *      senão, uma tentativa;
 *   2. a tentativa é a mesma do `youtube-post-comment.ts`
 *      (`attemptYouTubeComment`: confere o canal e o vídeo PÚBLICO, não
 *      duplica comentário igual do canal, `commentThreads.insert`);
 *   3. `nextCorteYoutubeCommentState` (puro): postado (ou já lá) = pedido de
 *      fixação na fila do Neo (#15549; e-mail só se o pedido não for gravado); erro que não melhora, ou a janela de 3 h depois do horário
 *      esgotada, = alarme `urgente` (o padrão do `runYouTubeCommentJob`); vídeo
 *      ainda privado ou rede = tenta na próxima execução (de hora em hora).
 *
 * O estado mora em `{corte}/_internal/06-youtube-comment.json` (por vídeo):
 * a idempotência entre execuções não depende de reler os comentários, e o
 * aviso que não chegou é reentregue sem postar de novo. O comentário nunca
 * mexe no registro do upload: falha aqui não desfaz o Short publicado.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "../atomic-write.ts";
import { resolveEditionScheduledAt } from "../edition-scheduled-at.ts";
import { MAX_FIRE_LATENESS_MS } from "../linkedin-personal.ts";
import { corteBaseCommand, type CorteSpec } from "./short-corte.ts";
import type { ShortPublishedEntry } from "./short-video.ts";
import { youtubeCommentNotice, type CommentAttempt, type SentCommentCheck, type YouTubeCommentJob, type YouTubeCommentNotice } from "./youtube-comment.ts";

/** Estado do comentário, na pasta do corte. */
export const CORTE_YT_COMMENT_STATE_FILE = "_internal/06-youtube-comment.json";
/** Janela depois do horário (o maior entre o do corte e o do Short) em que a espera ainda não alarma. */
export const CORTE_YT_COMMENT_WINDOW_MS = MAX_FIRE_LATENESS_MS;
/** Depois disto o corte sem estado não é mais olhado (o horizonte do timer do corte). */
export const CORTE_YT_COMMENT_HORIZON_MS = 48 * 3_600_000;

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

export interface CorteYoutubeCommentState {
  version: 1;
  video_id: string;
  /** sha256 do texto tentado: texto trocado depois do desfecho não posta um 2º comentário. */
  text_sha256: string;
  /** `pending` = ainda esperando o vídeo público (ou rede); os outros são finais. */
  outcome: "pending" | "posted" | "already" | "failed";
  comment_id?: string;
  attempts: number;
  last_reason?: string;
  /** Um insert pode ter entrado: o aviso manda conferir antes de comentar à mão. */
  unknown?: true;
  /** #17832: o envio confirmado sumiu da listagem, ou não deu para conferir. */
  sent?: SentCommentCheck;
  first_attempt_at: string;
  updated_at: string;
  /** O aviso do desfecho final chegou: o pedido de fixação na fila do Neo (#15549), ou a falha ao editor. */
  notice_delivered: boolean;
  /**
   * Desfecho final SEM tentativa (#15312): o passo não pôde nem tentar comentar
   * e avisou o editor uma vez (`urgente`, com o texto para postar à mão). Vale
   * só enquanto a mesma condição persiste na mesma entrada do registro
   * (`entry_id`); o editor registrar o Short (`--mark`) devolve a tentativa.
   */
  blocked?: CorteCommentBlockCode;
  /** `id` da entrada `youtube_shorts` do registro que motivou o bloqueio. */
  entry_id?: string;
}

/** Por que o passo não tentou comentar (aviso único, gravado no estado). */
export type CorteCommentBlockCode = "unreadable-id" | "send-unknown" | "horizon";
const BLOCK_CODES: readonly string[] = ["unreadable-id", "send-unknown", "horizon"];

/** O estado do comentário não pôde ser lido: o timer alarma com chave própria (nunca o `crash` genérico). */
export class CorteYoutubeCommentStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CorteYoutubeCommentStateError";
  }
}

export function corteYoutubeCommentTextSha256(text: string): string {
  return createHash("sha256").update(text.replace(/\r\n/g, "\n").trim()).digest("hex");
}

/** Pure: o id do vídeo da entrada do registro (o `--mark youtube_shorts=URL` grava a URL como id). */
export function youtubeVideoIdFromEntry(entry: Pick<ShortPublishedEntry, "id" | "url">): string | null {
  if (VIDEO_ID_RE.test(entry.id)) return entry.id;
  for (const s of [entry.url, entry.id]) {
    if (!s) continue;
    const m = /(?:youtube\.com\/shorts\/|youtube\.com\/video\/|youtube\.com\/watch\?(?:[^#]*&)?v=|youtu\.be\/)([A-Za-z0-9_-]{11})(?![A-Za-z0-9_-])/.exec(s);
    if (m) return m[1];
  }
  return null;
}

/** Pure: lê o estado; ilegível ou inválido lança (nunca vira "nada comentado", o que duplicaria). */
export function parseCorteYoutubeCommentState(raw: string, path: string): CorteYoutubeCommentState {
  let d: Record<string, unknown>;
  try {
    d = JSON.parse(raw) as Record<string, unknown>;
  } catch (e) {
    throw new Error(`${path} ilegível: ${(e as Error).message}`);
  }
  const problems: string[] = [];
  if (d?.["version"] !== 1) problems.push("version precisa ser 1");
  const blocked = d?.["blocked"];
  if (blocked !== undefined && !BLOCK_CODES.includes(blocked as string)) problems.push("blocked inválido");
  // Id ilegível no registro (`unreadable-id`, ou `send-unknown` sem id): não há id de vídeo para guardar (o bloqueio guarda o `entry_id`).
  const noVideoId = blocked !== undefined && d?.["video_id"] === "";
  if (!noVideoId && (typeof d?.["video_id"] !== "string" || !VIDEO_ID_RE.test(d["video_id"] as string))) problems.push("video_id inválido");
  if (blocked !== undefined && typeof d?.["entry_id"] !== "string") problems.push("entry_id ausente");
  if (typeof d?.["text_sha256"] !== "string") problems.push("text_sha256 ausente");
  if (!["pending", "posted", "already", "failed"].includes(d?.["outcome"] as string)) problems.push("outcome inválido");
  if (typeof d?.["attempts"] !== "number") problems.push("attempts ausente");
  if (typeof d?.["notice_delivered"] !== "boolean") problems.push("notice_delivered ausente");
  if (problems.length) throw new Error(`${path} inválido: ${problems.join("; ")}`);
  return d as unknown as CorteYoutubeCommentState;
}

export type CorteYoutubeCommentDecision =
  | { kind: "skip"; reason: string }
  /** Desfecho final já gravado, aviso não entregue: só reentrega (nunca posta de novo). */
  | { kind: "notify"; state: CorteYoutubeCommentState; job: YouTubeCommentJob }
  /**
   * #15312: o comentário não pode ser tentado (id ilegível, envio ambíguo, passou do
   * horizonte sem estado). Um aviso `urgente` único, gravado no estado (`state` =
   * o bloqueio já gravado cujo aviso não chegou; `null` = primeira vez).
   */
  | { kind: "blocked"; code: CorteCommentBlockCode; entry: ShortPublishedEntry; videoId: string | null; reason: string; state: CorteYoutubeCommentState | null; previous: CorteYoutubeCommentState | null }
  | { kind: "attempt"; job: YouTubeCommentJob; previous: CorteYoutubeCommentState | null };

/** Pure: o que fazer com o comentário do corte nesta execução. */
export function decideCorteYoutubeComment(input: {
  spec: Pick<CorteSpec, "date" | "hhmm" | "youtube_comment" | "cancelled_at">;
  /** Registro unido do corte (`readShortsRegistry`): no máximo uma entrada por destino. */
  entries: readonly ShortPublishedEntry[];
  state: CorteYoutubeCommentState | null;
  now: Date;
}): CorteYoutubeCommentDecision {
  const text = input.spec.youtube_comment;
  if (!text?.trim()) return { kind: "skip", reason: "corte sem youtube_comment" };
  if (input.spec.cancelled_at) return { kind: "skip", reason: `corte cancelado em ${input.spec.cancelled_at}` };
  const entry = input.entries.find((e) => e.destination === "youtube_shorts" && !e.cancelled_at);
  if (!entry) return { kind: "skip", reason: "youtube_shorts ainda sem registro" };
  const videoId = youtubeVideoIdFromEntry(entry);
  const corteAtMs = Date.parse(resolveEditionScheduledAt(input.spec.date, input.spec.hhmm));
  const shortAtMs = Date.parse(entry.scheduled_at ?? entry.at);
  const baseMs = Math.max(corteAtMs, Number.isNaN(shortAtMs) ? corteAtMs : shortAtMs);
  const nowMs = input.now.getTime();
  const overHorizon = nowMs - baseMs > CORTE_YT_COMMENT_HORIZON_MS;
  const block: CorteCommentBlockCode | null = entry.status === "send_unknown" ? "send-unknown" : !videoId ? "unreadable-id" : null;
  // O estado vale para o vídeo atual; bloqueio gravado vale só enquanto a mesma condição persiste na mesma entrada
  // (o editor registrar o Short com --mark muda a entrada e devolve a tentativa).
  let state = input.state;
  if (state?.blocked) {
    const still = state.blocked === "horizon" ? videoId === state.video_id && overHorizon && block === null : state.blocked === block && state.entry_id === entry.id;
    if (!still) state = null;
  } else if (state && state.video_id !== videoId) {
    state = null;
  }
  const job = (): YouTubeCommentJob => ({
    version: 1,
    video_id: videoId as string,
    text,
    at: new Date(baseMs).toISOString(),
    deadline: new Date(baseMs + CORTE_YT_COMMENT_WINDOW_MS).toISOString(),
    created_at: state?.first_attempt_at ?? input.now.toISOString(),
  });
  if (state?.blocked) {
    if (state.notice_delivered) return { kind: "skip", reason: `comentário bloqueado (${state.blocked}) e o aviso já foi entregue; o editor registra o Short (--mark) ou comenta à mão` };
    return { kind: "blocked", code: state.blocked, entry, videoId, reason: state.last_reason ?? state.blocked, state, previous: null };
  }
  if (state && state.outcome !== "pending") {
    if (!state.notice_delivered) return { kind: "notify", state, job: job() };
    const textNote = state.text_sha256 !== corteYoutubeCommentTextSha256(text) ? "; o texto do corte.json mudou depois, e não sai um 2º comentário" : "";
    return { kind: "skip", reason: `comentário já resolvido (${state.outcome}${state.comment_id ? ` ${state.comment_id}` : ""})${textNote}` };
  }
  if (nowMs < corteAtMs) return { kind: "skip", reason: "antes do horário do corte" };
  if (block === "send-unknown") return { kind: "blocked", code: block, entry, videoId, reason: `youtube_shorts em send_unknown (${entry.id}): envio ambíguo`, state: null, previous: state };
  if (block === "unreadable-id") return { kind: "blocked", code: block, entry, videoId, reason: `id do Short ilegível no registro (${entry.id})`, state: null, previous: state };
  if (!state && overHorizon) {
    return { kind: "blocked", code: "horizon", entry, videoId, reason: `passou do horizonte de ${CORTE_YT_COMMENT_HORIZON_MS / 3_600_000} h sem tentativa`, state: null, previous: null };
  }
  return { kind: "attempt", job: job(), previous: state };
}

/** Pure (#15312): o estado gravado quando o passo não pôde tentar comentar. */
export function corteYoutubeCommentBlockedState(
  decision: Extract<CorteYoutubeCommentDecision, { kind: "blocked" }>,
  text: string,
  now: Date,
): CorteYoutubeCommentState {
  return {
    version: 1,
    video_id: decision.videoId ?? "",
    text_sha256: corteYoutubeCommentTextSha256(text),
    outcome: "failed",
    attempts: decision.previous?.attempts ?? 0,
    last_reason: decision.reason,
    first_attempt_at: decision.previous?.first_attempt_at ?? now.toISOString(),
    updated_at: now.toISOString(),
    notice_delivered: false,
    blocked: decision.code,
    entry_id: decision.entry.id,
  };
}

/** Pure (#15312): o aviso `urgente` único do comentário que não pôde ser tentado, com o texto para postar à mão. */
export function corteCommentBlockedNotice(
  spec: Pick<CorteSpec, "slug" | "title" | "youtube_comment">,
  code: CorteCommentBlockCode,
  entry: Pick<ShortPublishedEntry, "id" | "url">,
): YouTubeCommentNotice {
  const base = corteBaseCommand(spec.slug);
  const where = entry.url ? `${entry.id} (${entry.url})` : entry.id;
  const head: Record<CorteCommentBlockCode, string> = {
    "unreadable-id":
      `O Short do corte "${spec.title}" está registrado com um id que o timer não consegue ler (${where}): ele aceita o id de 11 caracteres ou uma URL youtube.com/shorts, youtube.com/watch?v=, youtu.be ou studio.youtube.com/video. O comentário não sai sozinho.`,
    "send-unknown":
      `O Short do corte "${spec.title}" está em envio ambíguo (send_unknown, ${where}): o timer não sabe se o vídeo está no canal e não comenta sem isso.`,
    horizon:
      `O timer só tenta o comentário do Short do corte "${spec.title}" até ${CORTE_YT_COMMENT_HORIZON_MS / 3_600_000} h depois do horário, e esse prazo passou sem tentativa (${where}): o timer esteve parado ou o Short só foi registrado depois.`,
  };
  const fix =
    code === "horizon"
      ? "Comente e fixe à mão (app do YouTube ou Studio)."
      : `Confira o canal e registre o Short com \`${base} --mark youtube_shorts=URL\` (o timer comenta na próxima execução e pede a fixação ao Neo), ou comente e fixe à mão (app do YouTube ou Studio).`;
  return {
    channel: "urgente",
    fingerprint: `${spec.slug}:yt-comment-${code}:${createHash("sha256").update(entry.id).digest("hex").slice(0, 8)}`,
    subject: `Comentário do Short do corte ${spec.slug} NÃO saiu (${code})`,
    body: `${head[code]}\n\n${fix}\n\nTexto do comentário:\n\n${spec.youtube_comment ?? ""}`,
  };
}

/** Pure: o estado depois de uma tentativa, e o aviso a entregar (`null` = ainda esperando). */
export function nextCorteYoutubeCommentState(
  previous: CorteYoutubeCommentState | null,
  job: YouTubeCommentJob,
  attempt: CommentAttempt,
  now: Date,
  /** Quem pede a fixação (#15549): `corte:{slug}`. */
  source = "corte",
): { state: CorteYoutubeCommentState; notice: YouTubeCommentNotice | null } {
  const attempts = (previous?.attempts ?? 0) + 1;
  const base = {
    version: 1 as const,
    video_id: job.video_id,
    text_sha256: corteYoutubeCommentTextSha256(job.text),
    attempts,
    first_attempt_at: previous?.first_attempt_at ?? now.toISOString(),
    updated_at: now.toISOString(),
    notice_delivered: false,
  };
  if (attempt.kind === "posted" || attempt.kind === "already") {
    const state: CorteYoutubeCommentState = { ...base, outcome: attempt.kind, comment_id: attempt.commentId };
    return { state, notice: youtubeCommentNotice(job, { outcome: attempt.kind, commentId: attempt.commentId, attempts }, source) };
  }
  const unknown = previous?.unknown || ("unknown" in attempt && attempt.unknown) ? ({ unknown: true } as const) : {};
  const expired = now.getTime() >= Date.parse(job.deadline);
  if (attempt.kind !== "wait" || expired) {
    const reason = attempt.kind !== "wait" ? attempt.reason : `${attempt.reason} (janela de ${CORTE_YT_COMMENT_WINDOW_MS / 3_600_000} h depois do horário esgotada)`;
    const sent: SentCommentCheck | undefined =
      attempt.kind === "missing" ? { commentId: attempt.commentId, missing: true } : attempt.sentId ? { commentId: attempt.sentId, missing: false } : undefined;
    const state: CorteYoutubeCommentState = { ...base, ...unknown, ...(sent ? { sent } : {}), outcome: "failed", last_reason: reason };
    return { state, notice: youtubeCommentNotice(job, { outcome: "failed", reason, attempts, ...unknown, sent }, source) };
  }
  return { state: { ...base, ...unknown, outcome: "pending", last_reason: attempt.reason }, notice: null };
}

/** I/O do passo, injetável nos testes. */
export interface CorteYoutubeCommentDeps {
  now: () => Date;
  /** Uma tentativa (`attemptYouTubeComment` com as credenciais do `.env`); nunca lança. */
  attempt: (videoId: string, text: string) => Promise<CommentAttempt>;
  /** Entrega o aviso (`deliverYouTubeCommentNotice`); `true` = chegou (pedido na fila do Neo, e-mail ou alarme). */
  deliver: (notice: YouTubeCommentNotice) => Promise<boolean>;
}

export interface CorteYoutubeCommentStepResult {
  /** 0 = nada a fazer, esperando ou resolvido; 1 = aviso não entregue (tenta de novo na próxima execução). */
  code: 0 | 1;
  decision: CorteYoutubeCommentDecision["kind"];
  outcome?: CorteYoutubeCommentState["outcome"];
  reason?: string;
}

/**
 * Um passo do comentário do corte `dir`: lê o estado, decide, tenta uma vez,
 * grava o estado ANTES de avisar (aviso que falha não repete o comentário) e
 * registra se o aviso chegou. Estado ilegível lança `CorteYoutubeCommentStateError` (o timer alarma com chave própria, #15312).
 */
export async function runCorteYoutubeCommentStep(
  dir: string,
  spec: CorteSpec,
  entries: readonly ShortPublishedEntry[],
  deps: CorteYoutubeCommentDeps,
  log: (line: string) => void = () => {},
): Promise<CorteYoutubeCommentStepResult> {
  const statePath = join(dir, CORTE_YT_COMMENT_STATE_FILE);
  let state: CorteYoutubeCommentState | null = null;
  if (existsSync(statePath)) {
    try {
      state = parseCorteYoutubeCommentState(readFileSync(statePath, "utf8"), statePath);
    } catch (e) {
      throw new CorteYoutubeCommentStateError(e instanceof Error ? e.message : String(e));
    }
  }
  const decision = decideCorteYoutubeComment({ spec, entries, state, now: deps.now() });
  if (decision.kind === "skip") return { code: 0, decision: "skip", reason: decision.reason };
  const write = (s: CorteYoutubeCommentState) => {
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileAtomic(statePath, JSON.stringify(s, null, 2) + "\n");
  };
  let next: CorteYoutubeCommentState;
  let notice: YouTubeCommentNotice | null;
  if (decision.kind === "notify") {
    next = decision.state;
    notice = decision.state.outcome === "failed"
      ? youtubeCommentNotice(decision.job, { outcome: "failed", reason: decision.state.last_reason ?? "?", attempts: decision.state.attempts, unknown: decision.state.unknown, sent: decision.state.sent })
      : youtubeCommentNotice(decision.job, { outcome: decision.state.outcome as "posted" | "already", commentId: decision.state.comment_id, attempts: decision.state.attempts }, `corte:${spec.slug}`);
  } else if (decision.kind === "blocked") {
    next = decision.state ?? corteYoutubeCommentBlockedState(decision, spec.youtube_comment ?? "", deps.now());
    notice = corteCommentBlockedNotice(spec, decision.code, decision.entry);
    if (!decision.state) {
      log(`comentário do Short NÃO tentado (${decision.code}): ${decision.reason}`);
      write(next);
    }
  } else {
    const attempt = await deps.attempt(decision.job.video_id, decision.job.text);
    const r = nextCorteYoutubeCommentState(decision.previous, decision.job, attempt, deps.now(), `corte:${spec.slug}`);
    next = r.state;
    notice = r.notice;
    log(`comentário do Short ${decision.job.video_id}: ${attempt.kind}${"reason" in attempt ? ` — ${attempt.reason}` : ""}${"commentId" in attempt ? ` (${attempt.commentId})` : ""}`);
    write(next);
  }
  if (!notice) return { code: 0, decision: decision.kind, outcome: next.outcome, ...(next.last_reason ? { reason: next.last_reason } : {}) };
  const delivered = await deps.deliver(notice);
  if (delivered) write({ ...next, notice_delivered: true });
  else log(`aviso do comentário NÃO entregue (${notice.subject}); tenta de novo na próxima execução`);
  return { code: delivered ? 0 : 1, decision: decision.kind, outcome: next.outcome, ...(next.last_reason ? { reason: next.last_reason } : {}) };
}
