import { GRAPH_SERVER_ERROR_CODES, isGraphTransientError, type GraphErrorBody, type InstagramCreds, type PreparedCarousel } from "./dispatch";
import { FETCH_TIMEOUT_MS, type CarouselMediaItem, type QueueEntry } from "./index";

/**
 * #16511 — montagem ANTECIPADA do carrossel com vídeo do Instagram.
 *
 * O Instagram leva de 50 s a mais de 2 min para processar os vídeos e montar o
 * container pai, e o disparo tem teto de tempo (#14219). Em 23/12/2026 o teto
 * estourou e o post saiu parado. O container vale 24 h
 * (developers.facebook.com/docs/instagram-platform/content-publishing/), então
 * o alarm do DO o monta em passos curtos ANTES do horário e, na hora, só publica.
 */
export const CAROUSEL_PREP_LEAD_MS = 10 * 60_000;
/** Depois do horário: quanto o post ainda espera a montagem antes de seguir o caminho sem ela. */
export const CAROUSEL_PREP_GRACE_MS = 6 * 60_000;
/**
 * Intervalo entre os passos. Cada passo consulta no máximo os arquivos que ainda
 * faltam, um a um, e para no primeiro pendente. Consultar os 9 a cada 5 s
 * estourou o limite de chamadas do app (erro 4 da Graph, medido em 23/12/2026).
 */
export function prepStepMs(prep: CarouselPrep, now: number): number {
  const early = now < prep.fire_at - 2 * 60_000;
  if (prep.blocked) return early ? 60_000 : 30_000;
  return early ? 30_000 : 15_000;
}
export const CAROUSEL_PREP_MAX_ATTEMPTS = 3;

export interface CarouselPrep {
  /** Troca a cada conteúdo novo: um passo em andamento não grava por cima do conteúdo atual. */
  token: string;
  fire_at: number;
  attempts: number;
  /** Ids na ordem dos slides; `null` = ainda não criado. */
  children?: Array<string | null>;
  /** Quantos dos primeiros `children` já estão FINISHED. */
  children_done?: number;
  parent?: string;
  /** `parent` está FINISHED. */
  ready?: boolean;
  /** O último passo foi recusado por algo que passa sozinho (limite de chamadas, 5xx, rede). */
  blocked?: boolean;
  /** Disparos iniciados sem desfecho registrado; zera quando o claim é liberado. */
  firings?: number;
  /** Tentativas esgotadas: o disparo segue sem container pronto. */
  gave_up?: boolean;
  last_error?: string;
}

export function needsCarouselPrep(entry: QueueEntry): boolean {
  return entry.channel === "instagram" && entry.media_type === undefined
    && (entry.carousel_media?.length ?? 0) > 1 && entry.carousel_media!.some((m) => m.type === "video");
}

export function newCarouselPrep(fireAt: number): CarouselPrep {
  return { token: crypto.randomUUID(), fire_at: fireAt, attempts: 0 };
}

export const prepSettled = (p: CarouselPrep) => p.ready === true || p.gave_up === true;

/** Falha que passa sozinha: não gasta tentativa nem descarta o que já foi criado. */
class TransientError extends Error {}

const isTransient = (status: number, error?: GraphErrorBody) =>
  status >= 500 || status === 429 || GRAPH_SERVER_ERROR_CODES.has(error?.code ?? NaN) || isGraphTransientError(error);

async function graph(url: string, init: RequestInit): Promise<{ id?: string; status_code?: string }> {
  let res: Response;
  let text: string;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    text = await res.text();
  } catch (e) {
    throw new TransientError(`rede: ${(e as Error).message}`);
  }
  let data: { id?: string; status_code?: string; error?: GraphErrorBody } | null = null;
  try { data = JSON.parse(text); } catch { /* corpo ilegível: cai no erro abaixo */ }
  if (res.ok && data && !data.error) return data;
  const reason = `HTTP ${res.status}: ${data?.error?.message ?? text.slice(0, 200)}`;
  if (isTransient(res.status, data?.error)) throw new TransientError(reason);
  throw new Error(reason);
}

