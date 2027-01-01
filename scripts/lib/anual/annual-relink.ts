/**
 * annual-relink.ts (#7587 item 2) — relink dos links da edição ANUAL pras
 * edições diárias da diar.ia.br de onde os itens vieram, mesma política do
 * digest mensal (#4048/#4066).
 *
 * Diferença de escopo em relação ao mensal: lá o relink cobre só os
 * destaques (Use Melhor/Radar ficam na fonte, seções de serviço). **A anual
 * não tem essas seções — vale para TODOS os links**, salvo os listados em
 * `links-na-fonte.json` (#18179), que entram como `servicoUrls`.
 *
 * A lógica pura de reescrita (`normUrl`, `slugifyAnchor`, `buildUrlToEdition`,
 * `buildRelink`) é reusada AS-IS de `monthly-relink-to-diaria.ts` — só o
 * RESOLVER de URL de edição é diferente, e é aqui que mora a armadilha:
 * `makeEditionUrlResolver` (mensal) indexa por `publish_date` cru, que nas
 * edições importadas em bloco (agosto/2025) carrega a data da IMPORTAÇÃO —
 * com ele, nenhuma edição de agosto/2025 casaria. Este resolver indexa por
 * `editorialDate()` (`displayed_date ?? publish_date`) e filtra
 * `status === "confirmed"`, igual à própria coleta da anual
 * (`annual-collect.ts`). Medido na 1ª rodada real: 93/102 links com o
 * resolver do mensal, 98/102 com este.
 */

import { readFileSync } from "node:fs";
import { buildUrlToEdition, buildRelink, normUrl, KEEP_HOSTS, type BuildRelinkOptions, type DestaqueRef, type RelinkResult } from "../../monthly-relink-to-diaria.ts";
import { editorialDate, type UnifiedCachedPost } from "../shared/edition-cache-reader.ts";
import { dedupKey, isRealEditionTitle, unixToEdition } from "./annual-collect.ts";
import { seoSlug } from "../slug.ts";
import { MD_LINK_PATTERN } from "./annual-render.ts";
import { LEGACY_SLUG_CORRECTIONS } from "../shared/legacy-slug-corrections.ts";

/**
 * URL pública do post no nosso domínio (#18127). No Kit o `web_url` é
 * `{pub}.kit.com/posts/{slug}`, e a página publicada é `diar.ia.br/p/{slug}`.
 * `null` para broadcast Kit sem slug (stub `/posts/`): não há página a apontar.
 * A página do site nasce em `seoSlug` (corte em 60); o slug do Kit vem inteiro.
 */
