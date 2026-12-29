/**
 * fetch-sitemap.ts (#761)
 *
 * Helpers puros pra parsear sitemap.xml, filtrar por janela de publicação
 * via `lastmod`, e enriquecer cada entrada com title/description/excerpt
 * via fetch da página.
 *
 * Slot no pipeline: usado pelo `scripts/fetch-sitemap.ts` (CLI) que o
 * orchestrator stage-1 dispatcha quando a coluna RSS de `seed/sources.csv`
 * termina em `sitemap.xml`.
 */

import { parseSitemap, type SitemapEntry } from "./sitemap-parse.ts";
import { capArticles, type Article } from "./article-cap.ts";
// #2834: era byte-idêntico ao stripHtml de fetch-rss.ts — consolidado em
// strip-html.ts como stripHtmlBasic.
import { stripHtmlBasic as stripHtml } from "./strip-html.ts";
import { describeFeedHttpFailure } from "./anti-bot-challenge.ts";
import { safeFetch, readTextCapped, readFeedText } from "./safe-fetch.ts"; // #16379, #16380
import { matchElement, matchTagAttr, MAX_META_CHARS } from "./html-linear.ts"; // #16380

export { parseSitemap, type SitemapEntry };

export interface SitemapFetchResult {
  source: string;
  method: "sitemap";
  sitemap_url: string;
  articles: Article[];
  error?: string;
  /** #891: mesmo cap que fetch-rss — count de artigos cortados além do máximo. */
  truncated_by_cap?: number;
}

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_DAYS = 4;
const USER_AGENT = "DiariaBot/1.0 (+https://diar.ia.br)";

/**
 * #11401: data de publicação embutida no caminho (`/AAAA/MM/DD/`), comum em
 * changelog datado (ex.: `docs.replit.com/updates/2026/10/23/changelog`).
 * Retorna `AAAA-MM-DD` ou `null` se o caminho não tiver data válida.
 */
export function dateFromPath(loc: string): string | null {
  let pathname: string;
  try {
    pathname = new URL(loc).pathname;
  } catch {
    return null;
  }
  const m = pathname.match(/\/(\d{4})\/(\d{2})\/(\d{2})(?:\/|$)/);
  if (!m) return null;
  const iso = `${m[1]}-${m[2]}-${m[3]}`;
  const d = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== iso) return null;
  return iso;
}

/**
 * #11401: data efetiva de publicação de uma entrada. `lastmod` sobe quando a
 * página é reeditada ou retraduzida (no sitemap do docs.replit.com, o
 * changelog de 13/12/2024 tem `lastmod` de abril/2026) — então, se o caminho
 * traz a data, ela manda. `lastmod` só vale quando cai no mesmo dia da data do
 * caminho (é mais preciso que meia-noite) ou quando o caminho não tem data.
 * #17675: sem data no caminho, a que a página declara vence o `lastmod`.
 */
export function effectiveDate(entry: SitemapEntry): string | null {
  const pathDate = dateFromPath(entry.loc);
  if (!pathDate) return entry.published_time ?? entry.lastmod;
  if (entry.lastmod && entry.lastmod.slice(0, 10) === pathDate) return entry.lastmod;
  return `${pathDate}T00:00:00.000Z`;
}

/**
 * #11401: mantém só as entradas cujo caminho está sob `pathPrefix` (ex.:
 * `/updates` → `/updates/2026/10/23/changelog`, mas não `/pt/updates/...` nem
 * as páginas de documentação do mesmo sitemap). Prefixo vazio ou `/` → sem
 * filtro. Sem isso um sitemap de site de documentação inteiro (2,5 mil URLs,
 * centenas com `lastmod` recente) entraria como "artigo".
 */
export function filterByPathPrefix(
  entries: SitemapEntry[],
  pathPrefix: string | undefined,
): SitemapEntry[] {
  const prefix = (pathPrefix ?? "").replace(/\/+$/, "");
  if (!prefix) return entries;
  return entries.filter((e) => {
    let pathname: string;
    try {
      pathname = new URL(e.loc).pathname.replace(/\/+$/, "");
    } catch {
      return false;
    }
    return pathname.startsWith(prefix + "/");
  });
}

