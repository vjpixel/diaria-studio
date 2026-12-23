import type { InstagramCreds } from "./dispatch";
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
/** Cada passo consulta no máximo os arquivos que ainda faltam, um a um, e para
 * no primeiro pendente. Consultar os 9 a cada 5 s estourou o limite de chamadas
 * do app (erro 4 da Graph, medido em 23/12/2026) e cegou a montagem. */
export const CAROUSEL_PREP_STEP_MS = 15_000;
export const CAROUSEL_PREP_MAX_ATTEMPTS = 3;

export interface CarouselPrep {
  /** Troca a cada conteúdo novo: um passo em andamento não grava por cima do conteúdo atual. */
  token: string;
  fire_at: number;
  attempts: number;
  children?: string[];
  /** Quantos dos primeiros `children` já estão FINISHED. */
  children_done?: number;
  parent?: string;
  /** `parent` está FINISHED. */
  ready?: boolean;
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

async function createContainer(creds: InstagramCreds, params: Record<string, string>): Promise<string> {
  const res = await fetch(`https://graph.facebook.com/${creds.apiVersion}/${creds.igUserId}/media`, {
    method: "POST",
    body: new URLSearchParams({ ...params, access_token: creds.accessToken }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  const text = await res.text();
  let data: { id?: string; error?: { message?: string } } = {};
  try { data = JSON.parse(text); } catch { /* cai no erro abaixo */ }
  if (!res.ok || !data?.id) throw new Error(`HTTP ${res.status}: ${data?.error?.message ?? text.slice(0, 200)}`);
  return data.id;
}

/** Um passo da montagem. Nunca publica e nunca lança: falha volta ao começo, até `CAROUSEL_PREP_MAX_ATTEMPTS`. */
export async function advanceCarouselPrep(
  prep: CarouselPrep, media: CarouselMediaItem[], caption: string, creds: InstagramCreds,
): Promise<CarouselPrep> {
  const base = `https://graph.facebook.com/${creds.apiVersion}`;
  // Consulta que não respondeu (rede, limite de chamadas) não é falha do vídeo:
  // fica no log e o próximo passo consulta de novo.
  const finished = async (id: string): Promise<boolean> => {
    let status: string | undefined;
    try {
      const res = await fetch(`${base}/${id}?fields=status_code`, {
        headers: { Authorization: `Bearer ${creds.accessToken}` },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      const text = await res.text();
      if (res.ok) status = (JSON.parse(text) as { status_code?: string }).status_code;
      if (!status) console.warn(`[carousel-prep] status de ${id} sem resposta: HTTP ${res.status} ${text.slice(0, 200)}`);
    } catch (e) {
      console.warn(`[carousel-prep] status de ${id} sem resposta: ${(e as Error).message}`);
    }
    if (status === "ERROR" || status === "EXPIRED") throw new Error(`container ${id}: ${status}`);
    return status === "FINISHED";
  };
  try {
    if (!prep.children) {
      const children = await Promise.all(media.map((m) => createContainer(creds, {
        ...(m.type === "video" ? { media_type: "VIDEO", video_url: m.url } : { image_url: m.url }),
        is_carousel_item: "true",
      })));
      return { ...prep, children };
    }
    if (!prep.parent) {
      let done = prep.children_done ?? 0;
      while (done < prep.children.length && await finished(prep.children[done])) done++;
      if (done < prep.children.length) return { ...prep, children_done: done };
      return { ...prep, children_done: done, parent: await createContainer(creds, { media_type: "CAROUSEL", children: prep.children.join(","), caption }) };
    }
    return (await finished(prep.parent)) ? { ...prep, ready: true } : prep;
  } catch (e) {
    const attempts = prep.attempts + 1;
    return {
      token: prep.token, fire_at: prep.fire_at, attempts, last_error: (e as Error).message,
      ...(attempts >= CAROUSEL_PREP_MAX_ATTEMPTS && { gave_up: true }),
    };
  }
}
