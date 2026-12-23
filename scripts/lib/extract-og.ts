/**
 * extract-og.ts (#1559 part B)
 *
 * Extrai Open Graph metadata (title, description, published_time) de HTML body.
 * Usado por fetch-websearch-batch.ts pra enriquecer artigos do Brave Search
 * com title/summary de melhor qualidade que o snippet do search engine.
 *
 * Trade-off: ~5s extra por query (3-5 fetches paralelos) — total ~15s a mais
 * na pipeline. Ainda 8× mais rápido que agents Haiku.
 *
 * Fetcher injectable (fetchFn) pra testes.
 */

import { decodeTextEntities } from "./decode-text-entities.ts"; // #14680
import { matchTagAttrEitherOrder, matchTextElement, MAX_META_CHARS } from "./html-linear.ts"; // #16380
import { safeFetch, readTextCapped } from "./safe-fetch.ts"; // #16379

const meta = (body: string, key: RegExp) =>
  matchTagAttrEitherOrder(body, { tag: /<meta/gi, key, value: /content=["']/gi });

export interface OgMetadata {
  title: string | null;
  description: string | null;
  publishedTime: string | null;
}

/**
 * Pure: extrai og:title, og:description, og:article:published_time de HTML.
 * Fallback pra <title> e <meta name="description"> quando OG ausente.
 *
 * Retorna `{ title: null, description: null, publishedTime: null }` quando
 * body é inválido. Caller decide fallback.
 */
export function extractOgFromBody(body: string): OgMetadata {
  try {
    // og:title primeiro, <title> como fallback
    const ogTitle =
      meta(body, /property=["']og:title["']/gi) ?? matchTextElement(body, /<title/gi, "</title>");

    // og:description primeiro, <meta name="description"> como fallback
    const ogDescription =
      meta(body, /property=["']og:description["']/gi) ?? meta(body, /name=["']description["']/gi);

    // og:article:published_time (mais comum em editorial sites)
    const publishedTime = meta(body, /property=["']article:published_time["']/gi);

    return {
      title: ogTitle ? decodeEntities(ogTitle.trim().slice(0, MAX_META_CHARS)) : null,
      description: ogDescription ? decodeEntities(ogDescription.trim().slice(0, MAX_META_CHARS)) : null,
      publishedTime: publishedTime ? publishedTime.trim() : null,
    };
  } catch {
    return { title: null, description: null, publishedTime: null };
  }
}

/**
 * Pure: decode HTML entities em title/description scraping. Delegado ao
 * decoder compartilhado (#14680): o anterior não cobria hex (`&#x27;`), e
 * `Google&#x27;s` chegou literal ao pool da edição 261203.
 */
function decodeEntities(s: string): string {
  return decodeTextEntities(s);
}

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

/**
 * Fetch URL + extract OG metadata. Retorna null em qualquer erro
 * (network, timeout, 4xx/5xx, body inválido). Caller usa snippet original
 * como fallback.
 */
export async function fetchOgMetadata(
  url: string,
  opts: { timeoutMs?: number; fetchFn?: typeof fetch } = {},
): Promise<OgMetadata | null> {
  const timeoutMs = opts.timeoutMs ?? 8000;
  const fetchFn = opts.fetchFn ?? fetch;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);

  try {
    const res = await safeFetch(
      url,
      {
        method: "GET",
        signal: ctrl.signal,
        headers: {
          "user-agent": BROWSER_UA,
          accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "accept-language": "pt-BR,pt;q=0.9,en;q=0.8",
        },
      },
      { fetchImpl: fetchFn },
    );

    if (res.status >= 400) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const body = await readTextCapped(res);
    return extractOgFromBody(body);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
