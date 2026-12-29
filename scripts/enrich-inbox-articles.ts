/**
 * enrich-inbox-articles.ts
 *
 * Resolves the metadata gap from #109: URLs submitted via the editorial
 * inbox enter the pipeline as synthetic articles with title="(inbox)" and
 * no summary. The writer (Stage 2) then skips them because there is no
 * verifiable content. This script bridges that gap: for each inbox URL
 * in the articles JSON, fetches the page and extracts og:title /
 * og:description / <title> / <meta name=description> as title + summary.
 *
 * Designed to slot in between `verify-accessibility.ts` (which already
 * resolves the final URL of shortened inbox links like share.google/*) and
 * `categorize.ts`. Pure helpers are exported for unit testing; the CLI
 * fetches over the network and writes the enriched JSON in place.
 *
 * Usage:
 *   npx tsx scripts/enrich-inbox-articles.ts \
 *     --in data/editions/260424/_internal/01-pool.json \
 *     [--timeout-ms 10000] [--concurrency 4] [--user-agent "Mozilla/5.0 (...)"]
 *
 * Input shape: array of { url, title?, summary?, flag?, source?, ... }
 * Behaviour: only entries that look unenriched (per `needsEnrichment`) get
 * fetched. Successful fetches replace title and/or summary in place.
 * Failures leave the article untouched and are logged on stderr.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { request } from "undici";
import { loadCachedBody } from "./lib/url-body-cache.ts";
import { normalizeItemTitle } from "./lib/strip-publisher-suffix.ts"; // #2140, #2664, #2672
import { sanitizeTrailingEllipsis } from "./lib/sanitize-description-ellipsis.ts"; // #2881
import { sanitizeDescriptionBoilerplate } from "./lib/sanitize-description-boilerplate.ts"; // #3196
import { parseArgs, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { shouldDiscardSummary } from "./lib/summary-matches-title.ts"; // #8594
import { logEvent } from "./lib/run-log.ts";
import { safeDispatcher, validateUrl, readUndiciTextCapped } from "./lib/safe-fetch.ts"; // #16379, #16380
import { matchElement, matchTagAttr, tagSegments, MAX_META_CHARS } from "./lib/html-linear.ts"; // #16380
import { isAmbiguousRedirectStubTitle, isRedirectStubTitle } from "./lib/placeholder-title-guard.ts"; // #10843, #10908
refuseDryRunEntrypoint(import.meta.url, "enrich-inbox-articles.ts"); // #17821

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface InboxArticle {
  url: string;
  title?: string | null;
  summary?: string | null;
  flag?: string;
  source?: string;
  [key: string]: unknown;
}

export interface PageMetadata {
  title: string | null;
  summary: string | null;
}

export interface EnrichOutcome {
  url: string;
  enriched: boolean;
  title_updated: boolean;
  summary_updated: boolean;
  reason?: string;
  cache_hit?: boolean;
}

export interface EnrichStats {
  cache_hits: number;
  cache_misses: number;
  /** #8594: URLs cujo summary foi descartado por não ter relação com título/URL. */
  summary_discarded?: string[];
  /** #8594: subset de summary_discarded cujo original foi restaurado (refetch não preencheu). */
  summary_restored?: string[];
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_CONCURRENCY = 4;
const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (compatible; DiariaBot/1.0; +https://diar.ia.br)"; // #4059: host de marca canônico

// ---------------------------------------------------------------------------
// Pure helpers — exported for tests
// ---------------------------------------------------------------------------

const PLACEHOLDER_TITLES = [
  "(inbox)",
  "(no title)",
  "(sem título)",
];

// #4102: título sintético de links extraídos de newsletter capturada (ver
// capture-newsletter-urls.ts / inject-inbox-urls.ts) — `(newsletter:{sender})`,
// ex: `(newsletter:"Lenny's Newsletter")`. Mesma classe de placeholder que
// "(inbox)", mas com conteúdo variável (nome do remetente) — precisa de regex,
// não de match literal na lista `PLACEHOLDER_TITLES`. Antes deste fix, nem
// `hasPlaceholderTitle` nem o `titleIsPlaceholder` local de `mergeMetadata`
// reconheciam esse padrão: mesmo quando o fetch de og:title tinha sucesso, o
// título placeholder NUNCA era substituído (o guard de "não sobrescrever
// título real" barrava a própria substituição que deveria acontecer).
const NEWSLETTER_PLACEHOLDER_RE = /^\(newsletter:/i;

/** Submissão do inbox editorial (network-eligible pro fetch de enrichment). */
export function isInboxArticle(article: InboxArticle): boolean {
  return (
    article.flag === "editor_submitted" ||
    // #4102: newsletter_extracted é um placeholder sintético igual ao inbox
    // (título nunca é conteúdo real) — merece a mesma garantia de fetch
    // incondicional em cache-miss, não o fallback bounded de "fonte regular".
    article.flag === "newsletter_extracted" ||
    article.source === "inbox"
  );
}

/**
 * Título placeholder — inclui os literais fixos ("(inbox)", "(no title)",
 * "(sem título)"), os prefixos `[INBOX]`/`(inbox` e o padrão de newsletter
 * capturada `(newsletter:...)` (#4102). Fonte única usada tanto pelo filtro
 * `needsEnrichment` quanto pelo guard de "não sobrescrever título real" em
 * `mergeMetadata` — duplicar esta lógica nos dois lugares foi exatamente
 * como o padrão `(newsletter:...)` escapou de ambos originalmente.
 */
function hasPlaceholderTitle(article: InboxArticle): boolean {
  const title = (article.title ?? "").trim();
  return (
    !title ||
    PLACEHOLDER_TITLES.includes(title.toLowerCase()) ||
    /^\[inbox\]/i.test(title) ||
    /^\(inbox/i.test(title) ||
    NEWSLETTER_PLACEHOLDER_RE.test(title) ||
    // #10843: título herdado de página-stub de redirect ("Document moved",
    // "301 Moved Permanently") — o artigo volta a ser re-buscado.
    isRedirectStubTitle(title) ||
    // #10908: a palavra solta ("Found", "Moved", "Redirect") saiu de
    // `isRedirectStubTitle` no #10881 item 4. Em submissão do inbox ela ainda
    // conta como placeholder — refaz o fetch e deixa o og:title (ou o assunto
    // do e-mail) substituir. Fonte regular fica de fora: lá é título de fonte.
    (isInboxArticle(article) && isAmbiguousRedirectStubTitle(title))
  );
}

/**
 * Quais artigos precisam de enrichment.
 * - **Inbox** (editor_submitted/source=inbox): título placeholder OU summary
 *   vazio (comportamento original #109).
 * - **Fonte regular** (#1696): título real MAS summary vazio. Itens de seção
 *   secundária (LANÇAMENTOS/RADAR) sem summary renderizam como título pelado
 *   (HF Blog / Nvidia blog às vezes não trazem snippet). Preenche og:description
 *   do body-cache. NÃO toca o título (só inbox tem título placeholder).
 *   Custo barato: o worker enriquece esses SÓ do cache (sem network — ver
 *   `isInboxArticle` gate no loop), e os bodies já foram cacheados no 1i.
 */
export function needsEnrichment(article: InboxArticle): boolean {
  const summary = (article.summary ?? "").trim();
  if (isInboxArticle(article)) {
    return hasPlaceholderTitle(article) || !summary;
  }
  // #1696: fonte regular com título real mas sem summary.
  return !hasPlaceholderTitle(article) && !summary;
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, n) => String.fromCharCode(parseInt(n, 16)));
}

function extractMetaContent(html: string, name: string, attr: "name" | "property"): string | null {
  // Match content quoted with " or ', and match the same quote on both sides
  // so apostrophes inside double-quoted values aren't treated as boundaries.
  const key = new RegExp(`${attr}=["']${name}["']`, "gi");
  const variants = [false, true].flatMap((valueFirst) =>
    [
      { value: /content="/gi, stop: /"/ },
      { value: /content='/gi, stop: /'/ },
    ].map((v) => ({ tag: /<meta/gi, key, ...v, valueFirst, allowEmpty: true })),
  );
  for (const spec of variants) {
    const value = matchTagAttr(html, spec);
    if (value !== null) {
      const cleaned = decodeHtmlEntities(value).trim();
      if (cleaned.length > 0) return cleaned;
    }
  }
  return null;
}

function extractTitleTag(html: string): string | null {
  const inner = matchElement(html, /<title/gi, /<\/title>/gi);
  if (inner === null) return null;
  // Collapse whitespace; many sites pad <title> with newlines.
  const cleaned = decodeHtmlEntities(inner).replace(/\s+/g, " ").trim();
  return cleaned.length > 0 ? cleaned : null;
}

function rawPageTitle(html: string): string | null {
  return (
    extractMetaContent(html, "og:title", "property") ??
    extractMetaContent(html, "twitter:title", "name") ??
    extractTitleTag(html)
  );
}

/**
 * #10843: o HTML é uma página-stub de redirect (título "Document moved",
 * "301 Moved Permanently", "Redirecting..."). Usado para descartar um body
 * desses vindo do cache intra-edição e refazer o fetch (que segue redirects).
 */
export function isRedirectStubHtml(html: string): boolean {
  return isRedirectStubTitle(rawPageTitle(html));
}

/**
 * #10929 item 3: stub de redirect PARA ESTE artigo. Em submissão do inbox
 * (`isInboxArticle`), a palavra solta "Found"/"Moved"/"Redirect" como título
 * da página também conta — mesma regra de `hasPlaceholderTitle`. Sem isso, um
 * body cacheado com `<title>Found</title>` era aceito como cache hit, o
 * "Found" virava o título e o fallback para o assunto do e-mail era pulado.
 * Fonte regular segue só com o stub inequívoco (`isRedirectStubHtml`).
 */
export function isRedirectStubHtmlForArticle(html: string, article: InboxArticle): boolean {
  return isRedirectStubHtml(html) || (isInboxArticle(article) && isAmbiguousRedirectStubTitle(rawPageTitle(html)));
}

/**
 * #10843 (C): destino de `<meta http-equiv="refresh" content="N; url=...">`,
 * resolvido contra `baseUrl`. Só aceita refresh "de redirect" (delay ≤
 * META_REFRESH_MAX_DELAY_S e com url) — refresh periódico de portal
 * (`content="300"`, sem url, ou apontando para a própria página) devolve null.
 */
export const META_REFRESH_MAX_DELAY_S = 10;

export function extractMetaRefreshUrl(html: string, baseUrl: string): string | null {
  let tag: string | undefined;
  for (const { start, gt } of tagSegments(html, /<meta/gi)) {
    if (gt === -1) break;
    const candidate = html.slice(start, gt + 1);
    if (/http-equiv\s*=\s*["']?refresh/i.test(candidate)) {
      tag = candidate;
      break;
    }
  }
  if (!tag) return null;
  const content =
    tag.match(/content\s*=\s*"([^"]*)"/i)?.[1] ??
    tag.match(/content\s*=\s*'([^']*)'/i)?.[1] ??
    tag.match(/content\s*=\s*([^\s>]+)/i)?.[1];
  // Teto: a regex abaixo retrocede em espaço longo, e refresh real é curto.
  if (!content || content.length > 4096) return null;
  const m = decodeHtmlEntities(content).match(
    /^\s*(\d+(?:\.\d+)?)\s*[;,]\s*(?:url\s*=\s*)?["']?([^"']+?)["']?\s*$/i,
  );
  if (!m || Number(m[1]) > META_REFRESH_MAX_DELAY_S) return null;
  try {
    const target = new URL(m[2], baseUrl).toString();
    return target === new URL(baseUrl).toString() ? null : target;
  } catch {
    return null;
  }
}

