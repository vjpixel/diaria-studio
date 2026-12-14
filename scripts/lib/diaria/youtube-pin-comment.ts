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
 * Verificação (#573), em duas metades: a API e a página. A API não expõe se
 * um comentário está fixado. O `--record pinned` relê `commentThreads.list`
 * com `order=relevance` (o fixado vem primeiro) e só aceita `pinned` com o
 * nosso em 1º (`classifyYouTubePin`), mas a ordem é condição necessária, não
 * suficiente: sem fixado, o nosso pode estar em 1º só por relevância. A outra
 * metade é o selo "Fixado" que o roteiro do Neo lê no Studio, registrado como
 * `--evidence` no pedido (`pin_evidence`) para auditoria; sem ela o
 * `--record pinned` recusa.
 *
 * Idempotência: pedido resolvido (`pinned`/`skipped`/`failed`) não volta à
 * fila. "Não troca o fixado" depende da checagem do selo no roteiro, não da
 * API: um comentário de espectador fixado só aparece como fixado no Studio
 * (pela API ele é só o 1º da lista, como seria por relevância). Por isso
 * outro comentário em 1º, do canal ou não, nunca encerra o pedido sozinho:
 * o plano manda abrir o Studio (`pin`), e o pedido só sai `skipped` se o
 * roteiro vir o selo "Fixado" no OUTRO comentário (`--evidence` obrigatória).
 *
 * Tudo que fala com rede/disco entra por parâmetro (testes sem rede).
 */

import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "../atomic-write.ts";
import type { DataSyncBackend } from "../exec-mode.ts";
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
/**
 * Comentário que ainda não aparece no `commentThreads.list` (propagação da
 * API, retenção para revisão) não é desistência enquanto o pedido tiver
 * menos que isto: o plano devolve `wait` (#15571). Passado, `give-up`.
 */
export const YT_PIN_MISSING_GRACE_MS = 6 * 3_600_000;
/** Teto de páginas de `commentThreads.list` por leitura (#15586): 1 unidade de quota cada. */
export const YT_PIN_MAX_PAGES = 5;
/** Custo em quota de uma página de `commentThreads.list` (#15586). */
export const YT_PIN_QUOTA_UNITS_PER_PAGE = 1;
/** Teto de unidades de quota gastas numa leitura (#15586). */
export const YT_PIN_MAX_QUOTA_UNITS = 5;
/**
 * `failed` com `failure_notice_delivered: false` só alarma no `300` depois
 * disto, contado do `resolved_at` (#15571). O CLI do Neo grava `failed` com
 * `false`, manda o e-mail e só então regrava `true`: o Drive pode levar o
 * estado intermediário ao `300`, e sem esta folga o alarme sairia em dobro.
 */
export const YT_PIN_FAILED_NOTICE_GRACE_MS = 3_600_000;
/** Pedido mais velho que isto não é mais olhado pela rede de segurança (alarme já saiu dentro da janela). */
export const YT_PIN_STALE_HORIZON_MS = 7 * 24 * 3_600_000;
/** Fingerprints já alarmados pela rede de segurança; arquivo só do `300` (escritor único), fora do padrão `{id}.json`. */
export const YT_PIN_STALE_ALARMED_FILE = "_300-stale-alarmed.json";
/** Teto da lista acima (os mais antigos saem; o horizonte de 7 dias já os tirou do alarme). */
export const YT_PIN_STALE_ALARMED_MAX = 500;
/**
 * Pedido ilegível só alarma na 2ª execução seguida em que segue ilegível:
 * um sync parcial do Drive (arquivo chegando pela metade) se resolve na
 * execução seguinte e não vira alarme. Ilegível persistente alarma.
 */
export const YT_PIN_UNREADABLE_RUNS_TO_ALARM = 2;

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
  /**
   * Em `pinned`/`skipped`: o que o roteiro leu no Studio (o texto do selo
   * "Fixado" e de qual comentário), para auditoria. A API não expõe o
   * fixado; esta é a metade da verificação que só a página dá.
   */
  pin_evidence?: string;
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
 * Pure: o pedido já gravado serve para o alvo novo? Devolve `null` (serve) ou
 * o motivo (o alvo novo não seria fixado por ninguém, e o chamador precisa do
 * e-mail "fixe à mão").
 *
 * - `pending`: serve se for do MESMO comentário (mesmo `comment_id` quando os
 *   dois têm um, e o mesmo texto).
 * - `pinned`/`skipped` (#15578): o caso já foi resolvido pelo Neo; re-passar o
 *   MESMO comentário (re-run do `youtube-post-comment.ts`, estado local
 *   apagado) serve, sem e-mail. Mesmo comentário = mesmo `comment_id` quando
 *   os dois têm um; sem id de um dos lados, o mesmo texto. `skipped` serve
 *   igual: o Neo viu o selo "Fixado" em OUTRO comentário e o pedido de novo
 *   daria o mesmo resultado.
 * - `failed`: nunca serve (o Neo desistiu; o novo não seria tentado).
 */
export function youtubePinExistingMismatch(existing: YouTubePinRequest, target: YouTubePinTarget): string | null {
  const newId = buildYouTubePinRequest(target, new Date(0)).comment_id;
  if (existing.status === "pinned" || existing.status === "skipped") {
    const same = existing.comment_id !== null && newId !== null ? existing.comment_id === newId : norm(existing.text) === norm(target.text);
    if (same) return null;
    return `já existe pedido de fixação para ${existing.video_id} com status ${existing.status} de outro comentário${existing.comment_id ? ` (${existing.comment_id})` : ""}: o pedido novo não seria atendido`;
  }
  if (existing.status !== "pending") {
    return `já existe pedido de fixação para ${existing.video_id} com status ${existing.status}${existing.last_reason ? ` (${existing.last_reason})` : ""}: o pedido novo não seria atendido`;
  }
  if (existing.comment_id !== null && newId !== null && existing.comment_id !== newId) {
    return `já existe pedido pendente para ${existing.video_id} de outro comentário (${existing.comment_id}, o novo é ${newId})`;
  }
  if (norm(existing.text) !== norm(target.text)) return `já existe pedido pendente para ${existing.video_id} com outro texto de comentário`;
  return null;
}

/**
 * Cria o pedido na fila (`queueDir` = `{repo}/data/youtube-pin-queue`). Nunca
 * reescreve um pedido existente do mesmo vídeo (o Neo é quem o atualiza):
 * pedido pendente, `pinned` ou `skipped` do mesmo comentário devolve
 * `exists` (#15578); `failed` ou de outro comentário devolve `ok: false` com
 * o motivo (`youtubePinExistingMismatch`),
 * sem tocar no arquivo. Exige o `data/` (pai da fila) já presente e o
 * backend de sync alcançável (`dataBackend`, de `detectDataSyncBackend`): sem
 * isso, a escrita criaria um `data/` local que não sincroniza, e o pedido
 * sumiria. Nunca lança: o chamador manda o e-mail de fallback com o `error`.
 */
export function enqueueYouTubePinRequest(
  queueDir: string,
  target: YouTubePinTarget,
  now: Date,
  opts: { dataBackend?: DataSyncBackend } = {},
): EnqueueYouTubePinResult {
  if (!VIDEO_ID_RE.test(target.video_id)) return { ok: false, error: `video_id inválido para a fila de fixação: ${JSON.stringify(target.video_id)}` };
  const dataDir = dirname(queueDir);
  if (opts.dataBackend === "gdrive-unreachable") return { ok: false, error: `${dataDir} aponta para o Google Drive, que está inacessível nesta máquina: o pedido não chegaria ao Neo` };
  if (!existsSync(dataDir)) return { ok: false, error: `${dataDir} não existe nesta máquina (data/ não montado): o pedido não chegaria ao Neo` };
  const path = join(queueDir, youtubePinRequestFileName(target.video_id));
  try {
    if (existsSync(path)) {
      const existing = parseYouTubePinRequest(readFileSync(path, "utf8"), path);
      const mismatch = youtubePinExistingMismatch(existing, target);
      if (mismatch) return { ok: false, error: mismatch };
      return { ok: true, action: "exists", path };
    }
    mkdirSync(queueDir, { recursive: true });
    writeFileAtomic(path, JSON.stringify(buildYouTubePinRequest(target, now), null, 2) + "\n");
    return { ok: true, action: "created", path };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export interface YouTubePinQueueRead {
  requests: YouTubePinRequest[];
  /** Uma mensagem por arquivo que não deu para ler. */
  errors: string[];
  /** Os nomes desses arquivos, na mesma ordem de `errors` (chave estável do alarme). */
  unreadable: string[];
}

/**
 * Pure: a linha de log do pedido na fila; `exists` não diz "gravado" (o pedido
 * já estava lá) nem "pendente" (desde o #15578 `exists` cobre também o pedido
 * já resolvido `pinned`/`skipped` do mesmo comentário).
 */
export function youtubePinQueueLogLine(action: "created" | "exists"): string {
  return action === "created"
    ? `[ok] pedido de fixação gravado em ${YT_PIN_QUEUE_REL_DIR}/ (a task do Neo fixa, #15549)`
    : `[ok] pedido de fixação do mesmo comentário já existia em ${YT_PIN_QUEUE_REL_DIR}/ (arquivo intacto: pendente, a task do Neo fixa; já resolvido, nada a refazer; #15549, #15578)`;
}

/** Lê a fila inteira: pedidos válidos e os arquivos que não deu para ler (nunca some em silêncio). */
export function readYouTubePinQueue(queueDir: string): YouTubePinQueueRead {
  if (!existsSync(queueDir)) return { requests: [], errors: [], unreadable: [] };
  const requests: YouTubePinRequest[] = [];
  const errors: string[] = [];
  const unreadable: string[] = [];
  for (const name of readdirSync(queueDir).sort()) {
    // Só `{id}.json`: cópia de conflito do Drive (`x (1).json`) e temporário do write atômico ficam de fora.
    if (!/^[A-Za-z0-9_-]{11}\.json$/.test(name)) continue;
    const path = join(queueDir, name);
    try {
      requests.push(parseYouTubePinRequest(readFileSync(path, "utf8"), path));
    } catch (e) {
      errors.push(e instanceof Error ? e.message : String(e));
      unreadable.push(name);
    }
  }
  return { requests, errors, unreadable };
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
  /**
   * Outro comentário DO CANAL em 1º: pode estar fixado de propósito, ou só
   * ser o mais relevante. A API não diz qual: o roteiro confere o selo no Studio.
   */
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
 * (tenta na próxima execução), credencial recusada/vídeo sem comentários = `true`. `quotaExceeded` é transitório
 * (`isTransientYouTubeHttpError`): espera até o teto de 24 h. Pagina até
 * `YT_PIN_MAX_PAGES` quando o nosso não está na 1ª página (#15586).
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
    // Exceção que não é `YouTubeUploadError` (bug, rede antes da classificação)
    // conta como transitória: o teto de 24 h do plano decide a desistência (#15571).
    const transient = e instanceof YouTubeUploadError ? e.transient : true;
    return { ok: false, error: e instanceof Error ? e.message : String(e), permanent: !transient };
  }
  const baseUrl = `${YOUTUBE_API_BASE}/commentThreads?part=snippet&videoId=${encodeURIComponent(request.video_id)}&maxResults=50&order=relevance`;
  const classifyInput = { channelId, commentId: request.comment_id, text: request.text };
  try {
    // Pagina só se o nosso não achou na 1ª página (#15586): `ours-on-top` só exige a
    // 1ª; as seguintes distinguem `missing` de `not-on-top`. Teto de páginas/quota.
    const all: PinThreadItem[] = [];
    let pageToken: string | undefined;
    const maxPages = Math.min(YT_PIN_MAX_PAGES, Math.floor(YT_PIN_MAX_QUOTA_UNITS / YT_PIN_QUOTA_UNITS_PER_PAGE));
    for (let page = 0; page < maxPages; page++) {
      const url = pageToken ? `${baseUrl}&pageToken=${encodeURIComponent(pageToken)}` : baseUrl;
      const res = await deps.fetch(url, { headers: { Authorization: `Bearer ${token}` } });
      if (!res.ok) {
        const body = (await res.text().catch(() => "")).slice(0, 300);
        return { ok: false, error: `commentThreads.list: ${explainYouTubeUploadError(res.status, body, "reread")}`, permanent: !isTransientYouTubeHttpError(res.status, body) };
      }
      const json = (await res.json().catch(() => null)) as { items?: PinThreadItem[]; nextPageToken?: string } | null;
      if (!json || !Array.isArray(json.items)) return { ok: false, error: "commentThreads.list devolveu corpo sem items", permanent: false };
      all.push(...json.items);
      const check = classifyYouTubePin(all, classifyInput);
      if (check.kind !== "missing" || !json.nextPageToken) return { ok: true, check };
      pageToken = json.nextPageToken;
    }
    return { ok: true, check: classifyYouTubePin(all, classifyInput) };
  } catch (e) {
    return { ok: false, error: `sem rede para listar os comentários: ${e instanceof Error ? e.message : String(e)}`, permanent: false };
  }
}

// ---------------------------------------------------------------------------
// Plano do Neo
// ---------------------------------------------------------------------------

export type YouTubePinAction =
  /**
   * Abrir o Studio e fixar. O roteiro confere o selo antes de clicar: se o
   * nosso já tem o selo, só registra `pinned`; se OUTRO comentário tem o
   * selo, registra `skipped` com a evidência; sem selo nenhum, fixa o nosso.
   */
  | "pin"
  /** Pedido resolvido: nada a fazer. */
  | "done"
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
  /** `true` = erro da API que não melhora (credencial recusada, comentários desativados): desistir já. */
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
      // Recém-postado pode ainda não aparecer na lista (propagação/retenção): espera antes de desistir (#15571).
      if (age < YT_PIN_MISSING_GRACE_MS) {
        return { ...base, action: "wait", reason: `o comentário${r.comment_id ? ` ${r.comment_id}` : ""} ainda não aparece em ${base.watch_url} (pedido de ${Math.round(age / 3_600_000)} h; desiste com ${YT_PIN_MISSING_GRACE_MS / 3_600_000} h)` };
      }
      return { ...base, action: "give-up", reason: `o comentário${r.comment_id ? ` ${r.comment_id}` : ""} não aparece em ${base.watch_url} (apagado, ou retido pelo YouTube)` };
    case "other-channel-on-top":
      // A API não diz se o outro está fixado ou só é o mais relevante: só o selo no Studio decide.
      return {
        ...base,
        comment_id: r.comment_id ?? input.check.ours,
        action: "pin",
        reason: `outro comentário do canal (${input.check.commentId}) está em 1º: no Studio, se ELE tiver o selo "Fixado", registre skipped com --evidence; sem selo, fixe o nosso (${input.check.ours})`,
      };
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
  /** `evidence`: o selo "Fixado" lido no Studio (a API só confere a ordem). */
  | { kind: "pinned"; evidence: string }
  /** `evidence`: o selo "Fixado" lido no OUTRO comentário. */
  | { kind: "skipped"; reason: string; evidence: string }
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
    return { request: { ...rest, status: "pinned", resolved_at: at, pin_evidence: outcome.evidence }, notice: null };
  }
  if (outcome.kind === "skipped") {
    return { request: { ...request, status: "skipped", last_reason: outcome.reason, resolved_at: at, pin_evidence: outcome.evidence }, notice: null };
  }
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
 * Pure: o `failed` sem e-mail já passou da folga do `resolved_at`? Sem
 * `resolved_at` legível (pedido antigo ou editado à mão) conta como vencido:
 * na dúvida, alarma.
 */
function failedNoticeOverdue(r: YouTubePinRequest, now: Date): boolean {
  const resolved = r.resolved_at ? Date.parse(r.resolved_at) : Number.NaN;
  if (Number.isNaN(resolved)) return true;
  return now.getTime() - resolved > YT_PIN_FAILED_NOTICE_GRACE_MS;
}

/**
 * Pure: pedidos que o Neo não resolveu nem avisou — `pending` passado
 * `YT_PIN_STALE_ALARM_MS` (a task do Neo não rodou), ou `failed` cujo e-mail
 * de falha não saiu, com `resolved_at` mais velho que
 * `YT_PIN_FAILED_NOTICE_GRACE_MS` (o CLI regrava `true` logo depois do
 * e-mail; antes disso é o estado intermediário, #15571). Dentro de `YT_PIN_STALE_HORIZON_MS`; o dedup é o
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
    } else if (r.status === "failed" && r.failure_notice_delivered === false && failedNoticeOverdue(r, now)) {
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

/** Estado do `300` na fila: fingerprints já alarmados e os pedidos ilegíveis vistos na execução anterior. */
export interface YouTubePinStaleState {
  fingerprints: string[];
  /** Nomes de arquivo ilegíveis na execução anterior (`YT_PIN_UNREADABLE_RUNS_TO_ALARM`). */
  unreadable_seen: string[];
}

const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((f) => typeof f === "string");

/** Pure: lê o estado do `300` (`null` = arquivo ausente). Ilegível lança. */
export function parseYouTubePinStaleAlarmed(raw: string | null): YouTubePinStaleState {
  if (raw === null) return { fingerprints: [], unreadable_seen: [] };
  const d = JSON.parse(raw) as { version?: unknown; fingerprints?: unknown; unreadable_seen?: unknown };
  if (d?.version !== 1 || !isStringArray(d.fingerprints) || (d.unreadable_seen !== undefined && !isStringArray(d.unreadable_seen))) {
    throw new Error("formato inválido (esperado { version: 1, fingerprints: string[], unreadable_seen?: string[] })");
  }
  return { fingerprints: d.fingerprints, unreadable_seen: d.unreadable_seen ?? [] };
}

/** Pure: o estado novo, com os entregues agora no fim, o teto aplicado e os ilegíveis desta execução. */
export function nextYouTubePinStaleAlarmed(previous: YouTubePinStaleState, delivered: readonly string[], unreadableNow: readonly string[]): string {
  const merged = [...previous.fingerprints.filter((f) => !delivered.includes(f)), ...delivered].slice(-YT_PIN_STALE_ALARMED_MAX);
  return JSON.stringify({ version: 1, fingerprints: merged, unreadable_seen: [...unreadableNow] }, null, 2) + "\n";
}
