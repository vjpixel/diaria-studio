/**
 * scripts/lib/diaria/youtube-pin-comment.ts (#15549)
 *
 * Fixar o comentário da série ("link nos comentários") sem o editor. A
 * YouTube Data API posta o comentário (`youtube-comment.ts`, timer do `300`)
 * mas não tem endpoint para FIXAR. Decisão do editor (13/12/2026, opção a da
 * #15549): o `300` não manda mais o e-mail "fixe o comentário"; ele deixa um
 * PEDIDO por vídeo numa fila em `data/` (sincroniza pelo Google Drive), e uma
 * task local do app Claude desktop no Neo (`diaria-youtube-fixar-comentario`,
 * `DESKTOP_SCHEDULED_TASKS`) fixa pelo YouTube Studio no Chrome logado. O
 * e-mail ao editor só sai quando a fixação FALHA, com o motivo.
 *
 * Fila: `data/youtube-pin-queue/{video_id}.json`, um arquivo por vídeo.
 *   - O `300` só CRIA o arquivo (`enqueueYouTubePinRequest`, nunca reescreve
 *     um pedido existente) e só LÊ depois (rede de segurança de
 *     `staleYouTubePinRequests`, no timer de hora em hora dos cortes).
 *   - O Neo é o único que ATUALIZA o arquivo (`nextYouTubePinRequest`): com
 *     um escritor por fase, o bisync do Drive não gera cópia de conflito.
 *
 * Verificação (#573): o clique no Studio não conta sozinho. Depois dele, o
 * `--record pinned` relê `commentThreads.list` com `order=relevance` — o
 * comentário fixado vem primeiro — e só marca `pinned` se o primeiro for o
 * nosso (`classifyYouTubePin`). A ordem é condição necessária, não
 * suficiente (sem fixado, o nosso pode estar em 1º por relevância): por isso
 * o roteiro do Neo também relê o selo "Fixado" na página.
 *
 * Idempotência: pedido resolvido (`pinned`/`skipped`/`failed`) não volta à
 * fila; outro comentário DO CANAL em 1º lugar é tratado como fixado de
 * propósito (`other-channel-on-top`) e o pedido sai `skipped`, sem clique e
 * sem e-mail — nunca troca o fixado.
 *
 * Tudo que fala com rede/disco entra por parâmetro (testes sem rede).
 */

import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "../atomic-write.ts";
import {
  YOUTUBE_API_BASE,
  YouTubeUploadError,
  explainYouTubeUploadError,
  isTransientYouTubeHttpError,
  refreshYouTubeAccessToken,
  type YouTubeUploadDeps,
} from "./youtube-upload.ts";

/** Fila de pedidos, relativa à raiz do repo (dentro de `data/`, sincronizada pelo Drive). */
export const YT_PIN_QUEUE_REL_DIR = "data/youtube-pin-queue";
/** Tentativas de clique no Neo antes de desistir e mandar o e-mail de falha. */
export const YT_PIN_MAX_ATTEMPTS = 3;
/** Depois disto, contado do pedido, o Neo desiste e manda o e-mail de falha. */
export const YT_PIN_GIVE_UP_MS = 24 * 3_600_000;
/**
 * Rede de segurança no `300`: pedido ainda `pending` passado isto (o Neo não
 * rodou nem desistiu: desligado, app fechado) vira alarme `urgente`. Maior que
 * o `YT_PIN_GIVE_UP_MS` + a folga da replicação do Drive, para não disputar
 * com a desistência do próprio Neo.
 */
export const YT_PIN_STALE_ALARM_MS = 30 * 3_600_000;
/** Pedido mais velho que isto não é mais olhado pela rede de segurança (alarme já saiu dentro da janela). */
export const YT_PIN_STALE_HORIZON_MS = 7 * 24 * 3_600_000;
/** Fingerprints já alarmados pela rede de segurança; arquivo só do `300` (escritor único), fora do padrão `{id}.json`. */
export const YT_PIN_STALE_ALARMED_FILE = "_300-stale-alarmed.json";
/** Teto da lista acima (os mais antigos saem; o horizonte de 7 dias já os tirou do alarme). */
export const YT_PIN_STALE_ALARMED_MAX = 500;

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

