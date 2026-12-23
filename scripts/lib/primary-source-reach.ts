/**
 * primary-source-reach.ts (#16229)
 *
 * Alcance do bônus de fonte primária (`primary_source`, +10, #5665). O casamento
 * por caminho cadastrado deixava de fora posts oficiais publicados em outro
 * caminho (`openai.com/index/…`, com a OpenAI cadastrada em `/news/…`).
 * Decisão do editor (22/12/2026): todo post oficial de empresa com fonte
 * `Tipo=Primária` recebe o bônus, menos páginas fixas, documentação e relações
 * com investidores.
 *
 * Só alimenta `primary_source`: `resolveSourceBySpecificity` segue igual para
 * os demais consumidores.
 */

import { extractHostname, registrableDomain, registrableDomainFromHostname } from "./registrable-domain.ts";
import { resolveSourceBySpecificity, type SourcePrefixEntry } from "./use-melhor-sources.ts";

/** Hosts de muitos autores: neles só vale o caminho cadastrado no seed. */
const SHARED_DOMAINS = new Set([
  "github.com",
  "github.io",
  "gitlab.com",
  "huggingface.co",
  "medium.com",
  "substack.com",
  "youtube.com",
  "youtu.be",
]);

/** Subdomínios sem post da empresa (documentação, investidores, fórum, lojas e catálogos de terceiros). */
const NON_POST_SUBDOMAINS = new Set([
  "academy", "careers", "community", "discuss", "docs", "forum", "help",
  "investor", "investors", "ipo", "ir", "learn", "legal", "platform", "shop",
  "status", "store", "support", "webinar",
  "apps", "books", "catalog", "chat", "forums", "jobs", "marketplace", "music", "podcasts",
]);

/** Segmentos que, em qualquer posição do caminho, indicam documentação ou investidores. */
const NON_POST_ANYWHERE = new Set([
  "docs", "documentation", "download", "help", "investor", "investors", "investor-relations",
]);

/** Primeiro segmento de página fixa (produto, institucional, material de apoio). */
const FIXED_SECTIONS = new Set([
  "about", "academy", "api", "business", "careers", "chatgpt", "claude",
  "code-of-conduct", "company", "contact", "discover", "download", "downloads",
  "enterprise", "legal", "models", "pdf", "plans", "policies", "pricing",
  "privacy", "product", "products", "programs", "science", "solutions",
  "terms", "webinars",
]);

/** Comunicado de resultado financeiro: relações com investidores, mesmo na sala de imprensa. */
const FINANCIAL_RESULTS = /(^|-)(financial-results|quarterly-results|quarterly-earnings|earnings-(call|results))(-|$)/;

/** Domínios registráveis das fontes `Tipo=Primária` do seed, sem os compartilhados. */
export function primaryOfficialDomains(entries: SourcePrefixEntry[]): Set<string> {
  const domains = new Set<string>();
  for (const entry of entries) {
    if (!entry.primary) continue;
    const domain = registrableDomainFromHostname(entry.prefix.split("/")[0]);
    if (!SHARED_DOMAINS.has(domain)) domains.add(domain);
  }
  return domains;
}

/**
 * Pure: a URL tem cara de post (e não de home, listagem, página de produto,
 * documentação ou investidores). Slug solto na raiz precisa de 3+ palavras
 * (`/claude-opus-5-6-and-sonnet-5-6` é post; `/codex`, `/gpt-5` não).
 */
export function looksLikeOfficialPost(url: string): boolean {
  const host = extractHostname(url)?.replace(/^www\./, "");
  if (!host) return false;
  const subdomains = host.split(".").slice(0, -registrableDomainFromHostname(host).split(".").length);
  if (subdomains.some((label) => NON_POST_SUBDOMAINS.has(label))) return false;

  const segments = new URL(url).pathname.toLowerCase().split("/").filter(Boolean);
  // Prefixo de idioma (`/br/news/…`, `/pt-BR/index/…`).
  if (segments.length > 1 && /^[a-z]{2}(-[a-z0-9]{2,3})?$/.test(segments[0])) segments.shift();
  if (segments.length === 0) return false;
  if (segments.some((s) => NON_POST_ANYWHERE.has(s) || FINANCIAL_RESULTS.test(s))) return false;
  // Página de usuário (`replit.com/@nome/…`) e fluxo publicado por terceiro.
  if (/^(@|%40)/.test(segments[0])) return false;
  if (host === "n8n.io" && segments[0] === "workflows") return false;
  // No site principal da Apple, só a sala de imprensa publica post; o resto é produto.
  // `newsroom` pode vir depois de um prefixo de região (`/chde/newsroom/…`).
  if (host === "apple.com" && !segments.slice(0, 2).some((s, i) => s === "newsroom" && segments.length > i + 1)) return false;
  // História de cliente é post, mesmo sob a seção comercial.
  if (segments[0] === "business" && segments[1] === "customer-stories") return segments.length > 2;
  if (FIXED_SECTIONS.has(segments[0])) return false;
  return segments.length > 1 || segments[0].split("-").length >= 3;
}

/**
 * A URL conta como fonte primária? A fonte cadastrada mais específica decide
 * (ex.: `anthropic.com/institute`, `Tipo=Pesquisa`, não herda o domínio). Sem
 * fonte casando o caminho, vale o domínio oficial de uma fonte primária, desde
 * que a URL seja um post.
 */
export function isPrimarySourceUrl(
  url: string,
  entries: SourcePrefixEntry[],
  officialDomains: Set<string> = primaryOfficialDomains(entries),
): boolean {
  const source = resolveSourceBySpecificity(url, entries);
  if (source) return source.primary;
  const domain = registrableDomain(url);
  return domain !== null && officialDomains.has(domain) && looksLikeOfficialPost(url);
}
