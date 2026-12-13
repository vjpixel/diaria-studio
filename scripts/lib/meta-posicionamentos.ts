/**
 * scripts/lib/meta-posicionamentos.ts (#15508)
 *
 * Constantes da Graph API da Meta compartilhadas pelos dois coletores de
 * anúncios: o painel (`scripts/lib/anuncios-coleta.ts`) e o da aula
 * (`scripts/aula-delegue/ads-coleta.ts`).
 *
 * Os posicionamentos usam os valores de `platform_position` do BREAKDOWN de
 * insights (`breakdowns=publisher_platform,platform_position`), não os nomes do
 * targeting spec (`instagram_positions`: `stream`, `story`, `reels`). Os dois
 * vocabulários só coincidem em `facebook:feed` e `facebook:facebook_reels`; com
 * os nomes do targeting o Instagram inteiro sumia do CTR do ranking (#15508).
 */

/**
 * Posicionamentos principais (`publisher_platform:platform_position`, em
 * minúsculas): feed, stories e reels de Facebook e Instagram.
 */
export const POSICIONAMENTOS_PRINCIPAIS_META: ReadonlySet<string> = new Set([
  "facebook:feed",
  "facebook:facebook_stories",
  "facebook:facebook_reels",
  "instagram:feed",
  "instagram:instagram_stories",
  "instagram:instagram_reels",
]);

/** O par do breakdown está entre os principais? Ignora caixa. @pure */
export function ehPosicionamentoPrincipal(plataforma: unknown, posicao: unknown): boolean {
  const chave = `${String(plataforma ?? "").toLowerCase()}:${String(posicao ?? "").toLowerCase()}`;
  return POSICIONAMENTOS_PRINCIPAIS_META.has(chave);
}

/**
 * Todos os `effective_status` de anúncio. A listagem `act_{id}/ads` sem o
 * parâmetro omite ARCHIVED e DELETED, mas os insights trazem o gasto deles;
 * sem a lista inteira o anúncio arquivado chega ao ranking com status nulo.
 */
export const EFFECTIVE_STATUS_TODOS: readonly string[] = [
  "ACTIVE",
  "PAUSED",
  "DELETED",
  "ARCHIVED",
  "IN_PROCESS",
  "WITH_ISSUES",
  "PENDING_REVIEW",
  "DISAPPROVED",
  "PREAPPROVED",
  "PENDING_BILLING_INFO",
  "CAMPAIGN_PAUSED",
  "ADSET_PAUSED",
];