/**
 * Extracts the strongest available title and summary from raw HTML.
 * Priority for both fields: og:* > twitter:* > <title> / meta description.
 */
export function extractMetadata(html: string): PageMetadata {
  const rawTitle = rawPageTitle(html);
  // #10843: `<title>` de stub de redirect ("Document moved") não é título do
  // artigo — devolve null para cair nos fallbacks (submitted_subject, placeholder
  // + guards) em vez de virar o título publicado.
  const title = isRedirectStubTitle(rawTitle) ? null : rawTitle;

  const summary =
    extractMetaContent(html, "og:description", "property") ??
    extractMetaContent(html, "twitter:description", "name") ??
    extractMetaContent(html, "description", "name");

  return { title: title?.slice(0, MAX_META_CHARS) ?? null, summary: summary?.slice(0, MAX_META_CHARS) ?? null };
}

/**
 * Returns a new article merging extracted metadata with the existing one.
 * Existing non-placeholder fields are preserved (defensive: do not clobber
 * editor-curated titles even on enrichable articles).
 */
export function mergeMetadata(
  article: InboxArticle,
  meta: PageMetadata,
): { article: InboxArticle; titleUpdated: boolean; summaryUpdated: boolean } {
  const out: InboxArticle = { ...article };
  let titleUpdated = false;
  let summaryUpdated = false;

  // #4102: reusa hasPlaceholderTitle (fonte única) em vez de duplicar a regex
  // aqui — a duplicação anterior (sem o padrão `(newsletter:...)`) foi
  // exatamente o motivo do bug: mesmo com fetch bem-sucedido, este guard
  // achava que o título já era "real" e recusava a substituição.
  const titleIsPlaceholder = hasPlaceholderTitle(article);

  if (meta.title && titleIsPlaceholder) {
    out.title = meta.title;
    titleUpdated = true;
  }

  const currentSummary = (article.summary ?? "").trim();
  if (meta.summary && !currentSummary) {
    // #3196: strip navigation boilerplate ("Leia mais:" + everything after)
    // and fix glued acronym+date artifacts BEFORE the #2881 trailing-ellipsis
    // sanitizer — the boilerplate cut can itself create a new trailing
    // ellipsis (e.g. "...radiografia de…" after cutting at "Leia mais:"),
    // which sanitizeTrailingEllipsis then cleans up.
    const boilerplateStripped = sanitizeDescriptionBoilerplate(meta.summary);
    // #2881: sources often truncate their OWN meta-description with an
    // ellipsis. That's not our truncation — sanitize before it leaks into
    // the final email as if the sentence had been cut mid-way.
    const sanitized = sanitizeTrailingEllipsis(boilerplateStripped);
    if (sanitized) {
      out.summary = sanitized;
      summaryUpdated = true;
    }
    // else: nothing usable left after sanitization (pure boilerplate) —
    // leave summary unset. `secondary-items-have-summary` (#2545) flags the
    // missing description explicitly instead of publishing an empty string.
  }

  return { article: out, titleUpdated, summaryUpdated };
}

