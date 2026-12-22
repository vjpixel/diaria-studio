/**
 * index-page-dedup.ts (#16104)
 *
 * Caso 261222: o RADAR trouxe "Gemini Models"
 * (blog.google/.../gemini-models/), a PÁGINA-ÍNDICE de modelos do Google, com
 * resumo sobre o Gemini Helium, que já era o D1
 * (.../gemini-models/introducing-gemini-helium/). URL diferente (o dedup por URL
 * não pega) e título sem o nome do produto (a comparação de títulos não pega).
 *
 * Dois sinais puros, conservadores, usados por `removeCurrentHighlightRepeats`:
 *
 *   1. `isIndexPageOfHighlight`: a URL do item é ANCESTRAL de path de um
 *      destaque, no mesmo host (o destaque mora "dentro" do índice). Exige 2+
 *      segmentos de path, para nunca casar a raiz do site.
 *   2. `isGenericListingPage`: o título normalizado é igual ao último segmento
 *      do path E esse segmento termina em palavra de listagem (models, blog,
 *      news...). Não pega página de produto ("Claude Code" em /claude-code/).
 *   3. `summaryNamesHighlightProduct`: o item tem título genérico (poucos
 *      termos-âncora) e o RESUMO traz um nome distintivo do destaque (token do
 *      slug da URL do destaque, 5+ letras, fora do vocabulário genérico).
 *
 * Sem I/O. Quem decide o que fazer (remover, logar) é o chamador.
 */

import { storyAnchorTokens, urlSlugText } from "./story-anchor-overlap.ts";

/** Último segmento que denuncia página de listagem, não de matéria. */
const LISTING_WORDS = new Set([
  "models", "blog", "news", "research", "products", "updates", "releases", "articles",
  "posts", "stories", "topics", "resources", "publications", "announcements",
]);

/** Título com poucos termos-âncora = título genérico (nome de seção, não de história). */
export const GENERIC_TITLE_MAX_ANCHORS = 3;

function norm(s: string): string {
  return s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
}

function pathSegments(url: string | undefined): { host: string; segs: string[] } | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    const segs = decodeURIComponent(u.pathname).split("/").filter(Boolean);
    return { host: u.hostname.replace(/^www\./, ""), segs };
  } catch {
    return null;
  }
}

/** A URL do item é ancestral de path da URL do destaque (mesmo host, 2+ segmentos)? */
export function isIndexPageOfHighlight(itemUrl: string | undefined, highlightUrl: string | undefined): boolean {
  const a = pathSegments(itemUrl);
  const b = pathSegments(highlightUrl);
  if (!a || !b || a.host !== b.host) return false;
  if (a.segs.length < 2 || b.segs.length <= a.segs.length) return false;
  return a.segs.every((s, i) => s.toLowerCase() === b.segs[i].toLowerCase());
}

/** Título == último segmento do path e o segmento termina em palavra de listagem. */
export function isGenericListingPage(url: string | undefined, title: string | undefined): boolean {
  const p = pathSegments(url);
  if (!p || p.segs.length < 2 || !title) return false;
  const last = p.segs[p.segs.length - 1].replace(/\.[a-z0-9]{2,5}$/i, "");
  const words = norm(last).split(/[-_]+/).filter(Boolean);
  if (words.length === 0 || !LISTING_WORDS.has(words[words.length - 1])) return false;
  const t = norm(title).replace(/[^a-z0-9]+/g, " ").trim();
  return t === words.join(" ");
}

/**
 * O resumo do item cita um nome distintivo do destaque (token do slug da URL do
 * destaque) e o título do item é genérico? Devolve o token que casou.
 */
export function summaryNamesHighlightProduct(
  item: { url?: string; title?: string; summary?: string },
  highlight: { url?: string; title?: string },
): string | null {
  const summary = String(item.summary ?? "");
  if (!summary) return null;
  const itemAnchors = storyAnchorTokens({ url: item.url ?? "", title: item.title ?? "" });
  if (itemAnchors.size > GENERIC_TITLE_MAX_ANCHORS) return null;
  const slugTokens = storyAnchorTokens({ title: "", url: highlight.url ?? "" });
  const words = new Set(norm(summary).split(/[^a-z0-9]+/).filter(Boolean));
  for (const t of slugTokens) {
    if (t.length < 5 || /\d/.test(t) || itemAnchors.has(t)) continue;
    if (words.has(t)) return t;
  }
  return null;
}
