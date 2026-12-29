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
 *      do path, com no máximo 2 palavras, E ele termina em palavra de listagem (models, blog,
 *      news...). Não pega página de produto ("Claude Code" em /claude-code/).
 *      Também pega, só pela URL, seção ou tag (#17690, `hasListingUrlShape`).
 *
 * Sem I/O. Quem decide o que fazer (remover, logar) é o chamador.
 */

/** Último segmento que denuncia página de listagem, não de matéria. */
const LISTING_WORDS = new Set([
  "models", "blog", "news", "research", "products", "updates", "releases", "articles",
  "posts", "stories", "topics", "resources", "publications", "announcements",
]);

/**
 * Segmento de listagem tem no máximo 2 palavras ("announcements", "gemini-models").
 * Slug de artigo costuma ser igual ao título e ter mais palavras ("normalizing-
 * trajectory-models"): medido nas 168 edições, 3+ palavras eram só artigo (#16104).
 */
export const LISTING_MAX_WORDS = 2;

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

/** Veículos em que toda matéria tem a data no caminho (`/2026/dec/28/slug`): sem data, é seção ou tag. */
const DATED_ARTICLE_HOSTS = new Set(["theguardian.com"]);

/** Segmento que, em penúltimo lugar, faz do último o nome de uma lista (`/tag/openai`). */
const LISTING_PARENTS = new Set([
  "tag", "tags", "topic", "topics", "category", "categories", "section", "author", "authors", "hub",
]);

/** A URL, sozinha, mostra que é lista de matérias (#17690): o título dessas páginas varia demais. */
function hasListingUrlShape(host: string, segs: string[]): boolean {
  if (segs.length === 0) return false;
  if (DATED_ARTICLE_HOSTS.has(host) && !segs.some((s) => /^(19|20)\d\d$/.test(s))) return true;
  if (segs.length < 2 || !LISTING_PARENTS.has(segs[segs.length - 2].toLowerCase())) return false;
  // No GitHub, `/releases/tag/v1.2.0` é a release, não uma lista.
  if (segs[segs.length - 3]?.toLowerCase() === "releases") return false;
  return segs[segs.length - 1].split(/[-_]+/).filter(Boolean).length <= LISTING_MAX_WORDS;
}

/**
 * Página de listagem: pela forma da URL, ou título == último segmento do path
 * com o segmento terminando em palavra de listagem.
 */
export function isGenericListingPage(url: string | undefined, title: string | undefined): boolean {
  const p = pathSegments(url);
  if (p && hasListingUrlShape(p.host, p.segs)) return true;
  if (!p || p.segs.length < 2 || !title) return false;
  const last = p.segs[p.segs.length - 1].replace(/\.[a-z0-9]{2,5}$/i, "");
  const words = norm(last).split(/[-_]+/).filter(Boolean);
  if (words.length === 0 || words.length > LISTING_MAX_WORDS || !LISTING_WORDS.has(words[words.length - 1])) return false;
  const t = norm(title).replace(/[^a-z0-9]+/g, " ").trim();
  return t === words.join(" ");
}
 
// O sinal "resumo cita nome do destaque" foi medido e descartado (#16104): em 168
// edições removia 43 itens, quase todos sem relação (palavra comum do slug, não produto).