/**
 * #1641: fallback de título quando o fetch da página falha. URLs com proteção
 * anti-bot (DeepSeek, VentureBeat) bloqueiam o GET → sem og:title/<title>, o
 * artigo ficaria com placeholder e seria DROPADO na categorização. O editor
 * enviou esse link pelo inbox com um assunto (`submitted_subject`); usamos esse
 * assunto como título em vez de descartar. Retorna o título recuperado, ou null
 * quando não há subject aproveitável (ou o artigo já tem título bom).
 *
 * Pure — exportado pra teste.
 */
export function titleFromSubmittedSubject(article: InboxArticle): string | null {
  if (!needsEnrichment(article)) return null; // título atual já é bom
  // #9250: link extraído de newsletter capturada NÃO herda o assunto do
  // e-mail — o assunto descreve a edição da newsletter inteira (várias
  // histórias), não este link específico. Caso real 261001: 7min.ai virou
  // LANÇAMENTO "S-1 da Anthropic revela prejuízo..." apontando pra
  // openai.com/index/introducing-gpt-6-1-sol. Sem título da página de
  // destino, o item fica com placeholder e cai nos guards de placeholder
  // (#4102) em vez de ganhar um título falso.
  if (article.flag === "newsletter_extracted") return null;
  let cleaned =
    typeof article.submitted_subject === "string" ? article.submitted_subject.trim() : "";
  // Tira prefixos empilhados em qualquer ordem: "[INBOX] Re: ...", "Fwd: ...".
  const PREFIX_RE = /^\s*(?:\[inbox\]|(?:re|fwd?|enc|res):)\s*/i;
  while (PREFIX_RE.test(cleaned)) cleaned = cleaned.replace(PREFIX_RE, "").trim();
  return cleaned.length > 0 ? cleaned : null;
}