function publicEditionUrl(post: UnifiedCachedPost): string | null {
  const url = String(post.web_url).replace(/^https:\/\/diaria\.beehiiv\.com/, "https://diar.ia.br");
  const slugPath = /^https:\/\/diar\.ia\.br\/p\/([^/?#]+)/.exec(url)?.[1];
  const slug = post.origin === "kit" ? (post.slug === "posts" ? undefined : post.slug) : slugPath;
  if (!slug) return post.origin === "kit" ? null : url;
  const corrected = LEGACY_SLUG_CORRECTIONS[slug] ?? (post.origin === "kit" ? seoSlug(slug) : slug);
  return `https://diar.ia.br/p/${corrected}`;
}

/** Data com 2+ edições em que nem URL nem título do destaque apontaram qual é. */
export interface UndecidedDate {
  edition: string;
  /** `normUrl` do link do destaque. */
  url: string;
  candidates: string[];
  chosen: string;
}

interface EditionCandidate {
  url: string;
  key: string | null;
  /** `normUrl` de todo href do HTML do post. */
  links: Set<string>;
  /** Título, subtítulo e teaser normalizados (D1 e D2 | D3). */
  headline: string;
}

export interface RelinkDestaque extends DestaqueRef {
  title?: string;
}

function normTitle(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function candidateFrom(post: UnifiedCachedPost, url: string): EditionCandidate {
  const html = `${post.content?.free?.web ?? ""}\n${post.content?.free?.email ?? ""}`;
  return {
    url,
    key: dedupKey(post),
    links: new Set([...html.matchAll(/href="([^"]+)"/g)].map((m) => normUrl(m[1]))),
    headline: normTitle([post.title, post.subject, post.subtitle, post.preview_text].filter(Boolean).join(" | ")),
  };
}

/**
 * edição AAMMDD → URL canônica, a partir do cache unificado (Beehiiv + Kit).
 * Só edições publicadas (`status === "confirmed"`) contam. Data com 2 edições
 * (#18130): escolhe a que linka o `urlKey` pedido, ou cujo título cita o título
 * do destaque; sem decisão, usa a 1ª e reporta em `onUndecided`.
 * `pageUrl` (registro da página publicada, `lib/edition-page-url.ts`) é a 2ª
 * fonte, só para data que o cache não resolve (ex.: 260827, Kit `public: false`).
 */
export function makeAnnualEditionUrlResolver(
  posts: readonly UnifiedCachedPost[],
  destaques: readonly RelinkDestaque[] = [],
  onUndecided?: (u: UndecidedDate) => void,
  pageUrl?: (edition: string) => string | null,
): (edition: string, urlKey?: string) => string | null {
  const byEdition = new Map<string, EditionCandidate[]>();
  for (const post of posts) {
    if (post.status !== "confirmed" || !post.web_url) continue;
    // Broadcast Kit não público (probe, envio extra) não tem página no site (#18127).
    if (post.origin === "kit" && post.public === false) continue;
    if (!isRealEditionTitle(post.title ?? post.subject)) continue;
    const secs = editorialDate(post);
    if (secs === undefined || secs === null) continue;
    const edition = unixToEdition(secs);
    const url = publicEditionUrl(post);
    if (!url) continue;
    const list = byEdition.get(edition) ?? [];
    const candidate = candidateFrom(post, url);
    // Mesma edição nos dois caches (mesma URL ou mesmo título): 1 candidata, a URL da 1ª.
    const same = list.find((c) => c.url === url || (candidate.key !== null && c.key === candidate.key));
    if (same) for (const link of candidate.links) same.links.add(link);
    else list.push(candidate);
    byEdition.set(edition, list);
  }

  return (edition: string, urlKey?: string) => {
    const all = byEdition.get(edition);
    if (!all) return pageUrl?.(edition) ?? null;
    if (all.length === 1 || !urlKey) return all[0].url;
    const byLink = all.filter((c) => c.links.has(urlKey));
    if (byLink.length === 1) return byLink[0].url;
    const pool = byLink.length > 0 ? byLink : all;
    const titles = destaques
      .filter((d) => d.edition === edition && d.url && normUrl(d.url) === urlKey)
      .map((d) => normTitle(d.title ?? ""))
      .filter(Boolean);
    const byTitle = pool.filter((c) => titles.some((t) => ` ${c.headline} `.includes(` ${t} `)));
    if (byTitle.length === 1) return byTitle[0].url;
    onUndecided?.({ edition, url: urlKey, candidates: pool.map((c) => c.url), chosen: pool[0].url });
    return pool[0].url;
  };
}

/** Linha de aviso das datas sem decisão, para o log dos dois callers; `null` sem caso. */
export function formatUndecidedDates(undecided: readonly UndecidedDate[]): string | null {
  if (undecided.length === 0) return null;
  return (
    `aviso: ${undecided.length} link(s) em data com 2 edições sem como decidir pela URL ou título do destaque — conferir: ` +
    undecided.map((u) => `${u.edition} ${u.url} → ${u.chosen}`).join("; ")
  );
}

/**
 * `data/annual/{slug}/_internal/links-na-fonte.json` (#18179): array de URLs que
 * o relink não troca pela edição diária, para o texto que cita um fato que o
 * resumo da edição não traz. Arquivo ausente = nenhuma; ilegível ou fora do
 * formato lança, porque seguir sem a lista trocaria o link.
 */
export function loadLinksNaFonte(path: string): string[] {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error(`${path} ilegível: ${(e as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new Error(`${path} não é JSON válido: ${(e as Error).message}`);
  }
  if (!Array.isArray(parsed) || !parsed.every((u) => typeof u === "string" && /^https?:\/\/\S+$/.test(u))) {
    throw new Error(`${path} deve ser um array de URLs http(s), ex.: ["https://exemplo.com/artigo"]`);
  }
  return parsed as string[];
}

/** Listadas que não são destino de nenhum link `[texto](url)` do draft. */
export function linksNaFonteForaDoDraft(urls: readonly string[], draftMd: string): string[] {
  const noDraft = new Set([...draftMd.matchAll(MD_LINK_PATTERN)].map((m) => normUrl(m[2])));
  return urls.filter((u) => !noDraft.has(normUrl(u)));
}

/** Destino de cada `<a>` do HTML, por ocorrência. */
function anchorHrefs(html: string): string[] {
  return [...html.matchAll(/<a\s[^>]*?href="([^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, "&"));
}

/** Link fora dos nossos domínios (mesmo recorte do `buildRelink`). */
function isExternalHref(href: string): boolean {
  if (href.includes("{{")) return false;
  try {
    const { host } = new URL(href);
    return !KEEP_HOSTS.some((k) => host.endsWith(k) || host.includes(k));
  } catch {
    return false;
  }
}

const EDITION_PAGE_RE = /^https:\/\/(?:www\.)?diar\.ia\.br\/p\//i;

/**
 * Troca `utm_source`/`medium`/`campaign` dos links `diar.ia.br/p/` pelos do
 * canal (#18172). `buildRelink` não toca o domínio próprio (`KEEP_HOSTS`), então
 * o link que o draft já traz pronto manteria o UTM de outra origem. Destino e
 * demais parâmetros ficam; o resto do domínio (chamada de apoio) também.
 */
function retagEditionPageLinks(
  html: string,
  utm: { source: string; medium: string; campaign: string },
  naFonte: ReadonlySet<string>,
): { html: string; retagged: number } {
  let retagged = 0;
  const out = html.replace(/(<a\s[^>]*?href=")([^"]+)(")/g, (full, open: string, raw: string, close: string) => {
    const href = raw.replace(/&amp;/g, "&");
    if (!EDITION_PAGE_RE.test(href) || href.includes("{{") || naFonte.has(normUrl(href))) return full;
    const [semHash, ...hash] = href.split("#");
    const [path, ...query] = semHash.split("?");
    const kept = query.join("?").split("&").filter((p) => p && !/^utm_(source|medium|campaign)=/i.test(p));
    const params = [`utm_source=${utm.source}`, `utm_medium=${utm.medium}`, `utm_campaign=${utm.campaign}`, ...kept];
    const url = [`${path}?${params.join("&")}`, ...hash].join("#");
    if (url === href) return full;
    retagged++;
    return `${open}${url.replace(/&/g, "&amp;")}${close}`;
  });
  return { html: out, retagged };
}

/**
 * Reescreve o HTML da anual. Pura: não lê nem escreve arquivo — os callers
 * (`publish-annual-kit.ts`, `build-annual-page.ts`, testes) montam `destaques`/`posts` a partir do
 * disco.
 */
export function relinkAnnualEditionHtml(
  html: string,
  destaques: readonly RelinkDestaque[],
  posts: readonly UnifiedCachedPost[],
  campaignOverride?: string,
  sourceOverride?: string,
  opts?: BuildRelinkOptions & { linksNaFonte?: readonly string[] },
  pageUrl?: (edition: string) => string | null,
): RelinkResult & {
  ambiguous: { url: string; editions: string[] }[];
  undecided: UndecidedDate[];
  unmapped: string[];
  /** Links `diar.ia.br/p/` que já vinham prontos e receberam o UTM do canal (#18172). */
  retagged: number;
  /** Links de `linksNaFonte` deixados na fonte, por ocorrência (#18179). Fora de `unmapped` e `naoMapeado`. */
  mantidos: string[];
} {
  const { urlToEdition, ambiguous } = buildUrlToEdition([...destaques]);
  const undecided: UndecidedDate[] = [];
  const editionUrl = makeAnnualEditionUrlResolver(posts, destaques, (u) => undecided.push(u), pageUrl);
  // Sem seções de serviço na anual: só os listados em `linksNaFonte` ficam de fora.
  const servicoUrls = new Set<string>((opts?.linksNaFonte ?? []).map(normUrl));
  const r = buildRelink(html, { urlToEdition, servicoUrls, editionUrl }, campaignOverride, sourceOverride, opts);
  // Sem `sourceOverride` não há canal a aplicar (o default do mensal é "clarice").
  const tagged = sourceOverride
    ? retagEditionPageLinks(
        r.html,
        { source: sourceOverride, medium: opts?.medium ?? "email", campaign: r.campaign },
        servicoUrls,
      )
    : { html: r.html, retagged: 0 };
  const mantidos: string[] = [];
  const unmapped: string[] = [];
  // Listado do nosso domínio também conta como mantido; só o externo conta como sem mapeamento.
  for (const href of anchorHrefs(tagged.html)) {
    if (servicoUrls.has(normUrl(href))) mantidos.push(href);
    else if (isExternalHref(href)) unmapped.push(href);
  }
  return { ...r, ...tagged, ambiguous, undecided, unmapped, mantidos };
}
