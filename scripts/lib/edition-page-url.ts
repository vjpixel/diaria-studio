/**
 * scripts/lib/edition-page-url.ts (#16183)
 *
 * URL pública da edição diária (`https://diar.ia.br/p/{slug}`) a partir do
 * registro da página publicada, `_internal/site-page-published.json` da
 * edição (gravado por `publish-edition-site-page.ts`). É a fonte para as
 * edições que saem pelo Kit: o índice da Beehiiv (`data/beehiiv-cache/posts`)
 * é arquivo histórico desde o #11225 e não as conhece.
 *
 * Qual slug vale (mesma leitura do publicador, `lastConfirmedSitePage`): o
 * `slug` do registro, que a republicação com slug trocado sobrescreve; os
 * anteriores ficam em `published_slugs` e viram redirect, mas o vigente é o
 * `slug`. Nunca devolvemos URL de página que não está no ar, porque o link
 * iria para um 404 dentro do e-mail:
 *   - `published !== true`  → sem página confirmada (tentativa falhou);
 *   - `merged === false`    → PR da página ainda aberto ou fechado sem merge
 *                              (o caso `status: "open"` da 261104);
 *   - `merged` ausente      → registro anterior ao #6598, em que `published`
 *                              já significava "no master"; vale.
 * Em qualquer um desses o resolvedor devolve `null` e o chamador cai no
 * índice da Beehiiv. Puro nas funções `sitePageSlugFromState`/`editionPageUrl`;
 * só `makeSitePageUrlResolver` lê disco.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { editionDir } from "./edition-paths.ts";

const SITE_BASE = "https://diar.ia.br/p/";
const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;

/** Slug da página que está no ar segundo o registro, ou `null`. Pura. */
export function sitePageSlugFromState(state: unknown): string | null {
  if (!state || typeof state !== "object") return null;
  const s = state as Record<string, unknown>;
  if (s.published !== true) return null;
  if (s.merged === false) return null;
  const slug = typeof s.slug === "string" ? s.slug.trim() : "";
  return SLUG_RE.test(slug) ? slug : null;
}

/** URL canônica da página, sem query. Pura. */
export function editionPageUrl(slug: string): string {
  return `${SITE_BASE}${slug}`;
}

/** Caminhos candidatos do registro: layout nested (`{AAMM}/{AAMMDD}`) e flat legado. */
function statePaths(root: string, aammdd: string): string[] {
  const out: string[] = [];
  try {
    out.push(resolve(root, editionDir(aammdd), "_internal", "site-page-published.json"));
  } catch {
    return []; // não é AAMMDD: não há pasta de edição a procurar
  }
  out.push(resolve(root, "data", "editions", aammdd, "_internal", "site-page-published.json"));
  return out;
}

/**
 * edição AAMMDD → URL da página publicada, lendo `{root}/data/editions`.
 * Sem registro, registro ilegível ou página fora do ar → `null`.
 * `onUnreadable` recebe o motivo quando o arquivo existe mas não parseia.
 */
export function makeSitePageUrlResolver(
  root: string,
  onUnreadable?: (msg: string) => void,
): (edition: string) => string | null {
  return (edition: string) => {
    for (const p of statePaths(root, edition)) {
      if (!existsSync(p)) continue;
      try {
        const slug = sitePageSlugFromState(JSON.parse(readFileSync(p, "utf8")));
        return slug ? editionPageUrl(slug) : null;
      } catch (e) {
        onUnreadable?.(`${p} ilegível (${(e as Error).message})`);
        return null;
      }
    }
    return null;
  };
}
