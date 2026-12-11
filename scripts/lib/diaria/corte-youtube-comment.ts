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
 *      envio ambíguo, corte cancelado, antes do horário ou já resolvido →
 *      nada; desfecho final com o aviso ainda não entregue → só reentrega;
 *      senão, uma tentativa;
 *   2. a tentativa é a mesma do `youtube-post-comment.ts`
 *      (`attemptYouTubeComment`: confere o canal e o vídeo PÚBLICO, não
 *      duplica comentário igual do canal, `commentThreads.insert`);
 *   3. `nextCorteYoutubeCommentState` (puro): postado (ou já lá) = aviso para
 *      fixar; erro que não melhora, ou a janela de 3 h depois do horário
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
import type { CorteSpec } from "./short-corte.ts";
import type { ShortPublishedEntry } from "./short-video.ts";
import { youtubeCommentNotice, type CommentAttempt, type YouTubeCommentJob, type YouTubeCommentNotice } from "./youtube-comment.ts";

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
  first_attempt_at: string;
  updated_at: string;
  /** O aviso do desfecho final (fixar, ou a falha) chegou ao editor. */
  notice_delivered: boolean;
}

export function corteYoutubeCommentTextSha256(text: string): string {
  return createHash("sha256").update(text.replace(/\r\n/g, "\n").trim()).digest("hex");
}