/** O que o `300` sabe ao postar o comentário: o bastante para o Neo achar e conferir. */
export interface YouTubePinTarget {
  video_id: string;
  /** Id do comentário devolvido pelo `commentThreads.insert`/list; `null` quando a API não devolveu. */
  comment_id: string | null;
  text: string;
  /** Quem pediu (`youtube-post-comment`, `corte:{slug}`): só para o log e o e-mail. */
  source: string;
}

export type YouTubePinStatus = "pending" | "pinned" | "skipped" | "failed";

export interface YouTubePinRequest extends YouTubePinTarget {
  version: 1;
  requested_at: string;
  status: YouTubePinStatus;
  /** Tentativas de clique registradas pelo Neo. */
  attempts: number;
  last_reason?: string;
  resolved_at?: string;
  /** Só em `failed`: o e-mail de falha chegou ao editor. */
  failure_notice_delivered?: boolean;
}

/** Pure: nome do arquivo do pedido. */
export function youtubePinRequestFileName(videoId: string): string {
  return `${videoId}.json`;
}

/** Pure: o pedido novo. */
export function buildYouTubePinRequest(target: YouTubePinTarget, now: Date): YouTubePinRequest {
  return {
    version: 1,
    video_id: target.video_id,
    comment_id: target.comment_id && target.comment_id !== "?" ? target.comment_id : null,
    text: target.text,
    source: target.source,
    requested_at: now.toISOString(),
    status: "pending",
    attempts: 0,
  };
}

/** Pure: lê um pedido; ilegível ou inválido lança (nunca vira "nada a fixar"). */
export function parseYouTubePinRequest(raw: string, path: string): YouTubePinRequest {
  let d: Record<string, unknown>;
  try {
    d = JSON.parse(raw) as Record<string, unknown>;
  } catch (e) {
    throw new Error(`${path} ilegível: ${(e as Error).message}`);
  }
  const problems: string[] = [];
  if (d?.["version"] !== 1) problems.push("version precisa ser 1");
  if (typeof d?.["video_id"] !== "string" || !VIDEO_ID_RE.test(d["video_id"] as string)) problems.push("video_id inválido");
  if (d?.["comment_id"] !== null && typeof d?.["comment_id"] !== "string") problems.push("comment_id precisa ser texto ou null");
  if (typeof d?.["text"] !== "string" || !(d["text"] as string).trim()) problems.push("text vazio");
  if (typeof d?.["source"] !== "string") problems.push("source ausente");
  if (typeof d?.["requested_at"] !== "string" || Number.isNaN(Date.parse(d["requested_at"] as string))) problems.push("requested_at precisa ser data ISO");
  if (!["pending", "pinned", "skipped", "failed"].includes(d?.["status"] as string)) problems.push("status inválido");
  if (typeof d?.["attempts"] !== "number") problems.push("attempts ausente");
  if (problems.length) throw new Error(`${path} inválido: ${problems.join("; ")}`);
  return d as unknown as YouTubePinRequest;
}

export type EnqueueYouTubePinResult = { ok: true; action: "created" | "exists"; path: string } | { ok: false; error: string };

/**
 * Cria o pedido na fila (`queueDir` = `{repo}/data/youtube-pin-queue`). Nunca
 * reescreve um pedido existente do mesmo vídeo (o Neo é quem o atualiza):
 * devolve `exists`. Exige o `data/` (pai da fila) já presente: sem ele, a
 * escrita criaria um `data/` local que não sincroniza, e o pedido sumiria.
 * Nunca lança: o chamador manda o e-mail de fallback com o `error`.
 */
