/**
 * facebook-rotation-measure.ts (#16582) — medição do teste de formatos na
 * página do Facebook. Comparação só dentro da rede, nunca somada com o
 * Instagram.
 *
 * Alcance = `post_total_media_view_unique` e exibições = `post_media_view`
 * (https://developers.facebook.com/docs/graph-api/reference/insights/,
 * conferida em 25/12/2026; `post_impressions_unique` está obsoleto). Interações
 * = reações + comentários + compartilhamentos do post. Salvamentos não existem.
 */
import type { CarouselFormat, RotationMeasurement } from "./carousel-rotation.ts";

export const FACEBOOK_METRICS = ["post_total_media_view_unique", "post_media_view"] as const;

export interface FacebookPostNode {
  permalink_url?: string;
  created_time?: string;
  reactions?: { summary?: { total_count?: number } };
  comments?: { summary?: { total_count?: number } };
  /** Ausente quando o post não tem compartilhamento. */
  shares?: { count?: number };
}

type Insights = { data?: Array<{ name?: string; values?: Array<{ value?: unknown }> }> };

/** Pura: linha de medição de um post do Facebook. Sem alcance, lança (mede depois). */
export function toFacebookMeasurement(
  base: Pick<RotationMeasurement, "edicao" | "destaque" | "media_id" | "medido_em"> & { pedido: string; planejado: CarouselFormat | null },
  post: FacebookPostNode,
  insights: Insights,
): RotationMeasurement {
  const metric = (k: string): number | null => {
    const v = insights.data?.find((m) => m.name === k)?.values?.[0]?.value;
    return typeof v === "number" ? v : null;
  };
  const reach = metric("post_total_media_view_unique");
  if (reach === null) throw new Error("insights sem post_total_media_view_unique");
  const likes = post.reactions?.summary?.total_count;
  const comments = post.comments?.summary?.total_count;
  // Sem os resumos a leitura falhou pela metade: gravar zero apagaria o post da conta.
  if (typeof likes !== "number" || typeof comments !== "number") throw new Error("post sem o resumo de reações e comentários");
  const shares = post.shares?.count ?? 0;
  const { pedido, planejado, ...rest } = base;
  return {
    ...rest,
    rede: "facebook",
    formato: pedido === "atual" && planejado !== "atual" ? "atual_reserva" : (pedido as RotationMeasurement["formato"]),
    permalink: post.permalink_url ?? null,
    publicado_em: post.created_time ?? "",
    reach,
    views: metric("post_media_view"),
    likes,
    comments,
    saved: null,
    shares,
    total_interactions: likes + comments + shares,
  };
}

export type GraphGet = (path: string, label: string) => Promise<Record<string, unknown>>;

/**
 * Id do post de um vídeo: o registro guarda o id do vídeo, e os insights são do
 * post. Procura nos publicados da página o anexo cujo `target.id` é o vídeo.
 */
export async function findFacebookVideoPostId(get: GraphGet, pageId: string, videoId: string): Promise<string> {
  const res = (await get(`${pageId}/published_posts?fields=id,attachments{target{id}}&limit=100`, "posts publicados")) as {
    data?: Array<{ id?: string; attachments?: { data?: Array<{ target?: { id?: string } }> } }>;
  };
  const found = res.data?.find((p) => p.attachments?.data?.some((a) => a.target?.id === videoId));
  if (!found?.id) throw new Error(`post do vídeo ${videoId} não está nos 100 publicados mais recentes`);
  return found.id;
}

export async function measureFacebookPost(
  get: GraphGet,
  postId: string,
  base: Omit<Parameters<typeof toFacebookMeasurement>[0], "media_id">,
): Promise<RotationMeasurement> {
  const [post, insights] = await Promise.all([
    get(`${postId}?fields=permalink_url,created_time,reactions.limit(0).summary(total_count),comments.limit(0).summary(total_count),shares`, "post"),
    get(`${postId}/insights?metric=${FACEBOOK_METRICS.join(",")}`, "insights"),
  ]);
  return toFacebookMeasurement({ ...base, media_id: postId }, post as FacebookPostNode, insights as Insights);
}