/** Pure: o id do vídeo da entrada do registro (o `--mark youtube_shorts=URL` grava a URL como id). */
export function youtubeVideoIdFromEntry(entry: Pick<ShortPublishedEntry, "id" | "url">): string | null {
  if (VIDEO_ID_RE.test(entry.id)) return entry.id;
  for (const s of [entry.url, entry.id]) {
    if (!s) continue;
    const m = /(?:youtube\.com\/shorts\/|youtube\.com\/watch\?(?:[^#]*&)?v=|youtu\.be\/)([A-Za-z0-9_-]{11})(?![A-Za-z0-9_-])/.exec(s);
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
  if (typeof d?.["video_id"] !== "string" || !VIDEO_ID_RE.test(d["video_id"] as string)) problems.push("video_id inválido");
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
  | { kind: "attempt"; job: YouTubeCommentJob; previous: CorteYoutubeCommentState | null };

/** Pure: o que fazer com o comentário do corte nesta execução. */
export function decideCorteYoutubeComment(input: {
  spec: Pick<CorteSpec, "date" | "hhmm" | "youtube_comment" | "cancelled_at">;
  entries: readonly ShortPublishedEntry[];
  state: CorteYoutubeCommentState | null;
  now: Date;
}): CorteYoutubeCommentDecision {
  const text = input.spec.youtube_comment;
  if (!text?.trim()) return { kind: "skip", reason: "corte sem youtube_comment" };
  if (input.spec.cancelled_at) return { kind: "skip", reason: `corte cancelado em ${input.spec.cancelled_at}` };
  const entry = input.entries.find((e) => e.destination === "youtube_shorts" && !e.cancelled_at);
  if (!entry) return { kind: "skip", reason: "youtube_shorts ainda sem registro" };
  if (entry.status === "send_unknown") return { kind: "skip", reason: "youtube_shorts em send_unknown (o editor confere e registra com --mark antes)" };
  const videoId = youtubeVideoIdFromEntry(entry);
  if (!videoId) return { kind: "skip", reason: `id do Short ilegível no registro (${entry.id})` };
  const corteAtMs = Date.parse(resolveEditionScheduledAt(input.spec.date, input.spec.hhmm));
  const shortAtMs = Date.parse(entry.scheduled_at ?? entry.at);
  const baseMs = Math.max(corteAtMs, Number.isNaN(shortAtMs) ? corteAtMs : shortAtMs);
  const nowMs = input.now.getTime();
  const job: YouTubeCommentJob = {
    version: 1,
    video_id: videoId,
    text,
    at: new Date(baseMs).toISOString(),
    deadline: new Date(baseMs + CORTE_YT_COMMENT_WINDOW_MS).toISOString(),
    created_at: input.state?.first_attempt_at ?? input.now.toISOString(),
  };
  // Estado de outro vídeo (Short trocado): vale o do vídeo atual, do zero.
  const state = input.state && input.state.video_id === videoId ? input.state : null;
  if (state && state.outcome !== "pending") {
    if (!state.notice_delivered) return { kind: "notify", state, job };
    const textNote = state.text_sha256 !== corteYoutubeCommentTextSha256(text) ? "; o texto do corte.json mudou depois, e não sai um 2º comentário" : "";
    return { kind: "skip", reason: `comentário já resolvido (${state.outcome}${state.comment_id ? ` ${state.comment_id}` : ""})${textNote}` };
  }
  if (nowMs < corteAtMs) return { kind: "skip", reason: "antes do horário do corte" };
  if (!state && nowMs - baseMs > CORTE_YT_COMMENT_HORIZON_MS) return { kind: "skip", reason: `passou do horizonte de ${CORTE_YT_COMMENT_HORIZON_MS / 3_600_000} h sem tentativa` };
  return { kind: "attempt", job, previous: state };
}

/** Pure: o estado depois de uma tentativa, e o aviso a entregar (`null` = ainda esperando). */
export function nextCorteYoutubeCommentState(
  previous: CorteYoutubeCommentState | null,
  job: YouTubeCommentJob,
  attempt: CommentAttempt,
  now: Date,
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
    return { state, notice: youtubeCommentNotice(job, { outcome: attempt.kind, commentId: attempt.commentId, attempts }) };
  }
  const expired = now.getTime() >= Date.parse(job.deadline);
  if (attempt.kind === "fatal" || expired) {
    const reason = attempt.kind === "fatal" ? attempt.reason : `${attempt.reason} (janela de ${CORTE_YT_COMMENT_WINDOW_MS / 3_600_000} h depois do horário esgotada)`;
    const state: CorteYoutubeCommentState = { ...base, outcome: "failed", last_reason: reason };
    return { state, notice: youtubeCommentNotice(job, { outcome: "failed", reason, attempts }) };
  }
  return { state: { ...base, outcome: "pending", last_reason: attempt.reason }, notice: null };
}

/** I/O do passo, injetável nos testes. */
export interface CorteYoutubeCommentDeps {
  now: () => Date;
  /** Uma tentativa (`attemptYouTubeComment` com as credenciais do `.env`); nunca lança. */
  attempt: (videoId: string, text: string) => Promise<CommentAttempt>;
  /** Entrega o aviso (`deliverYouTubeCommentNotice`); `true` = chegou ao editor (e-mail ou alarme). */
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
 * registra se o aviso chegou. Estado ilegível lança (o timer alarma `crash`).
 */
export async function runCorteYoutubeCommentStep(
  dir: string,
  spec: CorteSpec,
  entries: readonly ShortPublishedEntry[],
  deps: CorteYoutubeCommentDeps,
  log: (line: string) => void = () => {},
): Promise<CorteYoutubeCommentStepResult> {
  const statePath = join(dir, CORTE_YT_COMMENT_STATE_FILE);
  const state = existsSync(statePath) ? parseCorteYoutubeCommentState(readFileSync(statePath, "utf8"), statePath) : null;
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
      ? youtubeCommentNotice(decision.job, { outcome: "failed", reason: decision.state.last_reason ?? "?", attempts: decision.state.attempts })
      : youtubeCommentNotice(decision.job, { outcome: decision.state.outcome as "posted" | "already", commentId: decision.state.comment_id, attempts: decision.state.attempts });
  } else {
    const attempt = await deps.attempt(decision.job.video_id, decision.job.text);
    const r = nextCorteYoutubeCommentState(decision.previous, decision.job, attempt, deps.now());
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
