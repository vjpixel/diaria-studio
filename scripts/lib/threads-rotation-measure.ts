/**
 * threads-rotation-measure.ts (#16273) — medição do teste de formatos no
 * Threads, comparado só consigo (nunca somado a outra rede).
 *
 * A Threads API não dá alcance (contas únicas) nem salvamentos por post: as
 * métricas de mídia são `views`, `likes`, `replies`, `reposts`, `quotes` e
 * `shares` (https://developers.facebook.com/docs/threads/insights, conferida em
 * 28/12/2026; `views` e `shares` constam como "in development"). Por isso o
 * `reach` das linhas do Threads é o número de VISUALIZAÇÕES, e a taxa é
 * interações por visualização. Interações = curtidas + respostas + reposts +
 * citações + compartilhamentos.
 */
import type { CarouselFormat, RotationMeasurement, RotationUnit } from "./carousel-rotation.ts";

export const THREADS_METRICS = ["views", "likes", "replies", "reposts", "quotes", "shares"] as const;
export const THREADS_UNIT: RotationUnit = { alcance: "visualizações médias", por: "por visualização" };

export interface ThreadsMediaNode {
  permalink?: string;
  timestamp?: string;
  /** `TEXT_POST`, `IMAGE`, `VIDEO`, `CAROUSEL_ALBUM`, `AUDIO` ou `REPOST_FACADE` (/docs/threads/threads-media). */
  media_type?: string;
}

type Insights = { data?: Array<{ name?: string; values?: Array<{ value?: unknown }> }> };

/** Pura: linha de medição de um post do Threads. Sem views, curtidas, respostas, reposts ou citações, lança (mede depois); sem `shares`, avisa e soma 0. */
export function toThreadsMeasurement(
  base: Pick<RotationMeasurement, "edicao" | "destaque" | "media_id" | "medido_em"> & { pedido: string; planejado: CarouselFormat | null },
  media: ThreadsMediaNode,
  insights: Insights,
): RotationMeasurement {
  const metric = (k: (typeof THREADS_METRICS)[number]): number | null => {
    const v = insights.data?.find((m) => m.name === k)?.values?.[0]?.value;
    return typeof v === "number" ? v : null;
  };
  const required = (k: (typeof THREADS_METRICS)[number]): number => {
    const v = metric(k);
    if (v === null) throw new Error(`insights sem ${k}`);
    return v;
  };
  const views = required("views");
  const likes = required("likes");
  const comments = required("replies");
  const reposts = required("reposts");
  const quotes = required("quotes");
  const sent = metric("shares");
  if (sent === null) console.warn(`[threads] ${base.edicao} ${base.destaque} (${base.media_id}): insights sem shares, contado como 0`);
  const shares = reposts + quotes + (sent ?? 0);
  const { pedido, planejado, ...rest } = base;
  const kind = media.media_type;
  // Vídeo pedido que não saiu como vídeo (reserva no disparo do Worker) fica fora da comparação.
  const fellBack = pedido === "video" && (kind === "CAROUSEL_ALBUM" || kind === "IMAGE");
  if (!fellBack && kind !== (pedido === "video" ? "VIDEO" : "CAROUSEL_ALBUM")) throw new Error(`tipo de post inesperado para ${pedido}: ${kind ?? "ausente"}`);
  return {
    ...rest,
    rede: "threads",
    formato: fellBack ? "video_parado" : pedido === "atual" && planejado !== "atual" ? "atual_reserva" : (pedido as RotationMeasurement["formato"]),
    permalink: media.permalink ?? null,
    publicado_em: media.timestamp ?? "",
    reach: views,
    views,
    likes,
    comments,
    saved: null,
    shares,
    total_interactions: likes + comments + shares,
  };
}

export type ThreadsGet = (path: string, label: string) => Promise<Record<string, unknown>>;

export async function measureThreadsPost(
  get: ThreadsGet,
  mediaId: string,
  base: Omit<Parameters<typeof toThreadsMeasurement>[0], "media_id">,
): Promise<RotationMeasurement> {
  const [media, insights] = await Promise.all([
    get(`${mediaId}?fields=permalink,timestamp,media_type`, "post"),
    get(`${mediaId}/insights?metric=${THREADS_METRICS.join(",")}`, "insights").catch((e: Error) => {
      if (!/HTTP 403|permission/i.test(e.message)) throw e;
      throw new Error(`${e.message} — o token do Threads precisa de threads_manage_insights`);
    }),
  ]);
  return toThreadsMeasurement({ ...base, media_id: mediaId }, media as ThreadsMediaNode, insights as Insights);
}