async function createContainer(creds: InstagramCreds, params: Record<string, string>): Promise<string> {
  const data = await graph(`https://graph.facebook.com/${creds.apiVersion}/${creds.igUserId}/media`, {
    method: "POST",
    body: new URLSearchParams({ ...params, access_token: creds.accessToken }),
  });
  if (!data.id) throw new Error("criação do container sem id");
  return data.id;
}

/** Criações em paralelo (o Worker abre até 6 conexões por vez). */
const CREATE_BATCH = 5;

/** Um passo da montagem. Nunca publica e nunca lança: recusa definitiva volta ao
 * começo, até `CAROUSEL_PREP_MAX_ATTEMPTS`; falha passageira repete o passo. */
export async function advanceCarouselPrep(
  prep: CarouselPrep, media: CarouselMediaItem[], caption: string, creds: InstagramCreds,
): Promise<CarouselPrep> {
  const { blocked: _blocked, ...current } = prep;
  const next: CarouselPrep = { ...current };
  const finished = async (id: string): Promise<boolean> => {
    const { status_code: status } = await graph(`https://graph.facebook.com/${creds.apiVersion}/${id}?fields=status_code`, {
      headers: { Authorization: `Bearer ${creds.accessToken}` },
    }).catch((e: Error) => {
      // Só o status do container condena o vídeo; consulta recusada, não (a Meta
      // pode dizer "não existe" para um container recém-criado).
      throw new TransientError(e.message);
    });
    if (status === "ERROR" || status === "EXPIRED") throw new Error(`container ${id}: ${status}`);
    return status === "FINISHED";
  };
  try {
    const children = [...(prep.children ?? media.map(() => null))];
    if (children.includes(null)) {
      const missing = children.flatMap((c, i) => (c === null ? [i] : []));
      for (let at = 0; at < missing.length; at += CREATE_BATCH) {
        const batch = missing.slice(at, at + CREATE_BATCH);
        const made = await Promise.allSettled(batch.map((i) => createContainer(creds, {
          ...(media[i].type === "video" ? { media_type: "VIDEO", video_url: media[i].url } : { image_url: media[i].url }),
          is_carousel_item: "true",
        })));
        made.forEach((m, k) => { if (m.status === "fulfilled") children[batch[k]] = m.value; });
        next.children = children;
        const failed = made.flatMap((m) => (m.status === "rejected" ? [m.reason as Error] : []));
        if (failed.length > 0) throw failed.find((e) => !(e instanceof TransientError)) ?? failed[0];
      }
      return next;
    }
    if (!prep.parent) {
      while ((next.children_done ?? 0) < children.length) {
        if (!(await finished(children[next.children_done ?? 0]!))) return next;
        next.children_done = (next.children_done ?? 0) + 1;
      }
      next.parent = await createContainer(creds, { media_type: "CAROUSEL", children: children.join(","), caption });
      return next;
    }
    if (await finished(prep.parent)) next.ready = true;
    return next;
  } catch (e) {
    const last_error = (e as Error).message;
    if (e instanceof TransientError) return { ...next, blocked: true, last_error };
    const attempts = prep.attempts + 1;
    return {
      token: prep.token, fire_at: prep.fire_at, attempts, last_error,
      ...(attempts >= CAROUSEL_PREP_MAX_ATTEMPTS && { gave_up: true }),
    };
  }
}

/** O que o disparo recebe da montagem, pronta ou não. */
export function preparedFrom(prep: CarouselPrep | undefined): PreparedCarousel | undefined {
  if (!prep) return undefined;
  return {
    ...(prep.parent && { id: prep.parent }),
    ...((prep.firings ?? 0) > 1 && { interrupted: true }),
    ...(prep.last_error && !prep.ready && { note: prep.last_error }),
  };
}
