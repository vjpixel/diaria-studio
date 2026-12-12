/**
 * scripts/publish-shorts/instagram-guided-read.ts (#15411)
 *
 * Leitura (só GET) das mídias recentes da conta AUTORA de um Reels guiado, para
 * o registro automático dos timers: o do corte avulso
 * (`scripts/shorts-corte-timer.ts`) e o da edição diária
 * (`scripts/shorts-instagram-timer.ts`). A conta é resolvida como o
 * publish-shorts resolve (`resolveInstagramAuthor`, em modo só leitura) e o
 * `/media` é paginado até o início da janela (`fetchInstagramRecentMedia`).
 * Nunca cria container nem publica. A decisão de qual mídia é o Reels fica no
 * miolo puro `scripts/lib/diaria/corte-guided-instagram.ts`.
 *
 * Os timers importam este módulo dinamicamente: ele só carrega quando há Reels
 * guiado para registrar.
 */

import { loadResolvedFacebookPages } from "../lib/facebook-pages.ts";
import { defaultGraphDeps, type GraphDeps } from "./facebook.ts";
import { resolveInstagramAuthor } from "./instagram.ts";
import { fetchInstagramRecentMedia } from "./instagram-confirm.ts";

export interface GuidedInstagramMediaRead {
  /** Mídias lidas, da mais nova para a mais velha (a ordem da API). */
  data: unknown[];
  /** A leitura chegou ao `sinceIso` (ou acabou): `false` = parou no teto de páginas. */
  windowCovered: boolean;
  /** `@usuario` da conta lida (ou o id, sem usuário), para o log e o alarme. */
  account: string;
}

/**
 * Lê as mídias recentes da conta autora (`authorPage`: slug da página com o
 * Instagram vinculado, ou `null` = a conta da diar.ia.br do env), até
 * `sinceIso`. Lança se a conta não puder ser lida (sem credencial, token
 * inválido, erro da Graph): o chamador decide (tenta na próxima execução ou
 * alarma), nunca registra às cegas.
 */
export async function readGuidedInstagramMedia(
  root: string,
  config: unknown,
  authorPage: string | null,
  sinceIso: string,
  graph: GraphDeps = defaultGraphDeps,
): Promise<GuidedInstagramMediaRead> {
  const { pages, apiVersion } = loadResolvedFacebookPages(root, config);
  const igApiVersion = process.env.INSTAGRAM_API_VERSION || apiVersion;
  const author = await resolveInstagramAuthor(
    graph,
    authorPage,
    pages,
    igApiVersion,
    { igUserId: process.env.INSTAGRAM_BUSINESS_ACCOUNT_ID ?? "", token: process.env.INSTAGRAM_ACCESS_TOKEN ?? "" },
    { readOnly: true },
  );
  if (!author.ready) throw new Error(author.reason);
  const read = await fetchInstagramRecentMedia(graph, author.igUserId, author.token, igApiVersion, { sinceIso });
  return { data: read.data, windowCovered: read.windowCovered, account: author.username ? `@${author.username}` : author.igUserId };
}
