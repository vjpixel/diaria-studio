/**
 * link-ctr-nosso-video.ts (#17496): separa o NOSSO vídeo dos vídeos de terceiros
 * em `data/link-ctr-table.csv`. O nosso fica na tabela por link, com todos os
 * cliques, mas não influencia a escolha dos artigos (decisão do editor,
 * 29/12/2026): sai do perfil de audiência inteiro e das categorias do painel.
 *
 * Nosso vídeo = id do YouTube que aparece em ALGUMA linha com a campanha que só
 * a diar.ia.br grava (`video-d1-{AAMMDD}`, imagem do D1; `video-box0-{AAMMDD}`,
 * box do topo). Com o id, saem também as linhas do mesmo vídeo sem campanha (box
 * de divulgação) ou com outra (e-mail da Stack). Vídeo de terceiro nunca leva
 * essas campanhas. Limite: um vídeo nosso que NUNCA saiu com elas continua
 * contando; e `youtube.com/watch` perde o `v=` em `baseUrl()`, então não tem id
 * (os nossos saem como `youtu.be/{id}`).
 */

import { extractYouTubeVideoId } from "./diaria/d1-video-link.ts";

const CAMPANHA_NOSSO_VIDEO = /[?&]utm_campaign=video-(?:d1|box0)-\d{6}(?:&|$)/;

/** Ids dos nossos vídeos. Passar a tabela INTEIRA, antes de qualquer recorte. */
export function idsDosNossosVideos(rows: ReadonlyArray<{ base_url?: string }>): Set<string> {
  const ids = new Set<string>();
  for (const r of rows) {
    const url = (r.base_url ?? "").trim();
    if (!CAMPANHA_NOSSO_VIDEO.test(url)) continue;
    const id = extractYouTubeVideoId(url);
    if (id) ids.add(id);
  }
  return ids;
}

export function ehNossoVideo(baseUrl: string | undefined, ids: ReadonlySet<string>): boolean {
  const id = extractYouTubeVideoId((baseUrl ?? "").trim());
  return id !== null && ids.has(id);
}