export function enqueueYouTubePinRequest(queueDir: string, target: YouTubePinTarget, now: Date): EnqueueYouTubePinResult {
  if (!VIDEO_ID_RE.test(target.video_id)) return { ok: false, error: `video_id inválido para a fila de fixação: ${JSON.stringify(target.video_id)}` };
  const dataDir = dirname(queueDir);
  if (!existsSync(dataDir)) return { ok: false, error: `${dataDir} não existe nesta máquina (data/ não montado): o pedido não chegaria ao Neo` };
  const path = join(queueDir, youtubePinRequestFileName(target.video_id));
  try {
    if (existsSync(path)) {
      parseYouTubePinRequest(readFileSync(path, "utf8"), path);
      return { ok: true, action: "exists", path };
    }
    mkdirSync(queueDir, { recursive: true });
    writeFileAtomic(path, JSON.stringify(buildYouTubePinRequest(target, now), null, 2) + "\n");
    return { ok: true, action: "created", path };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** Lê a fila inteira: pedidos válidos e os arquivos que não deu para ler (nunca some em silêncio). */
export function readYouTubePinQueue(queueDir: string): { requests: YouTubePinRequest[]; errors: string[] } {
  if (!existsSync(queueDir)) return { requests: [], errors: [] };
  const requests: YouTubePinRequest[] = [];
  const errors: string[] = [];
  for (const name of readdirSync(queueDir).sort()) {
    // Só `{id}.json`: cópia de conflito do Drive (`x (1).json`) e temporário do write atômico ficam de fora.
    if (!/^[A-Za-z0-9_-]{11}\.json$/.test(name)) continue;
    const path = join(queueDir, name);
    try {
      requests.push(parseYouTubePinRequest(readFileSync(path, "utf8"), path));
    } catch (e) {
      errors.push(e instanceof Error ? e.message : String(e));
    }
  }
  return { requests, errors };
}

/** Grava o pedido atualizado (só o Neo chama). */
export function writeYouTubePinRequest(queueDir: string, request: YouTubePinRequest): void {
  mkdirSync(queueDir, { recursive: true });
  writeFileAtomic(join(queueDir, youtubePinRequestFileName(request.video_id)), JSON.stringify(request, null, 2) + "\n");
}

// ---------------------------------------------------------------------------
// Verificação pela API (`commentThreads.list`, `order=relevance`)
// ---------------------------------------------------------------------------

export interface PinThreadItem {
  id?: string;
  snippet?: { topLevelComment?: { id?: string; snippet?: { textOriginal?: string; authorChannelId?: { value?: string } } } };
}

export type YouTubePinCheck =
  /** O nosso é o 1º por relevância: coerente com fixado (confirmar o selo na página). */
  | { kind: "ours-on-top"; commentId: string }
  /** Outro comentário DO CANAL em 1º: fixado de propósito, não mexer. */
  | { kind: "other-channel-on-top"; commentId: string; ours: string }
  /** O nosso está no vídeo, mas não em 1º: não fixado. */
  | { kind: "not-on-top"; commentId: string; topCommentId: string | null }
  /** O nosso não aparece na lista (apagado, ou a API ainda não o mostra). */
  | { kind: "missing" };

const norm = (s: string) => s.replace(/\r\n/g, "\n").trim();

function threadIds(it: PinThreadItem): string[] {
  return [it.id, it.snippet?.topLevelComment?.id].filter((x): x is string => typeof x === "string" && x.length > 0);
}

/** Pure: onde está o nosso comentário na lista por relevância. */
export function classifyYouTubePin(
  items: readonly PinThreadItem[],
  input: { channelId: string; commentId: string | null; text: string },
): YouTubePinCheck {
  const isOurs = (it: PinThreadItem): boolean => {
    if (input.commentId && threadIds(it).includes(input.commentId)) return true;
    const top = it.snippet?.topLevelComment?.snippet;
    return top?.authorChannelId?.value === input.channelId && norm(top?.textOriginal ?? "") === norm(input.text);
  };
  const ours = items.find(isOurs);
  if (!ours) return { kind: "missing" };
  const oursId = threadIds(ours)[0] ?? "?";
  const first = items[0];
  if (first === ours) return { kind: "ours-on-top", commentId: oursId };
  const firstId = first ? (threadIds(first)[0] ?? null) : null;
  if (first?.snippet?.topLevelComment?.snippet?.authorChannelId?.value === input.channelId) {
    return { kind: "other-channel-on-top", commentId: firstId ?? "?", ours: oursId };
  }
  return { kind: "not-on-top", commentId: oursId, topCommentId: firstId };
}

export type YouTubePinCheckRead = { ok: true; check: YouTubePinCheck } | { ok: false; error: string; permanent: boolean };

/**
 * Lê os comentários do vídeo por relevância (o fixado vem primeiro) e
 * classifica o nosso. Nunca lança: rede/5xx/quota = `permanent: false`
 * (tenta na próxima execução), credencial recusada/vídeo sem comentários = `true`.
 */
export async function readYouTubePinCheck(
  deps: Pick<YouTubeUploadDeps, "fetch" | "now">,
  creds: { clientId: string; clientSecret: string; refreshToken: string },
  channelId: string,
  request: Pick<YouTubePinRequest, "video_id" | "comment_id" | "text">,
): Promise<YouTubePinCheckRead> {
  let token: string;
  try {
    token = await refreshYouTubeAccessToken(deps, { ...creds, channelId });
  } catch (e) {
    const transient = e instanceof YouTubeUploadError ? e.transient : false;
    return { ok: false, error: e instanceof Error ? e.message : String(e), permanent: !transient };
  }
  const url = `${YOUTUBE_API_BASE}/commentThreads?part=snippet&videoId=${encodeURIComponent(request.video_id)}&maxResults=50&order=relevance`;
  try {
    const res = await deps.fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) {
      const body = (await res.text().catch(() => "")).slice(0, 300);
      return { ok: false, error: `commentThreads.list: ${explainYouTubeUploadError(res.status, body, "reread")}`, permanent: !isTransientYouTubeHttpError(res.status, body) };
    }
    const json = (await res.json().catch(() => null)) as { items?: PinThreadItem[] } | null;
    if (!json || !Array.isArray(json.items)) return { ok: false, error: "commentThreads.list devolveu corpo sem items", permanent: false };
    return { ok: true, check: classifyYouTubePin(json.items, { channelId, commentId: request.comment_id, text: request.text }) };
  } catch (e) {
    return { ok: false, error: `sem rede para listar os comentários: ${e instanceof Error ? e.message : String(e)}`, permanent: false };
  }
}

// ---------------------------------------------------------------------------
// Plano do Neo
// ---------------------------------------------------------------------------

export type YouTubePinAction =
  /** Abrir o Studio e fixar (o roteiro confere o selo antes de clicar). */
  | "pin"
  /** Pedido resolvido: nada a fazer. */
  | "done"
  /** Outro comentário do canal fixado de propósito: registrar `skipped`, sem clique. */
  | "skip-other-pinned"
  /** Sem leitura da API agora (rede/5xx): tenta na próxima execução. */
  | "wait"
  /** Desistir: registrar `failed --final` (manda o e-mail com o motivo). */
  | "give-up";

export interface YouTubePinPlanItem {
  video_id: string;
  comment_id: string | null;
  action: YouTubePinAction;
  reason: string;
  /** Lista de Shorts/vídeos do canal certo no Studio (o roteiro abre por ela). */
  studio_url: string;
  watch_url: string;
}

/** Pure: o que o Neo faz com um pedido. `check` = `null` quando a API não respondeu. */
export function decideYouTubePin(input: {
  request: YouTubePinRequest;
  check: YouTubePinCheck | null;
  checkError?: string;
  /** `true` = erro da API que não melhora (credencial recusada, quota): desistir já. */
  checkErrorPermanent?: boolean;
  now: Date;
  channelId: string;
}): YouTubePinPlanItem {
  const r = input.request;
  const base = {
    video_id: r.video_id,
    comment_id: r.comment_id,
    studio_url: `https://studio.youtube.com/video/${r.video_id}/comments`,
    watch_url: `https://www.youtube.com/watch?v=${r.video_id}`,
  };
  if (r.status !== "pending") return { ...base, action: "done", reason: `pedido já resolvido (${r.status}${r.last_reason ? `: ${r.last_reason}` : ""})` };
  const age = input.now.getTime() - Date.parse(r.requested_at);
  if (r.attempts >= YT_PIN_MAX_ATTEMPTS) return { ...base, action: "give-up", reason: `${r.attempts} tentativa(s) sem fixar (última: ${r.last_reason ?? "?"})` };
  if (age > YT_PIN_GIVE_UP_MS) {
    return { ...base, action: "give-up", reason: `${Math.round(age / 3_600_000)} h desde o pedido sem fixar${r.last_reason ? ` (última: ${r.last_reason})` : ""}` };
  }
  if (!input.check) {
    const why = input.checkError ?? "API sem resposta";
    return input.checkErrorPermanent ? { ...base, action: "give-up", reason: `leitura dos comentários pela API falhou: ${why}` } : { ...base, action: "wait", reason: why };
  }
  switch (input.check.kind) {
    case "missing":
      return { ...base, action: "give-up", reason: `o comentário${r.comment_id ? ` ${r.comment_id}` : ""} não aparece em ${base.watch_url} (apagado, ou retido pelo YouTube)` };
    case "other-channel-on-top":
      return { ...base, action: "skip-other-pinned", reason: `outro comentário do canal (${input.check.commentId}) está em 1º: tratado como fixado de propósito, o nosso (${input.check.ours}) fica como está` };
    case "ours-on-top":
      return { ...base, comment_id: r.comment_id ?? input.check.commentId, action: "pin", reason: "o nosso já está em 1º por relevância: conferir o selo \"Fixado\" no Studio antes de clicar" };
    case "not-on-top":
      return { ...base, comment_id: r.comment_id ?? input.check.commentId, action: "pin", reason: `o nosso (${input.check.commentId}) não está em 1º${input.check.topCommentId ? ` (1º: ${input.check.topCommentId})` : ""}` };
  }
}

// ---------------------------------------------------------------------------
// Registro do resultado (Neo) e e-mail de falha
// ---------------------------------------------------------------------------

export type YouTubePinOutcome =
  | { kind: "pinned" }
  | { kind: "skipped"; reason: string }
  /** `final`: desistir já (o plano disse `give-up`, ou o Chrome/conta não deixam tentar de novo). */
  | { kind: "failed"; reason: string; final?: boolean };

export interface YouTubePinFailureNotice {
  subject: string;
  body: string;
}

/** Pure: o e-mail de falha (o único que o editor recebe neste fluxo). */
export function youtubePinFailureNotice(r: Pick<YouTubePinRequest, "video_id" | "comment_id" | "text" | "source" | "attempts">, reason: string): YouTubePinFailureNotice {
  const url = `https://www.youtube.com/watch?v=${r.video_id}`;
  return {
    subject: `Fixar o comentário do YouTube FALHOU: ${r.video_id}`,
    body:
      `A task do Neo (diaria-youtube-fixar-comentario, #15549) não conseguiu fixar o comentário${r.comment_id ? ` ${r.comment_id}` : ""} em ${url}` +
      ` depois de ${r.attempts} tentativa(s).\n\nMotivo: ${reason}\n\n` +
      `Fixe à mão (app do YouTube: ⋮ do comentário → Fixar; ou YouTube Studio → Comentários). Pedido: ${r.source}.\n\nTexto do comentário:\n\n${r.text}`,
  };
}

/** Pure: o pedido depois do resultado do Neo, e o e-mail a mandar (`null` = nenhum). */
export function nextYouTubePinRequest(request: YouTubePinRequest, outcome: YouTubePinOutcome, now: Date): { request: YouTubePinRequest; notice: YouTubePinFailureNotice | null } {
  const at = now.toISOString();
  if (outcome.kind === "pinned") {
    const { last_reason: _drop, ...rest } = request;
    return { request: { ...rest, status: "pinned", resolved_at: at }, notice: null };
  }
  if (outcome.kind === "skipped") return { request: { ...request, status: "skipped", last_reason: outcome.reason, resolved_at: at }, notice: null };
  const attempts = request.attempts + 1;
  const expired = now.getTime() - Date.parse(request.requested_at) > YT_PIN_GIVE_UP_MS;
  if (outcome.final || attempts >= YT_PIN_MAX_ATTEMPTS || expired) {
    const next: YouTubePinRequest = { ...request, attempts, status: "failed", last_reason: outcome.reason, resolved_at: at, failure_notice_delivered: false };
    return { request: next, notice: youtubePinFailureNotice(next, outcome.reason) };
  }
  return { request: { ...request, attempts, last_reason: outcome.reason }, notice: null };
}

// ---------------------------------------------------------------------------
// Rede de segurança no `300` (timer de hora em hora dos cortes)
// ---------------------------------------------------------------------------

export interface YouTubePinStaleFinding {
  video_id: string;
  fingerprint: string;
  subject: string;
  body: string;
}

/**
 * Pure: pedidos que o Neo não resolveu nem avisou — `pending` passado
 * `YT_PIN_STALE_ALARM_MS` (a task do Neo não rodou), ou `failed` cujo e-mail
 * de falha não saiu. Dentro de `YT_PIN_STALE_HORIZON_MS`; o dedup é o
 * fingerprint do alarme (issue já aberta não reenvia e-mail).
 */
export function staleYouTubePinRequests(requests: readonly YouTubePinRequest[], now: Date): YouTubePinStaleFinding[] {
  const out: YouTubePinStaleFinding[] = [];
  for (const r of requests) {
    const age = now.getTime() - Date.parse(r.requested_at);
    if (Number.isNaN(age) || age > YT_PIN_STALE_HORIZON_MS) continue;
    const url = `https://www.youtube.com/watch?v=${r.video_id}`;
    if (r.status === "pending" && age > YT_PIN_STALE_ALARM_MS) {
      out.push({
        video_id: r.video_id,
        fingerprint: `${r.video_id}:pin-stale`,
        subject: `Comentário do YouTube sem fixar há ${Math.round(age / 3_600_000)} h: ${r.video_id}`,
        body:
          `O pedido de fixação de ${url} (${r.source}) está pendente desde ${r.requested_at} e a task do Neo (diaria-youtube-fixar-comentario, #15549) não o resolveu: ` +
          `o Neo pode estar desligado ou o app Claude fechado. Fixe à mão (app do YouTube: ⋮ do comentário → Fixar) e confira a task no Neo.\n\nTexto do comentário:\n\n${r.text}`,
      });
    } else if (r.status === "failed" && r.failure_notice_delivered === false) {
      out.push({
        video_id: r.video_id,
        fingerprint: `${r.video_id}:pin-failed`,
        subject: `Fixar o comentário do YouTube FALHOU: ${r.video_id}`,
        body: `${youtubePinFailureNotice(r, r.last_reason ?? "?").body}\n\n(O e-mail do Neo com este aviso não saiu; o timer do 300 abriu este alarme.)`,
      });
    }
  }
  return out;
}

/** Pure: lê a lista de fingerprints já alarmados (`null` = arquivo ausente). Ilegível lança. */
export function parseYouTubePinStaleAlarmed(raw: string | null): string[] {
  if (raw === null) return [];
  const d = JSON.parse(raw) as { version?: unknown; fingerprints?: unknown };
  if (d?.version !== 1 || !Array.isArray(d.fingerprints) || !d.fingerprints.every((f) => typeof f === "string")) {
    throw new Error("formato inválido (esperado { version: 1, fingerprints: string[] })");
  }
  return d.fingerprints as string[];
}

/** Pure: a lista nova, com os entregues agora no fim e o teto aplicado. */
export function nextYouTubePinStaleAlarmed(previous: readonly string[], delivered: readonly string[]): string {
  const merged = [...previous.filter((f) => !delivered.includes(f)), ...delivered].slice(-YT_PIN_STALE_ALARMED_MAX);
  return JSON.stringify({ version: 1, fingerprints: merged }, null, 2) + "\n";
}
