/**
 * sitemap-parse.ts (#16379)
 *
 * Parte pura do `fetch-sitemap.ts`: parse do XML, sem rede. Os Workers importam
 * daqui, para o bundle não levar `safe-fetch.ts` (DNS e dispatcher do Node).
 * `fetch-sitemap.ts` reexporta.
 */

import { XMLParser } from "fast-xml-parser";

export interface SitemapEntry {
  loc: string;
  lastmod: string | null;
  title?: string;
  description?: string;
  body_excerpt?: string;
  /** `article:published_time` da página (só depois de `enrichEntry`). */
  published_time?: string;
}

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  alwaysCreateTextNode: false,
  trimValues: true,
  parseTagValue: false,
});

function coerceText(val: unknown): string {
  if (val == null) return "";
  if (typeof val === "string") return val;
  if (typeof val === "number") return String(val);
  if (typeof val === "object") {
    const obj = val as Record<string, unknown>;
    if ("#text" in obj) return coerceText(obj["#text"]);
  }
  return "";
}

/**
 * Parseia um sitemap.xml (formato `<urlset><url><loc/><lastmod/></url>...`)
 * e retorna a lista de entradas. Lança Error em XML malformado ou sem `<urlset>`.
 */
export function parseSitemap(xml: string): SitemapEntry[] {
  let parsed: unknown;
  try {
    parsed = xmlParser.parse(xml);
  } catch (e) {
    throw new Error(`sitemap XML inválido: ${(e as Error).message}`);
  }
  const root = parsed as Record<string, unknown>;
  const urlset = root.urlset as Record<string, unknown> | undefined;
  if (!urlset) {
    throw new Error("sitemap não tem <urlset> (formato esperado: sitemap.xml)");
  }
  const urls = Array.isArray(urlset.url)
    ? (urlset.url as unknown[])
    : urlset.url
      ? [urlset.url]
      : [];

  const entries: SitemapEntry[] = [];
  for (const u of urls) {
    const obj = u as Record<string, unknown>;
    const loc = coerceText(obj.loc).trim();
    if (!loc) continue;
    const lastmodRaw = coerceText(obj.lastmod).trim();
    entries.push({
      loc,
      lastmod: lastmodRaw || null,
    });
  }
  return entries;
}