/**
 * Mantém entradas cuja data efetiva (`effectiveDate`: data do caminho, senão
 * `lastmod`) é >= `now - days*86400000`. Entradas sem data nenhuma são
 * descartadas — sitemap sem lastmod não é útil pra fetch janelado.
 */
export function filterByWindow(
  entries: SitemapEntry[],
  days: number,
  now: Date = new Date(),
): SitemapEntry[] {
  const cutoff = now.getTime() - days * 24 * 60 * 60 * 1000;
  return entries.filter((e) => {
    const date = effectiveDate(e);
    if (!date) return false;
    const t = new Date(date).getTime();
    if (Number.isNaN(t)) return false;
    return t >= cutoff;
  });
}

/**
 * Faz fetch da página de uma entrada e extrai title (`<title>` ou og:title),
 * description (meta description ou og:description), e o primeiro `<p>` (≤500 chars).
 * Em falha de rede/timeout, retorna a entrada inalterada (sem enriquecimento).
 */
export async function enrichEntry(
  entry: SitemapEntry,
  opts: { timeoutMs?: number } = {},
): Promise<SitemapEntry> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await safeFetch(entry.loc, {
      headers: { "User-Agent": USER_AGENT },
      signal: ctrl.signal,
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return entry;
    }
    const html = await readTextCapped(res);
    const meta = (key: RegExp) => matchTagAttr(html, { tag: /<meta/gi, key, value: /content=["']/gi });

    const title = stripHtml(
      meta(/property=["']og:title["']/gi) ?? matchElement(html, /<title/gi, /<\/title>/gi) ?? "",
    ).slice(0, MAX_META_CHARS);

    const description = stripHtml(
      meta(/property=["']og:description["']/gi) ?? meta(/name=["']description["']/gi) ?? "",
    ).slice(0, MAX_META_CHARS);

    const published = meta(/property=["']article:published_time["']/gi)?.trim();

    const paragraph = matchElement(html, /<p/gi, /<\/p>/gi);
    const body_excerpt = paragraph !== null ? stripHtml(paragraph).slice(0, 500) : undefined;

    return {
      ...entry,
      ...(title ? { title } : {}),
      ...(description ? { description } : {}),
      ...(body_excerpt ? { body_excerpt } : {}),
      ...(published && !Number.isNaN(Date.parse(published)) ? { published_time: published } : {}),
    };
  } catch {
    return entry;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Sites em que todo post declara `article:published_time` (conferido em
 * 29/12/2026: 180 de 180 páginas) → caminhos que não são post e não têm data.
 */
const PAGE_DATE_HOSTS = new Map([["www.anthropic.com", /^\/research\/team\//]]);
const MAX_UNREAD_PAGES = 3;

/**
 * #17675: em `PAGE_DATE_HOSTS`, página lida sem data fica fora. Página que não
 * abriu (sem `title`) fica com o `lastmod`, salvo se forem muitas: aí seriam
 * posts antigos reeditados em massa. `undatedPosts` conta os posts sem data,
 * lidos ou não: o site pode bloquear o bot ou tirar a tag, que nada garante.
 */
export function dropUndatedPages(entries: SitemapEntry[]): { kept: SitemapEntry[]; undatedPosts: number } {
  const undated = entries.filter(
    (e) => !e.published_time && URL.canParse(e.loc) && PAGE_DATE_HOSTS.has(new URL(e.loc).host),
  );
  const posts = undated.filter((e) => {
    const { host, pathname } = new URL(e.loc);
    return !PAGE_DATE_HOSTS.get(host)!.test(pathname);
  });
  const unread = posts.filter((e) => !e.title);
  const keep = new Set(unread.length > MAX_UNREAD_PAGES ? [] : unread);
  const drop = new Set(undated.filter((e) => !keep.has(e)));
  return { kept: entries.filter((e) => !drop.has(e)), undatedPosts: posts.length };
}

function entryToArticle(entry: SitemapEntry): Article {
  const title = entry.title ?? "";
  const summary = entry.description ?? entry.body_excerpt ?? "";
  return {
    url: entry.loc,
    title,
    published_at: effectiveDate(entry),
    summary,
  };
}

/**
 * Orquestra fetch sitemap → parse → filter por janela → enrich → mapeia
 * para o shape `Article` (mesmo do `fetch-rss.ts`).
 */
export async function fetchSitemapEntries(opts: {
  url: string;
  sourceName: string;
  days?: number;
  timeoutMs?: number;
  now?: Date;
  /** #11401: só entradas sob este caminho (ver `filterByPathPrefix`). */
  pathPrefix?: string;
}): Promise<SitemapFetchResult> {
  const days = opts.days ?? DEFAULT_DAYS;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const now = opts.now ?? new Date();

  // SSRF guard
  try {
    const parsed = new URL(opts.url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return {
        source: opts.sourceName,
        method: "sitemap",
        sitemap_url: opts.url,
        articles: [],
        error: `Unsupported URL scheme: ${parsed.protocol} (só http/https aceitos)`,
      };
    }
  } catch {
    return {
      source: opts.sourceName,
      method: "sitemap",
      sitemap_url: opts.url,
      articles: [],
      error: `Invalid URL: ${opts.url}`,
    };
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let xml: string;
  try {
    const res = await safeFetch(opts.url, {
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "application/xml, text/xml, */*",
      },
      signal: ctrl.signal,
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return {
        source: opts.sourceName,
        method: "sitemap",
        sitemap_url: opts.url,
        articles: [],
        error: describeFeedHttpFailure(res),
      };
    }
    xml = await readFeedText(res);
  } catch (e: unknown) {
    return {
      source: opts.sourceName,
      method: "sitemap",
      sitemap_url: opts.url,
      articles: [],
      error: e instanceof Error ? e.message : String(e),
    };
  } finally {
    clearTimeout(timer);
  }

  let entries: SitemapEntry[];
  try {
    entries = parseSitemap(xml);
  } catch (e) {
    return {
      source: opts.sourceName,
      method: "sitemap",
      sitemap_url: opts.url,
      articles: [],
      error: (e as Error).message,
    };
  }

  // #17675: janela por dia (UTC). Data de página ou de caminho é meia-noite, e o
  // corte em milissegundos perderia o dia-limite inteiro.
  const today = new Date(now.toISOString().slice(0, 10));
  const inWindow = filterByWindow(filterByPathPrefix(entries, opts.pathPrefix), days, today);
  const enriched = await Promise.all(
    inWindow.map((e) => enrichEntry(e, { timeoutMs })),
  );
  // #17675: reedição sobe o `lastmod` de página antiga; com a data da página, ela sai da janela.
  const { kept, undatedPosts } = dropUndatedPages(enriched);
  const articles = filterByWindow(kept, days, today).map(entryToArticle);
  if (undatedPosts > 0) {
    const reason = `${undatedPosts} post(s) do sitemap sem data de publicação (página não abriu ou perdeu a tag)`;
    console.error(`[fetch-sitemap] ${opts.sourceName}: ${reason}`);
    // Sem nenhum post legível, seria gravado como "empty" ou "ok", e o bloqueio
    // ou a mudança do site passaria por falta de novidade.
    if (!articles.some((a) => a.title)) {
      return { source: opts.sourceName, method: "sitemap", sitemap_url: opts.url, articles: [], error: reason };
    }
  }
  // #891: cap por source — sitemap pode ter centenas de URLs. Mesmo cap
  // que fetch-rss pra consistência. Articles já vêm filtrados por janela.
  const { capped, truncated } = capArticles(articles);
  if (truncated > 0) {
    console.error(
      `[fetch-sitemap] cap aplicado em ${opts.sourceName}: ${articles.length} → ${capped.length} (${truncated} cortados)`,
    );
  }

  return {
    source: opts.sourceName,
    method: "sitemap",
    sitemap_url: opts.url,
    articles: capped,
    ...(truncated > 0 ? { truncated_by_cap: truncated } : {}),
  };
}
