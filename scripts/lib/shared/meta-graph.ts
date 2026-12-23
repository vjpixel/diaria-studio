/**
 * scripts/lib/shared/meta-graph.ts (#14124)
 *
 * Fonte única das versões da Graph API da Meta (`graph.facebook.com`). Antes
 * o literal da versão vivia em ~20 arquivos de `scripts/` e `workers/`; trocar
 * de versão quando a Meta aposentar uma passa a ser uma linha aqui.
 *
 * Duas constantes, uma por produto, de propósito com valores diferentes:
 *
 * - `META_GRAPH_VERSION`: Graph "social", o da publicação e leitura de
 *   Páginas do Facebook e da conta profissional do Instagram (publishers,
 *   coleta de seguidores, probes do Studio, Worker `linkedin-cron`).
 * - `META_ADS_GRAPH_VERSION`: Conversions API (CAPI), insights da conta de
 *   anúncios e Lead Ads (Worker `meta-leads`). Separada da social porque
 *   cada troca é uma mudança de comportamento da API, conferida no changelog
 *   contra o que este lado usa (#16620).
 *
 * Threads (`graph.threads.net`, `v1.0`) é outra API com versionamento
 * próprio e fica em `scripts/lib/threads-api.ts`.
 *
 * Os overrides por env (`FACEBOOK_API_VERSION`, `INSTAGRAM_API_VERSION`,
 * `META_GRAPH_API_VERSION` nos `wrangler.toml`) continuam valendo: estas
 * constantes são só o default. Os `wrangler.toml` não importam TS, e a
 * igualdade deles com as constantes é travada por
 * `test/meta-graph-version-14124.test.ts`, que também reprova um literal de
 * versão novo fora deste módulo.
 *
 * Cada constante tem ao lado a data em que a versão sai do ar (#16620). Ao
 * trocar a versão, atualizar a data e `META_GRAPH_VERSIONS_CHECKED_ON`: quem
 * avisa é `scripts/lib/meta-graph-version-expiry.ts`, rodado pela task
 * `Diaria-Meta-Capi-Staleness-Alarm`. Fontes:
 * https://developers.facebook.com/documentation/development/graph-api/changelog
 * https://developers.facebook.com/documentation/ads-commerce/marketing-api/marketing-api-changelog
 *
 * Módulo puro, sem I/O: roda em Node e no runtime dos Workers.
 */

/** Dia em que as datas abaixo foram conferidas na documentação da Meta. */
export const META_GRAPH_VERSIONS_CHECKED_ON = "2026-12-23";

/** Versão da Graph API social (Facebook Pages + Instagram Graph). */
export const META_GRAPH_VERSION = "v25.0";
/** Data da Graph API. A da Marketing API v25.0 (23/02/2027) não vale aqui:
 * este lado só chama Páginas e Instagram. */
export const META_GRAPH_VERSION_EXPIRES_ON: string | null = "2028-07-29";

/** Versão da Graph API usada por CAPI, Ads insights e Lead Ads. */
export const META_ADS_GRAPH_VERSION = "v27.0";
/** `null`: a Meta ainda não anunciou a data (nem Graph nem Marketing API). */
export const META_ADS_GRAPH_VERSION_EXPIRES_ON: string | null = null;

/** Host da Graph API, sem versão. */
export const META_GRAPH_HOST = "https://graph.facebook.com";

/** `https://graph.facebook.com/{versão}`, sem barra no fim. */
export function metaGraphBase(version: string = META_GRAPH_VERSION): string {
  return `${META_GRAPH_HOST}/${version}`;
}

/**
 * #16393: `paging.next` vem da resposta. Só a origem esperada é seguida, e o
 * `access_token` que ele repete na query sai (o cursor fica): quem pagina
 * manda o token no header. A mensagem de erro nunca cita a URL inteira.
 */
export function safeNextPageUrl(next: string, expectedOrigin: string | readonly string[] = META_GRAPH_HOST): string {
  const allowed = [expectedOrigin].flat().map((o) => new URL(o).origin);
  let url: URL;
  try {
    url = new URL(next);
  } catch {
    throw new Error("Graph: paging.next não é uma URL");
  }
  if (!allowed.includes(url.origin)) throw new Error(`Graph: paging.next fora de ${allowed.join(" ou ")} (${url.origin})`);
  url.searchParams.delete("access_token");
  return url.toString();
}