// ---------------------------------------------------------------------------
// Network — fetch HTML with timeout
// ---------------------------------------------------------------------------

/**
 * #10843: teto de saltos de redirect (HTTP 3xx + meta refresh somados).
 * O `request` do undici NÃO segue redirect — antes deste fix a resposta 3xx
 * era parseada e o `<title>` do stub ("Document moved") virava o título.
 */
export const MAX_REDIRECTS = 5;

export async function fetchHtml(
  url: string,
  timeoutMs: number,
  userAgent: string,
  maxRedirects: number = MAX_REDIRECTS,
): Promise<string | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    let current = url;
    for (let hop = 0; hop <= maxRedirects; hop++) {
      if (validateUrl(current) !== null) return null; // #16379: cada salto, inclusive meta refresh
      const res = await request(current, {
        method: "GET",
        dispatcher: safeDispatcher,
        signal: ctrl.signal,
        headers: { "user-agent": userAgent, accept: "text/html,*/*" },
      });
      if (res.statusCode >= 300 && res.statusCode < 400) {
        const loc = res.headers.location;
        const location = Array.isArray(loc) ? loc[0] : loc;
        await res.body.dump().catch(() => {});
        if (!location) return null; // 304/3xx sem Location: nada a seguir
        try {
          current = new URL(location, current).toString();
        } catch {
          return null;
        }
        continue;
      }
      if (res.statusCode >= 400) {
        await res.body.dump().catch(() => {});
        return null;
      }
      const body = await readUndiciTextCapped(res.body);
      // #10843 (C): página 200 que só redireciona via meta refresh (ex:
      // "Redirecting..." do blog.google). Só segue quando a página não tem
      // título utilizável — artigo real com refresh periódico fica como está.
      if (extractMetadata(body).title === null) {
        const refresh = extractMetaRefreshUrl(body, current);
        if (refresh) {
          current = refresh;
          continue;
        }
      }
      return body;
    }
    return null; // saltos esgotados — nunca devolve o stub do último 3xx
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

