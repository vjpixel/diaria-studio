/**
 * scripts/lib/kit-create-reconcile.ts (#16427, #16449)
 *
 * Reconciliação de `POST /v4/broadcasts` sem resposta: o Kit pode ter criado o
 * broadcast mesmo assim. Os dois publicadores que guardam a intenção antes de
 * criar (Claude em Dia e Retrospectiva dos apoiadores) procuram pela
 * `description` antes de criar de novo.
 *
 * Campos usados (`id`, `description`, `status`, `send_at`) e paginação por
 * cursor: https://developers.kit.com/api-reference/broadcasts/list-broadcasts
 */

import { KitApiError } from "./kit-client.ts";
import { KitCorruptedTextError } from "./kit-broadcasts.ts";
import { isPreSendNetworkError } from "./facebook-publish-retry.ts";

/**
 * Broadcasts com a `description` EXATA, na listagem paginada inteira
 * (`listAllBroadcasts`). `truncated` = a listagem bateu no teto de páginas:
 * pode haver outros que não vieram. Erro da listagem propaga.
 */
export async function findKitBroadcastsByDescription<T extends { description?: string | null }>(
  description: string,
  list: () => Promise<{ broadcasts: T[]; truncated: boolean }>,
): Promise<{ matches: T[]; truncated: boolean }> {
  const listed = await list();
  return { matches: listed.broadcasts.filter((b) => b.description === description), truncated: listed.truncated };
}

/**
 * Pura: a criação COM CERTEZA não aconteceu? 4xx é recusa explícita (408 fica
 * de fora: é timeout); DNS e conexão recusada são anteriores ao envio. Timeout,
 * conexão caída, 5xx e corpo ilegível são desconhecido. O `kitFetch` embrulha o
 * erro de rede (`FetchNetworkError` -> `TypeError` -> código), daí a cadeia de
 * `cause`.
 */
export function isKitCreateCertainlyNotApplied(error: unknown): boolean {
  if (error instanceof KitCorruptedTextError) return true;
  if (error instanceof KitApiError) return error.status >= 400 && error.status < 500 && error.status !== 408;
  let e: unknown = error;
  for (let depth = 0; e && depth < 5; depth++) {
    if (isPreSendNetworkError(e)) return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}
