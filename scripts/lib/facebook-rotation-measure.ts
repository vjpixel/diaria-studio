/**
 * facebook-rotation-measure.ts (#16582) — medição do teste de formatos na
 * página do Facebook. Comparação só dentro da rede, nunca somada com o
 * Instagram.
 *
 * Alcance = `post_total_media_view_unique` ("total unique media viewers") e
 * exibições = `post_media_view`
 * (https://developers.facebook.com/docs/graph-api/reference/insights/,
 * conferida em 29/12/2026; `post_impressions_unique` está obsoleto). A página
 * diz que Page Insights exige 100 curtidas, mas a resposta real da nossa (33
 * seguidores, v25.0, 29/12/2026) traz as duas métricas (#17842). A mesma
 * resposta repete o alcance com `period: "day"`, quase sempre 0: só a entrada
 * `lifetime` é o número do post.
 *
 * Interações = reações (`post_reactions_by_type_total`) + comentários +
 * compartilhamentos do post. Ler o nó de reações ou de comentários exige
 * `pages_read_user_content`, que o token não tem: reações vêm do insight e
 * comentários ficam `null` (nunca 0). Salvamentos não existem.
 */
import type { CarouselFormat, RotationMeasurement } from "./carousel-rotation.ts";

export const FACEBOOK_METRICS = ["post_total_media_view_unique", "post_media_view", "post_reactions_by_type_total"] as const;

export interface FacebookPostNode {
  permalink_url?: string;
  created_time?: string;
  comments?: { summary?: { total_count?: number } };
  /** Ausente quando o post não tem compartilhamento. */
  shares?: { count?: number };
}

type Insights = { data?: Array<{ name?: string; period?: string; values?: Array<{ value?: unknown }> }> };

/**
 * Pura: linha de medição de um post do Facebook. Sem alcance ou sem reações,
 * lança (mede depois). `post.comments` ausente = a API recusou por permissão.
 */
export function toFacebookMeasurement(
  base: Pick<RotationMeasurement, "edicao" | "destaque" | "media_id" | "medido_em"> & { pedido: string; planejado: CarouselFormat | null },
  post: FacebookPostNode,
  insights: Insights,
): RotationMeasurement {
  const value = (k: (typeof FACEBOOK_METRICS)[number]): unknown =>
    insights.data?.find((m) => m.name === k && m.period === "lifetime")?.values?.[0]?.value;
  const metric = (k: (typeof FACEBOOK_METRICS)[number]): number | null => {
    const v = value(k);
    return typeof v === "number" ? v : null;
  };
  const reach = metric("post_total_media_view_unique");
  if (reach === null) throw new Error("insights sem post_total_media_view_unique");
  // Objeto `{ like: 2, love: 1 }`; post sem reação vem `{}`.
  const byType = value("post_reactions_by_type_total");
  if (typeof byType !== "object" || byType === null || Object.values(byType).some((n) => typeof n !== "number")) {
    throw new Error("insights sem post_reactions_by_type_total");
  }
  const likes = (Object.values(byType) as number[]).reduce((a, n) => a + n, 0);
  const comments = post.comments ? post.comments.summary?.total_count : null;
  // Resposta sem o resumo é leitura pela metade, não recusa: gravar apagaria os comentários para sempre.
  if (comments === undefined) throw new Error("post sem o resumo de comentários");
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
    total_interactions: likes + (comments ?? 0) + shares,
  };
}

export type GraphGet = (path: string, label: string) => Promise<Record<string, unknown>>;

/**
 * Id do post de um vídeo: o registro guarda o id do vídeo, e os insights são do
 * post. Procura nos publicados da página o anexo cujo `target` é o vídeo, pelo
 * `id` ou pela URL `/videos/{id}` | `/reel/{id}` (formato do anexo não
 * conferido numa resposta real).
 */
export async function findFacebookVideoPostId(get: GraphGet, pageId: string, videoId: string): Promise<string> {
  const res = (await get(`${pageId}/published_posts?fields=id,attachments{target{id,url}}&limit=100`, "posts publicados")) as {
    data?: Array<{ id?: string; attachments?: { data?: Array<{ target?: { id?: string; url?: string } }> } }>;
  };
  const inUrl = new RegExp(`/(videos|reel)/${videoId}(?![0-9A-Za-z_])`);
  const found = res.data?.find((p) => p.attachments?.data?.some((a) => a.target?.id === videoId || inUrl.test(a.target?.url ?? "")));
  if (found?.id) return found.id;
  // A contagem separa "saiu da janela" de "a resposta não tem o formato esperado".
  const posts = res.data?.length ?? 0;
  const withTarget = res.data?.filter((p) => p.attachments?.data?.some((a) => a.target)).length ?? 0;
  throw new Error(`post do vídeo ${videoId} não está nos 100 publicados mais recentes (${posts} lidos, ${withTarget} com attachments.target)`);
}

export async function measureFacebookPost(
  get: GraphGet,
  postId: string,
  base: Omit<Parameters<typeof toFacebookMeasurement>[0], "media_id">,
): Promise<RotationMeasurement> {
  const [post, comments, insights] = await Promise.all([
    get(`${postId}?fields=permalink_url,created_time,shares`, "post"),
    // Pedido à parte: a recusa de um campo derruba a resposta inteira do nó.
    get(`${postId}?fields=comments.limit(0).summary(total_count)`, "comentários").catch((e: Error) => {
      if (!/\(#10\)/.test(e.message)) throw e;
      return null;
    }),
    get(`${postId}/insights?metric=${FACEBOOK_METRICS.join(",")}`, "insights").catch((e: Error) => {
      if (!/#(10|200)\b|permission/i.test(e.message)) throw e;
      throw new Error(`${e.message} — o token da página precisa de read_insights`);
    }),
  ]);
  // `undefined` = recusado; resposta aceita sem o campo vira `{}` e falha como leitura pela metade.
  const read = comments === null ? undefined : ((comments as FacebookPostNode).comments ?? {});
  return toFacebookMeasurement({ ...base, media_id: postId }, { ...(post as FacebookPostNode), comments: read }, insights as Insights);
}

/**
 * Para o placar: se algum post ficou sem comentários, tira os comentários de
 * todos. Senão o formato medido com o token que os lê sairia na frente.
 */
export function comparableFacebookRows(rows: readonly RotationMeasurement[]): { rows: RotationMeasurement[]; semComentarios: boolean } {
  const semComentarios = rows.some((r) => r.comments === null);
  return {
    semComentarios,
    rows: semComentarios ? rows.map((r) => ({ ...r, total_interactions: r.total_interactions - (r.comments ?? 0) })) : [...rows],
  };
}