export interface EnrichOptions {
  timeoutMs?: number;
  concurrency?: number;
  userAgent?: string;
}

/**
 * #2545: cap de fallback fetches para non-inbox cache-miss. Limita o custo de
 * rede a no máximo N GETs por edição, mesmo que haja muitos cache-misses.
 * Valor conservador: típico é <5 cache-misses por edição (itens secundários que
 * não passaram pelo 1i com body persistido). 10 garante cobertura sem blast.
 */
export const NON_INBOX_FALLBACK_FETCH_CAP = 10;

/**
 * Pure-ish: takes a list of articles and a fetcher (so tests can mock).
 * Returns mutated articles + per-URL outcomes.
 *
 * `bodiesDir` (#717 hyp 7): when set, the worker reads the HTML from the
 * intra-edição body cache populated by `verify-accessibility.ts` before
 * falling back to the network fetcher. The same URL was already fetched in
 * step 1i, so the cache hit eliminates a duplicate GET. Disabled when null.
 *
 * `nonInboxFallbackFetchCap` (#2545): cap de fallback fetches para non-inbox
 * com summary vazio e cache-miss. Default = NON_INBOX_FALLBACK_FETCH_CAP.
 * Bounded: tipicamente <5/edição — evita blast em caso de cache frio.
 */
export async function enrichArticles(
  articles: InboxArticle[],
  fetcher: (url: string) => Promise<string | null>,
  opts: { concurrency?: number; bodiesDir?: string | null; nonInboxFallbackFetchCap?: number } = {},
): Promise<{ articles: InboxArticle[]; outcomes: EnrichOutcome[]; stats: EnrichStats }> {
  const concurrency = opts.concurrency ?? DEFAULT_CONCURRENCY;
  const bodiesDir = opts.bodiesDir ?? null;
  const fallbackCap = opts.nonInboxFallbackFetchCap ?? NON_INBOX_FALLBACK_FETCH_CAP;
  const outcomes: EnrichOutcome[] = [];
  const stats: EnrichStats = { cache_hits: 0, cache_misses: 0 };
  const out = articles.map((a) => ({ ...a }));

  // #8594: summary de OUTRA matéria (digest " · ", resumo trocado) nunca deve
  // chegar ao gate. Só fonte regular (inbox é curadoria do editor). Descartar
  // deixa o summary vazio → needsEnrichment → refetch (og:description) ou
  // `secondary-items-have-summary` no Stage 4.
  for (const a of out) {
    if (isInboxArticle(a) || !(a.summary ?? "").trim()) continue;
    const d = shouldDiscardSummary(
      { title: a.title, url: a.url, summary: a.summary },
      out.map((o) => ({ title: o.title, url: o.url })),
    );
    if (d.discard) {
      a.summary_rejected = a.summary; // original guardado: restaurado se o refetch falhar
      a.summary = "";
      (stats.summary_discarded ??= []).push(a.url);
    }
  }

  const targets = out
    .map((a, i) => ({ idx: i, article: a }))
    .filter(({ article }) => needsEnrichment(article));

  let cursor = 0;
  // #2545: contador compartilhado de fallback fetches para non-inbox. Protegido
  // por event-loop (JavaScript single-threaded) — sem race entre workers.
  let nonInboxFallbackFetchCount = 0;

  async function worker(): Promise<void> {
    while (cursor < targets.length) {
      const job = targets[cursor++];
      let html: string | null = null;
      let cacheHit = false;
      if (bodiesDir !== null) {
        const cached = loadCachedBody(bodiesDir, job.article.url);
        // #10843: body cacheado que é stub de redirect conta como cache-miss —
        // o fetch de rede segue o redirect até a página real.
        // #10929: no inbox, a palavra solta ("Found") também conta como stub.
        if (cached !== null && !isRedirectStubHtmlForArticle(cached, job.article)) {
          html = cached;
          cacheHit = true;
          stats.cache_hits++;
        } else {
          stats.cache_misses++;
        }
      }
      // Inbox: sempre faz network fetch em cache-miss (comportamento original #109).
      // Non-inbox: #2545 — fallback bounded (cap) para artigos secundários sem summary
      // que tiveram cache-miss. Custo limitado: só os cache-misses (tipicamente <5/edição)
      // e apenas até o cap (NON_INBOX_FALLBACK_FETCH_CAP). Antes (#1696) era cache-only
      // e summary ficava vazio silenciosamente; agora tenta 1 GET curto pra og:description.
      if (html === null) {
        if (isInboxArticle(job.article)) {
          html = await fetcher(job.article.url);
        } else if (nonInboxFallbackFetchCount < fallbackCap) {
          // #2545: fallback bounded para non-inbox
          nonInboxFallbackFetchCount++;
          html = await fetcher(job.article.url);
        }
      }
      if (!html) {
        // Non-inbox cache-only sem fallback (cap esgotado ou bodiesDir nulo):
        // registra o skip (summary fica vazio — será detectado pelo lint
        // secondary-items-have-summary no Stage 4).
        if (!isInboxArticle(job.article)) {
          const capExhausted = nonInboxFallbackFetchCount >= fallbackCap;
          outcomes.push({
            url: job.article.url,
            enriched: false,
            title_updated: false,
            summary_updated: false,
            reason: capExhausted ? "cache_miss_cap_exhausted_non_inbox" : "cache_miss_skipped_non_inbox",
            ...(bodiesDir !== null ? { cache_hit: false } : {}),
          });
          continue;
        }
        // #1641: fetch falhou (anti-bot) — recupera o título do submitted_subject
        // antes de desistir, evitando o drop na categorização.
        const recovered = titleFromSubmittedSubject(job.article);
        if (recovered) {
          out[job.idx] = { ...job.article, title: recovered };
          outcomes.push({
            url: job.article.url,
            enriched: true,
            title_updated: true,
            summary_updated: false,
            reason: "title_from_submitted_subject",
          });
        } else {
          outcomes.push({
            url: job.article.url,
            enriched: false,
            title_updated: false,
            summary_updated: false,
            reason: "fetch_failed",
          });
        }
        continue;
      }
      const meta = extractMetadata(html);
      // #10929: página (de rede) ainda com título de stub ambíguo numa
      // submissão do inbox → não é título do artigo; cai no assunto do e-mail.
      if (isInboxArticle(job.article) && isAmbiguousRedirectStubTitle(meta.title)) meta.title = null;
      if (!meta.title && !meta.summary) {
        // #1641: página acessível mas sem metadata extraível — mesmo fallback.
        const recovered = titleFromSubmittedSubject(job.article);
        if (recovered) {
          out[job.idx] = { ...job.article, title: recovered };
          outcomes.push({
            url: job.article.url,
            enriched: true,
            title_updated: true,
            summary_updated: false,
            reason: "title_from_submitted_subject",
            ...(cacheHit ? { cache_hit: true } : {}),
          });
        } else {
          outcomes.push({
            url: job.article.url,
            enriched: false,
            title_updated: false,
            summary_updated: false,
            reason: "no_metadata_found",
            ...(cacheHit ? { cache_hit: true } : {}),
          });
        }
        continue;
      }
      const merged = mergeMetadata(job.article, meta);
      // #3628: `merged.titleUpdated` significa que `mergeMetadata` acabou de
      // substituir um título PLACEHOLDER pelo og:title/<title> da página —
      // ou seja, o texto vem da FONTE (og:title do site), não do editor. Esse
      // texto carrega o mesmo risco de sufixo de veículo (" | OpenAI",
      // " - Exame") que qualquer artigo de imprensa, então normaliza ANTES do
      // fallback de submitted_subject abaixo (que é editorial e nunca deve
      // ser tocado). Captura o snapshot aqui porque `merged.titleUpdated`
      // continua fixo mesmo que o texto seja sobrescrito depois.
      const titleCameFromFetchedMetadata = merged.titleUpdated;
      if (titleCameFromFetchedMetadata && typeof merged.article.title === "string") {
        merged.article.title = normalizeItemTitle(merged.article.title, merged.article.url); // url: #10313
      }
      // #1641: metadata veio só com summary (sem title) e o título seguiu
      // placeholder — recupera do submitted_subject pra não dropar na categorização.
      if (!merged.titleUpdated && needsEnrichment(merged.article)) {
        const recovered = titleFromSubmittedSubject(merged.article);
        if (recovered) merged.article.title = recovered;
      }
      // #2140, #2664, #2672: normalização de título — aplicado AQUI (dentro do worker),
      // SOMENTE em artigos de imprensa (não-inbox), cobrindo o caso onde o título de
      // ENTRADA já era real (não-placeholder, ex: RSS com summary vindo do cache) e
      // por isso não passou pelo branch `titleCameFromFetchedMetadata` acima. Títulos
      // editoriais/inbox (curados pelo editor ou recuperados de submitted_subject)
      // continuam preservados aqui — a normalização deles, quando aplicável, já
      // aconteceu no branch de metadata-fetched acima.
      // Aplica: strip de sufixo de veículo (` | `, ` - `, ` — `) + strip de ponto final.
      // Aplicar antes de gravar em `out` para que `title_updated` reflita o estado
      // final correto, sem a obsolescência que existia no passo pós-loop.
      if (!isInboxArticle(job.article) && typeof merged.article.title === "string") {
        merged.article.title = normalizeItemTitle(merged.article.title, merged.article.url); // url: #10313
      }
      out[job.idx] = merged.article;
      const titleUpdated =
        merged.titleUpdated ||
        (out[job.idx].title !== job.article.title &&
          typeof out[job.idx].title === "string");
      outcomes.push({
        url: job.article.url,
        enriched: titleUpdated || merged.summaryUpdated,
        title_updated: titleUpdated,
        summary_updated: merged.summaryUpdated,
        ...(cacheHit ? { cache_hit: true } : {}),
      });
    }
  }

  const workers = Array.from({ length: Math.max(1, concurrency) }, () => worker());
  await Promise.all(workers);

  // #2140, #2664, #2672: normalização de título nos artigos NÃO processados pelo
  // worker (needsEnrichment=false — ex: artigos RSS com título real + summary já
  // preenchido). Estes não passaram pelo loop acima, então a normalização ainda
  // não foi aplicada. Normaliza: sufixo de veículo (` | `, ` - `, ` — `) + ponto final.
  //
  // ESCOPO INTENCIONAL: iteramos sobre `out` completo (não só `targets`) para
  // cobrir artigos de imprensa que foram pulados por já terem título + summary
  // (needsEnrichment=false). Um futuro mantedor que restrinja ao `targets` quebraria
  // silenciosamente a cobertura desses artigos RSS — daí o loop sobre `out`.
  //
  // GATE DE ORIGEM: títulos editoriais (inbox / editor_submitted / submitted_subject)
  // NUNCA são normalizados — o invariante "NÃO toca o título" de mergeMetadata é
  // respeitado aqui também. Só artigos de imprensa (fontes regulares, RSS, discovery)
  // passam pela normalização.
  // Passagem final de normalização sobre TODO o `out`. Cobre os casos que o
  // worker NÃO normaliza:
  //   (a) artigos não-target (needsEnrichment=false — ex: RSS já com título +
  //       summary), que nunca entraram no worker;
  //   (b) #2664/#2672 follow-up: targets que SAÍRAM do worker por `continue`
  //       precoce (fetch anti-bot falhou ou página sem metadata extraível) ANTES
  //       da normalização interna (linha ~425). Nesses casos `out[idx].title`
  //       ainda é o título cru do RSS/feed — exatamente onde vivem o sufixo de
  //       veículo (` - Canaltech`) e o ponto final que #2664/#2672 removem. E
  //       fetch anti-bot falha JUSTAMENTE em sites tipo Canaltech, então não é
  //       hipotético.
  // `normalizeItemTitle` é idempotente + @pure: targets já normalizados pelo
  // worker dão no-op aqui (`normalized === title`), sem dupla normalização nem
  // outcome duplicado.
  // GATE DE ORIGEM: títulos editoriais (inbox / editor_submitted / recuperados
  // de submitted_subject) NUNCA são normalizados.
  // #8594: refetch não preencheu → restaura o original (nunca deixa item vazio
  // por causa do guard; o lint warn-only segue avisando o editor).
  for (const a of out) {
    if (typeof a.summary_rejected !== "string") continue;
    if (!(a.summary ?? "").trim()) {
      a.summary = a.summary_rejected;
      (stats.summary_restored ??= []).push(a.url);
      delete a.summary_rejected;
    }
  }

  const targetIdxSet = new Set(targets.map((t) => t.idx));
  for (let i = 0; i < out.length; i++) {
    const article = out[i];
    // Pula artigos editoriais — nunca normalizar títulos curados pelo editor.
    if (isInboxArticle(article)) continue;
    if (typeof article.title !== "string" || !article.title) continue;
    const normalized = normalizeItemTitle(article.title, article.url); // url: #10313
    if (normalized === article.title) continue; // já normalizado (worker) ou sem mudança
    article.title = normalized;
    if (targetIdxSet.has(i)) {
      // Target que saiu por `continue` precoce no worker (fetch-fail / sem
      // metadata): o título cru é corrigido AQUI. NÃO empurra outcome novo — o
      // artigo já tem um outcome do worker (ex: fetch_failed / cache_miss_*);
      // só garantimos o título final limpo, sem inflar a contagem de outcomes.
      continue;
    }
    outcomes.push({
      url: article.url,
      enriched: true,
      title_updated: true,
      summary_updated: false,
      reason: "normalize_item_title",
    });
  }

  return { articles: out, outcomes, stats };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

interface CliFlags {
  in: string;
  timeoutMs: number;
  concurrency: number;
  userAgent: string;
  bodiesDir: string | null;
}

function parseCliFlags(argv: string[]): CliFlags {
  const { values: flags } = parseArgs(argv);
  if (!flags.in) {
    console.error(
      "Usage: enrich-inbox-articles.ts --in <articles.json> [--timeout-ms N] [--concurrency N] [--user-agent S] [--bodies-dir <path>]",
    );
    process.exit(1);
  }
  return {
    in: flags.in,
    timeoutMs: Number(flags["timeout-ms"] ?? DEFAULT_TIMEOUT_MS),
    concurrency: Number(flags.concurrency ?? DEFAULT_CONCURRENCY),
    userAgent: flags["user-agent"] ?? DEFAULT_USER_AGENT,
    bodiesDir: flags["bodies-dir"] ?? null,
  };
}

async function main(): Promise<void> {
  const cli = parseCliFlags(process.argv.slice(2));
  const path = resolve(process.cwd(), cli.in);
  const raw = readFileSync(path, "utf8");
  const parsed = JSON.parse(raw);

  // Accept either a bare array or { articles: [] } or a buckets-style object
  // with editor_submitted articles inside.
  let articles: InboxArticle[];
  let writeBack: (enriched: InboxArticle[]) => unknown;

  if (Array.isArray(parsed)) {
    articles = parsed as InboxArticle[];
    writeBack = (e) => e;
  } else if (Array.isArray(parsed?.articles)) {
    articles = parsed.articles as InboxArticle[];
    writeBack = (e) => ({ ...parsed, articles: e });
  } else {
    console.error(
      "enrich-inbox-articles: input JSON must be an array or have an `articles` array",
    );
    process.exit(1);
  }

  const { articles: enriched, outcomes, stats } = await enrichArticles(
    articles,
    (url) => fetchHtml(url, cli.timeoutMs, cli.userAgent),
    { concurrency: cli.concurrency, bodiesDir: cli.bodiesDir },
  );

  writeFileSync(path, JSON.stringify(writeBack(enriched), null, 2), "utf8");

  // #8594: edição vem de --edition ou do path (data/editions/[AAMM/]AAMMDD/...).
  const flagEdition = parseArgs(process.argv.slice(2)).values.edition;
  const edition =
    (flagEdition && /^\d{6}$/.test(flagEdition) ? flagEdition : null) ??
    path.replace(/\\/g, "/").match(/\/editions\/(?:\d{4}\/)?(\d{6})(?:\/|$)/)?.[1] ??
    null;
  const restored = new Set(stats.summary_restored ?? []);
  for (const url of stats.summary_discarded ?? []) {
    logEvent({
      edition,
      stage: 1,
      agent: "enrich-inbox-articles",
      level: "warn",
      message: `summary descartado (troca de matéria): ${url}${restored.has(url) ? " — restaurado (refetch não preencheu)" : ""}`,
      details: { url, reason: "summary_title_mismatch", restored: restored.has(url), issue: 8594 },
    });
  }
  // #8594: estatísticas do guard num sidecar enriched.json ao lado da entrada.
  writeFileSync(
    resolve(dirname(path), "enriched.json"),
    JSON.stringify({ edition, summary_discarded: stats.summary_discarded ?? [], summary_restored: stats.summary_restored ?? [] }, null, 2),
    "utf8",
  );

  const enrichedCount = outcomes.filter((o) => o.enriched).length;
  const failed = outcomes.filter((o) => !o.enriched).length;

  if (cli.bodiesDir !== null) {
    const total = stats.cache_hits + stats.cache_misses;
    const hitPct = total > 0 ? Math.round((stats.cache_hits / total) * 100) : 0;
    console.error(
      `[enrich] body-cache: ${stats.cache_hits}/${total} hit (${hitPct}%) — fetches evitados`,
    );
  }

  process.stdout.write(
    JSON.stringify(
      {
        in: cli.in,
        considered: outcomes.length,
        enriched: enrichedCount,
        failed,
        cache_hits: stats.cache_hits,
        cache_misses: stats.cache_misses,
        summary_discarded: stats.summary_discarded ?? [],
        summary_restored: stats.summary_restored ?? [],
        outcomes,
      },
      null,
      2,
    ) + "\n",
  );
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    console.error("enrich-inbox-articles error:", err);
    process.exit(1);
  });
}
