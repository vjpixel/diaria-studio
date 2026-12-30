import { readFileSync, writeFileSync } from "node:fs";
import { request } from "undici";
import puppeteer, { type Browser } from "puppeteer";
import { CONFIG } from "./lib/config.ts";
import { canonicalize, extractHost } from "./lib/url-utils.ts";
import { logEvent } from "./lib/run-log.ts";
import { loadCachedBody, saveCachedBody } from "./lib/url-body-cache.ts";
import {
  loadCache as loadVerifyCache,
  saveCache as saveVerifyCache,
  getCached as getVerifyCached,
  setCached as setVerifyCached,
  isCacheableVerdict,
  DEFAULT_TTL_MS,
  MAX_CACHED_BODY_SIZE,
} from "./lib/url-verify-cache.ts";
import type { VerifyOptions } from "./lib/verify-options.ts";
import { isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { runCli } from "./lib/cli-exit.ts";
import { extractDateFromBody } from "./lib/extract-date.ts"; // #1554 P2 — populate published_date inline
import { extractPageSection } from "./lib/page-section.ts"; // #16640
import { assessPaywallPreview } from "./lib/diaria/paywall-preview.ts"; // #12645
import { htmlToText } from "./fetch-source-text.ts"; // #12645
import {
  safeFetch,
  safeDispatcher,
  validateUrl,
  readUndiciTextCapped,
  MAX_HTML_BYTES,
} from "./lib/safe-fetch.ts"; // #16379, #16380
import { guardBrowserPage } from "./lib/safe-browser.ts"; // #16379
import { chromeLaunchOptions } from "./lib/chrome-launch.ts"; // #16379
import { matchElement, matchTagAttrEitherOrder, matchTextElement, stripTagsQuoted } from "./lib/html-linear.ts"; // #16380
import { isVideoUrl } from "./lib/video-youtube-resolve.ts"; // #3288: fonte única — antes duplicada byte-a-byte aqui e em launch-heuristics.ts
refuseDryRunEntrypoint(import.meta.url, "verify-accessibility.ts"); // #17821

// #717 hypothesis #3: concorrência do browser fallback. Default 4 — Puppeteer
// roda múltiplas tabs no mesmo browser sem problema; serial era ~7-8s/url ×
// 200+ urls = grande parte dos 22min do verify em 260506. Set via
// --browser-concurrency N.
const DEFAULT_BROWSER_CONCURRENCY = 4;

const PAYWALL_DOMAINS = new Set([
  "fortune.com",
  "bloomberg.com",
  "ft.com",
  "wsj.com",
  "nytimes.com",
  "theinformation.com",
  "businessinsider.com",
  "economist.com",
]);

// Domínios que retornam anti-bot em crawlers mas são acessíveis a usuários humanos.
// Quando esses sites retornam 403/406/405 ou timeout, o verdict vira `anti_bot`
// em vez de `blocked`, e o artigo permanece no pool com flag `access_uncertain`
// (#320, #899).
const TRUSTED_PUBLISHERS = new Set([
  "anthropic.com",
  "openai.com",
  "venturebeat.com",
  "techcrunch.com",
  "theverge.com",
  "reuters.com",
  "wired.com",
  "ai.meta.com",
  "blog.google",
  "deepmind.google",
  "deepmind.com",
  "microsoft.com",
  "blogs.microsoft.com",
  "blogs.nvidia.com",
  // #899: tier-1 generalistas com cobertura editorial relevante de IA.
  // Esses sites bloqueiam HEAD/bots por default (406/403) mas são fontes
  // confiáveis pro editor — bypass HEAD e tenta GET com UA browser-like
  // antes de classificar como bloqueado.
  "theguardian.com",
  "bbc.com",
  "bbc.co.uk",
  "bloomberg.com",
  "ft.com",
  "wsj.com",
  "nytimes.com",
  "arstechnica.com",
  "ieee.org",
  "spectrum.ieee.org",
  "economist.com",
  "mittechreview.com.br",
  "technologyreview.com",
]);

// URL shorteners e redirecionadores que devem ter a URL final propagada (#317).
// Qualquer redirect cross-origin é capturado, mas esses são os mais frequentes
// nas submissões inbox do editor.
const SHORTENER_HOSTS = new Set([
  "share.google",
  "bit.ly",
  "t.co",
  "lnkd.in",
  "tinyurl.com",
  "ow.ly",
  "buff.ly",
  "dlvr.it",
]);

function isShortener(host: string): boolean {
  return SHORTENER_HOSTS.has(host) || host === "share.google";
}

// Sites que redistribuem conteúdo de terceiros sem produção editorial própria.
// news.google.com NÃO está aqui — é indexador que aponta para o original.
// Quando um desses domínios aparece, o verificador tenta resolver a fonte primária
// antes de descartar. Se não conseguir, verdict = "aggregator".
// Note: thedeepview.com foi removido daqui — é newsletter editorial com conteúdo
// próprio (listada como Secundária em sources.csv). Manter aqui fazia o resolver
// tentar achar "fonte primária" em og:url/canonical, que apontam de volta pra eles
// mesmos — resultado: verdict virava "aggregator" e artigos eram descartados.
const AGGREGATOR_DOMAINS = new Set([
  "crescendo.ai",
  "techstartups.com",
  "flipboard.com",
  "alltop.com",
  "feedly.com",
  "inoreader.com",
  "perplexity.ai",
]);

// Domínios de redes sociais — ignorados na busca por fonte primária.
const SOCIAL_DOMAINS = new Set([
  "twitter.com",
  "x.com",
  "facebook.com",
  "linkedin.com",
  "instagram.com",
  "youtube.com",
  "t.co",
]);

// `isVideoUrl` (YouTube, Vimeo) — devem receber verdict `video` em vez de
// `aggregator` ou `blocked`. URLs de vídeo são conteúdo primário, não
// agregadores — precisam de tratamento especial (#359). Importado de
// `./lib/video-youtube-resolve.ts` (#3288) — antes vivia aqui como cópia
// local duplicada byte-a-byte com a versão de `launch-heuristics.ts`.

// Prefixos de URL que são fontes primárias dentro de domínios parcialmente
// agregadores. Verificados ANTES de checar AGGREGATOR_DOMAINS.
const PRIMARY_SOURCE_PREFIXES = [
  "perplexity.ai/hub/",
  "research.perplexity.ai",
  // perplexity.ai/* (outros paths) continua sendo tratado como agregador abaixo
];

// #12645: o veredito `paywall` por conteúdo (não por domínio) vem do detector
// de prévia do #12537 (`lib/diaria/paywall-preview.ts`): sinal de paywall
// (schema.org `isAccessibleForFree: false`, `article:content_tier`, classe de
// paywall no HTML ou frase de CORTE no texto extraído) E texto curto o bastante
// pra ser só a prévia. Antes era substring solta no HTML (`"assinantes"`,
// `"subscribe now"`, `"premium content"`...): casava menu, rodapé, caixa de
// newsletter e até o título de notícia sobre assinaturas, e descartava ~13
// itens gratuitos por edição (44 de 45 abriram com o artigo inteiro, medição
// de 10/11/2026). Artigo inteiro no HTML com sinal de paywall continua
// `accessible` (o site manda o texto e só esconde por JS).

/** Prefixo da nota do veredito `paywall` por conteúdo (path GET). */
export const PAYWALL_PREVIEW_NOTE_PREFIX = "paywall preview:";

/**
 * Nota de veredito gravada pelo detector ANTIGO (substring solta, pré-#12645):
 * `marker: ...` (GET) ou `browser marker: ...` (Puppeteer). Entradas assim no
 * cache cross-edition (TTL 7 dias) são ignoradas e reverificadas, pra o fix
 * valer já na próxima edição em vez de daqui a uma semana. @pure
 */
export function isLegacyMarkerPaywallNote(note: string | undefined): boolean {
  return typeof note === "string" && /^(?:browser )?marker: /.test(note);
}

/**
 * Decide se o corpo baixado é prévia de paywall. `html` é o HTML bruto
 * (schema.org/meta/classe); `text`, o texto visível — quando omitido, sai do
 * `html` via `htmlToText`. Devolve a nota do veredito `paywall`, ou `null`
 * se a página é aberta. @pure
 */
export function detectPaywallPreview(html: string, text?: string): string | null {
  const visible = text ?? htmlToText(html);
  const r = assessPaywallPreview(html, visible);
  if (r.completeness !== "preview") return null;
  const declared = r.declared_words !== null ? ` de ${r.declared_words} declaradas` : "";
  return `${PAYWALL_PREVIEW_NOTE_PREFIX} ${r.signals.join(", ")} (${r.words} palavras${declared})`;
}

// #4730: `needs_reverify` é um verdict distinto de `uncertain` — sinaliza que
// AMBAS as tentativas determinísticas (fetch direto + browser fallback)
// falharam por motivo de INFRA (timeout/conexão), não por ambiguidade de
// conteúdo (body curto, soft 404, 403 sem sinal claro). É o único subconjunto
// de `uncertain` que vale a pena re-tentar mais tarde de forma determinística
// (falha de rede é transiente; conteúdo ambíguo não muda com um retry) — ver
// `reclassifyExhaustedTimeout` abaixo e o consumo em `check-stage2-invariants.ts`.
type Verdict = "accessible" | "paywall" | "blocked" | "aggregator" | "uncertain" | "needs_reverify" | "anti_bot" | "video";

type VerifyResult = {
  verdict: Verdict;
  finalUrl: string;
  note?: string;
  resolvedFrom?: string; // set when an aggregator URL was resolved to its primary source
  access_uncertain?: boolean; // true para anti_bot em publisher confiável (#320)
  /**
   * #1554 P2: data de publicação extraída do body durante o GET. Permite
   * que `research-review-dates.ts` (step 1p1) leia direto do output em vez
   * de re-fetchar a página. `published_date_note` indica a estratégia usada
   * (json-ld:datePublished, og:article:published_time, etc.) ou "no-date-found".
   * #3211: também populado no browser fallback (`verifyWithBrowser`), via
   * `page.content()` — HTML renderizado, sem custo extra de fetch. Ausente
   * apenas quando o body nunca foi capturado (paths HEAD-only/blocked que
   * retornam antes do GET: paywall-domain shortcut, aggregator, vídeo,
   * status de erro classificado por `classifyHttpStatus`).
   */
  published_date?: string | null;
  published_date_note?: string;
  /** #16640: seção declarada pela página ("Tutoriais"). */
  page_section?: "tutorial";
  /**
   * Sinaliza se este resultado veio do cache cross-edition (#717 hyp 2)
   * ou do path normal (HEAD/GET). Usado por `main()` pra acumular
   * estatísticas de cache. Undefined quando cache não foi configurado
   * (`opts.verifyCache` ausente). Não afeta consumers downstream — é
   * descartado no output JSON pelo serializer (cache hint é interno).
   */
  _cacheHit?: boolean;
};

export { canonicalize };

export function domain(url: string): string {
  return extractHost(url) ?? "";
}

/**
 * Classifica um HTTP status code retornado por HEAD/GET (#696, #899).
 * Extraída de `verify()` para permitir teste unitário sem mockar undici.
 *
 * Retorna o verdict adequado ou `null` se o status não indica erro (< 400).
 *
 * Caller deve passar `tryBrowserFallback: true` quando quiser que `verify()`
 * tente Puppeteer ao invés de retornar `blocked` direto. Aqui só classifica.
 */
export function classifyHttpStatus(
  statusCode: number,
  host: string,
  method: "HEAD" | "GET",
): Pick<VerifyResult, "verdict" | "note" | "access_uncertain"> | null {
  if (statusCode < 400) return null;
  // #696: 429 = rate limiting transient — tratar como anti_bot em qualquer domínio
  if (statusCode === 429) {
    return { verdict: "anti_bot", note: `${method} 429 (rate limited)`, access_uncertain: true };
  }
  // #320: 403 em publisher confiável = provável anti-bot
  if (statusCode === 403 && TRUSTED_PUBLISHERS.has(host)) {
    return { verdict: "anti_bot", note: `${method} 403 (trusted publisher)`, access_uncertain: true };
  }
  // #899: 405 (Method Not Allowed) e 406 (Not Acceptable) em HEAD são bot-blocking
  // típicos de Guardian, BBC, etc. Em publisher confiável, tratar como anti_bot —
  // verify() tenta GET com UA browser-like na sequência antes de marcar como
  // bloqueado de verdade.
  if ((statusCode === 405 || statusCode === 406) && TRUSTED_PUBLISHERS.has(host)) {
    return { verdict: "anti_bot", note: `${method} ${statusCode} (trusted publisher)`, access_uncertain: true };
  }
  // #1524: 403 de qualquer domínio é ambíguo — pode ser anti-bot ou acesso
  // negado real. Marcar como uncertain pra entrar no browser fallback.
  if (statusCode === 403) {
    return { verdict: "uncertain", note: `${method} 403`, access_uncertain: true };
  }
  return { verdict: "blocked", note: `${method} ${statusCode}` };
}

/**
 * #899: trusted publishers (Guardian, BBC, etc.) retornam 406 em HEAD com UA
 * default mas servem páginas normais a UA browser-like. Esta função pula HEAD
 * e vai direto pro GET com UA browser-like quando o host está no tier confiável
 * de generalistas.
 */
export function shouldBypassHeadFor(host: string): boolean {
  return TRUSTED_PUBLISHERS.has(host);
}

/**
 * #899: User-Agent browser-like usado nos GET requests pra trusted publishers.
 * Sites como Guardian/BBC bloqueiam UA default mas aceitam UA Chrome típico.
 * Mantido como string única exportada pra reuso e teste.
 */
export const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/**
 * Detecta soft 404 pelo conteúdo do elemento <title> (#695).
 * Retorna o título capturado se indicar "não encontrado", null caso contrário.
 * Limitar a detecção ao <title> evita falsos positivos em artigos que
 * mencionam "404" no conteúdo (ex: "Como resolvi o erro 404 no nginx").
 */
export function detectSoft404Title(body: string): string | null {
  const found = matchTextElement(body, /<title/g, "</title>", 200);
  if (found === null) return null;
  const title = found.toLowerCase();
  if (/\b(404|not found|not exist|página não encontrada|artigo não encontrado|conteúdo não encontrado|page not found|no such page)\b/.test(title)) {
    return found.trim();
  }
  return null;
}

/**
 * Tenta extrair a URL da fonte primária de uma página agregadora.
 * Estratégia em ordem de confiança:
 *   1. <meta property="og:url"> apontando para domínio diferente
 *   2. <link rel="canonical"> apontando para domínio diferente
 *   3. Primeiro link externo relevante dentro de <article> ou <main>
 * Retorna null se não encontrar fonte primária confiável.
 */
async function resolveAggregator(url: string, aggregatorHost: string, timeoutMs: number): Promise<string | null> {
  if (validateUrl(url) !== null) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await request(url, {
      method: "GET",
      dispatcher: safeDispatcher,
      signal: ctrl.signal,
      headers: { "user-agent": "Mozilla/5.0 (compatible; DiariaBot/1.0)" },
    });
    if (res.statusCode >= 400) return null;

    const body = await readUndiciTextCapped(res.body);

    // 1. og:url
    const ogUrl = matchTagAttrEitherOrder(body, {
      tag: /<meta/gi,
      key: /property=["']og:url["']/gi,
      value: /content=["']/gi,
    });
    if (ogUrl) {
      const h = domain(ogUrl);
      if (h && h !== aggregatorHost && !SOCIAL_DOMAINS.has(h)) return canonicalize(ogUrl);
    }

    // 2. canonical
    const canonical = matchTagAttrEitherOrder(body, {
      tag: /<link/gi,
      key: /rel=["']canonical["']/gi,
      value: /href=["']/gi,
    });
    if (canonical) {
      const h = domain(canonical);
      if (h && h !== aggregatorHost && !SOCIAL_DOMAINS.has(h)) return canonicalize(canonical);
    }

    // 3. Primeiro link externo em <article> ou <main>
    const contentArea =
      matchElement(body, /<article/gi, /<\/article>/gi) ?? matchElement(body, /<main/gi, /<\/main>/gi) ?? body;

    const externalLinks = [...contentArea.matchAll(/href=["'](https?:\/\/[^"'#?]+)["']/gi)]
      .map((m) => m[1])
      .filter((href) => {
        const h = domain(href);
        return h && h !== aggregatorHost && !SOCIAL_DOMAINS.has(h);
      });

    if (externalLinks.length > 0) return canonicalize(externalLinks[0]);

    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Segue redirects HTTP via fetch nativo (Node 18+, redirect:'follow') e retorna
 * a URL final. Para shorteners e redirects cross-origin, captura o destino pra
 * popular `resolvedFrom` (#317).
 */
async function followRedirects(url: string, timeoutMs: number): Promise<{ finalUrl: string; redirected: boolean }> {
  try {
    const res = await safeFetch(url, {
      method: "HEAD",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const finalUrl = canonicalize(res.url || url);
    const redirected = finalUrl !== canonicalize(url);
    return { finalUrl, redirected };
  } catch {
    return { finalUrl: canonicalize(url), redirected: false };
  }
}

/**
 * Verify a single URL. Threaded `opts` carries cache config; counters
 * are returned in `_cacheHit` field on the result, accumulated by main().
 *
 * Note: `isRetry` is internal recursion state (set when called from
 * aggregator resolution), separate from `opts` since it's not a user-
 * controllable knob. Stays as a positional second arg.
 *
 * #836 change: cache lookup no longer guarded by `!isRetry` — recursive
 * primary URLs from aggregator resolution can also benefit from cache
 * hits. Aggregator verdicts are never cached, so no risk of returning
 * stale aggregator data via the cache path.
 */
export async function verify(
  url: string,
  opts: VerifyOptions = {},
  isRetry = false,
  browser?: Browser | null,
): Promise<VerifyResult> {
  const timeoutMs = opts.timeoutMs ?? CONFIG.timeouts.verify;
  const verifyCache = opts.verifyCache ?? null;
  const verifyCacheTtlMs = opts.verifyCacheTtlMs ?? DEFAULT_TTL_MS;
  const bodiesDir = opts.bodiesDir ?? null;

  let effectiveUrl = canonicalize(url);
  let host = domain(effectiveUrl);
  let resolvedFrom: string | undefined;

  // #717 hypothesis #2: cross-edition cache lookup ANTES de qualquer fetch.
  // Cache key = canonical URL. Hit → short-circuit com verdict cacheado.
  // Skipa video/shortener/aggregator/paywall/HEAD/GET — todos os caminhos.
  // #836: !isRetry guard removed — recursive primary URLs benefit from cache.
  if (verifyCache !== null) {
    const cached = getVerifyCached(verifyCache, effectiveUrl, verifyCacheTtlMs);
    // #12645: `paywall` gravado pelo detector antigo (substring solta) não é
    // confiável — reverifica em vez de devolver o falso positivo cacheado.
    if (cached !== null && !(cached.verdict === "paywall" && isLegacyMarkerPaywallNote(cached.note))) {
      return {
        verdict: cached.verdict,
        finalUrl: cached.finalUrl ?? effectiveUrl,
        ...(cached.note ? { note: cached.note } : {}),
        ...(cached.page_section ? { page_section: cached.page_section } : {}),
        _cacheHit: true,
      };
    }
  }

  // ---- Vídeos: YouTube e Vimeo recebem verdict `video` (#359) ----------------
  // Verificado ANTES de shorteners/aggregators para evitar que URLs de vídeo
  // sejam tratadas como redes sociais bloqueadas ou agregadores.
  if (isVideoUrl(effectiveUrl)) {
    return { verdict: "video", finalUrl: effectiveUrl };
  }

  // ---- Resolve shorteners e redirects cross-origin (#317) ----------------
  if (isShortener(host)) {
    const { finalUrl, redirected } = await followRedirects(effectiveUrl, Math.min(timeoutMs, 5000));
    const finalHost = domain(finalUrl);
    if (redirected && finalHost !== host) {
      resolvedFrom = effectiveUrl;
      effectiveUrl = finalUrl;
      host = finalHost;
    }
  }

  // Primary-source prefixes override aggregator domain rules.
  const urlWithoutProtocol = effectiveUrl.replace(/^https?:\/\//, "");
  const isPrimarySource = PRIMARY_SOURCE_PREFIXES.some((prefix) => urlWithoutProtocol.startsWith(prefix));

  if (!isPrimarySource) {
    if (AGGREGATOR_DOMAINS.has(host)) {
      // Attempt to resolve to the primary source (first call only — no infinite recursion).
      if (!isRetry) {
        const primary = await resolveAggregator(effectiveUrl, host, timeoutMs);
        if (primary) {
          const primaryResult = await verify(primary, opts, true);
          if (primaryResult.verdict !== "aggregator") {
            return { ...primaryResult, resolvedFrom: resolvedFrom ?? effectiveUrl };
          }
        }
      }
      return { verdict: "aggregator", finalUrl: effectiveUrl, ...(resolvedFrom ? { resolvedFrom } : {}) };
    }
  }

  if (PAYWALL_DOMAINS.has(host)) return { verdict: "paywall", finalUrl: effectiveUrl, note: "known-paywall domain", ...(resolvedFrom ? { resolvedFrom } : {}) };

  // #16379: endereço interno ou esquema que não é http(s) não é buscado.
  const forbidden = validateUrl(effectiveUrl);
  if (forbidden) return { verdict: "blocked", finalUrl: effectiveUrl, note: forbidden, ...(resolvedFrom ? { resolvedFrom } : {}) };

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);

  try {
    // #899: trusted publishers (Guardian, BBC, etc.) retornam 406 em HEAD
    // com UA default, mas aceitam GET com UA browser-like. Pular HEAD nesses
    // hosts evita gerar `anti_bot` falso e vai direto pro GET.
    const bypassHead = shouldBypassHeadFor(host);
    if (!bypassHead) {
      const head = await request(effectiveUrl, { method: "HEAD", signal: ctrl.signal, dispatcher: safeDispatcher });
      if (head.statusCode >= 400) {
        const r = classifyHttpStatus(head.statusCode, host, "HEAD");
        // #899: anti_bot em HEAD é sinal de bot-blocking — segue pra GET com
        // UA browser-like ao invés de retornar imediatamente. Bloqueado real
        // (verdict: blocked) ainda retorna direto.
        if (r && r.verdict !== "anti_bot") {
          return { ...r, finalUrl: effectiveUrl, ...(resolvedFrom ? { resolvedFrom } : {}) };
        }
      }
    }

    // #899: UA browser-like pra trusted publishers (anti-bot evasion básico).
    // Para o resto, mantém UA "DiariaBot/1.0" — cita o bot honestamente nos
    // sites que aceitam crawlers identificados.
    const userAgent = bypassHead || TRUSTED_PUBLISHERS.has(host)
      ? BROWSER_UA
      : "Mozilla/5.0 (compatible; DiariaBot/1.0)";

    const get = await request(effectiveUrl, {
      method: "GET",
      dispatcher: safeDispatcher,
      signal: ctrl.signal,
      headers: { "user-agent": userAgent },
    });
    if (get.statusCode >= 400) {
      const r = classifyHttpStatus(get.statusCode, host, "GET");
      if (r) return { ...r, finalUrl: effectiveUrl, ...(resolvedFrom ? { resolvedFrom } : {}) };
    }

    // #717 hypothesis #1: persistir body raw pra verify-dates não re-fetchar.
    // Lê raw primeiro, depois deriva versão truncada/lowercase pros checks.
    const rawBody = await readUndiciTextCapped(get.body);
    saveCachedBody(bodiesDir, effectiveUrl, rawBody);
    const body = rawBody.slice(0, 50_000).toLowerCase();
    const paywallNote = detectPaywallPreview(rawBody);
    if (paywallNote) return { verdict: "paywall", finalUrl: effectiveUrl, note: paywallNote, ...(resolvedFrom ? { resolvedFrom } : {}) };
    if (stripTagsQuoted(body, " ").replace(/\s+/g, " ").length < 500) {
      if (browser) return { ...(await verifyWithBrowser(url, browser, bodiesDir)), ...(resolvedFrom ? { resolvedFrom } : {}) };
      return { verdict: "uncertain", finalUrl: effectiveUrl, note: "body < 500 chars", ...(resolvedFrom ? { resolvedFrom } : {}) };
    }
    // #695: soft 404 via título — página retorna 200 mas <title> indica não encontrado
    const soft404Title = detectSoft404Title(body);
    if (soft404Title) {
      return { verdict: "uncertain", finalUrl: effectiveUrl, note: `possível soft 404 (title: "${soft404Title}")`, ...(resolvedFrom ? { resolvedFrom } : {}) };
    }
    // #1554 P2: extrair published_date inline — elimina re-fetch em step 1p1.
    // Usa rawBody (não body.toLowerCase()) pra preservar JSON-LD case-sensitive.
    const dateResult = extractDateFromBody(rawBody);
    const pageSection = extractPageSection(rawBody);
    return {
      verdict: "accessible",
      finalUrl: effectiveUrl,
      ...(resolvedFrom ? { resolvedFrom } : {}),
      ...(pageSection ? { page_section: pageSection } : {}),
      published_date: dateResult.date,
      published_date_note: dateResult.note,
    };
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    // Timeout/connection error em publisher confiável = provável anti-bot (#320)
    if (TRUSTED_PUBLISHERS.has(host) && (msg.includes("abort") || msg.includes("timeout") || msg.includes("ECONNREFUSED"))) {
      return { verdict: "anti_bot", finalUrl: effectiveUrl, note: `fetch error: ${msg}`, access_uncertain: true, ...(resolvedFrom ? { resolvedFrom } : {}) };
    }
    // #1524: timeout/abort de qualquer domínio é ambíguo — browser fallback resolve
    if (msg.includes("abort") || msg.includes("timeout") || msg.includes("ECONNREFUSED") || msg.includes("ECONNRESET")) {
      return { verdict: "uncertain", finalUrl: effectiveUrl, note: `fetch error: ${msg}`, access_uncertain: true, ...(resolvedFrom ? { resolvedFrom } : {}) };
    }
    return { verdict: "blocked", finalUrl: effectiveUrl, note: msg, ...(resolvedFrom ? { resolvedFrom } : {}) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fallback via Puppeteer para sites JS-heavy que retornam body < 500 chars
 * com fetch HTTP puro. Renderiza a página com um browser real e re-avalia.
 */
/**
 * Bounded worker pool — processa indices em paralelo com no máximo
 * `concurrency` workers ativos. Cada worker pega o próximo índice via
 * cursor compartilhado; resultados gravados in-place em ordem original.
 *
 * Usado pra paralelizar o second-pass de browser fallback (#717 hyp 3) sem
 * mudar a ordem do array de results.
 */
export async function runBounded<T>(
  indices: number[],
  concurrency: number,
  task: (idx: number) => Promise<T>,
): Promise<void> {
  const safe = Math.max(1, concurrency);
  let cursor = 0;
  async function worker(): Promise<void> {
    while (cursor < indices.length) {
      const i = cursor++;
      await task(indices[i]);
    }
  }
  await Promise.all(Array.from({ length: safe }, () => worker()));
}

/**
 * #4730: decide se o resultado do browser fallback (segundo pass) deve ser
 * reclassificado de `uncertain` para `needs_reverify`.
 *
 * Reclassifica só quando AMBAS as tentativas falharam por timeout/erro de
 * conexão (`firstPassNote` começa com `"fetch error:"`, gravado no catch de
 * `verify()` — linha ~497 — que cobre abort/timeout/ECONNREFUSED/ECONNRESET)
 * E o browser fallback também terminou `uncertain`. Content ambíguo — body
 * curto, soft 404, 403 sem sinal — nunca vira `needs_reverify`: um retry
 * determinístico não muda a interpretação de conteúdo real observado, só
 * ajuda quando a causa raiz foi infraestrutura transiente.
 *
 * Caso real (#4730, edição 260807): D2 teve timeout na 1ª tentativa,
 * sobreviveu como `uncertain` ao pool inteiro, e só foi descoberto como
 * paywall de verdade numa re-verificação manual no gate do Stage 2. Com
 * `needs_reverify`, `check-stage2-invariants.ts` força essa re-verificação
 * automaticamente antes do gate humano em vez de depender de acaso.
 */
export function reclassifyExhaustedTimeout(
  firstPassNote: string | undefined,
  browserResult: VerifyResult,
): VerifyResult {
  if (browserResult.verdict === "uncertain" && firstPassNote?.startsWith("fetch error:")) {
    return { ...browserResult, verdict: "needs_reverify" };
  }
  return browserResult;
}

async function verifyWithBrowser(
  url: string,
  browser: Browser,
  bodiesDir: string | null = null,
  timeoutMs = 20000
): Promise<VerifyResult> {
  const finalUrl = canonicalize(url);
  const forbidden = validateUrl(finalUrl);
  if (forbidden) return { verdict: "blocked", finalUrl, note: forbidden };
  let page;
  try {
    page = await browser.newPage();
    await guardBrowserPage(page);
    await page.setUserAgent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36");
    // Stealth evasions: hide WebDriver flag and mock chrome runtime
    await page.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, "webdriver", { get: () => false });
      // Mock window.chrome for anti-bot checks — globalThis avoids `window` type issues in Node context
      (globalThis as Record<string, unknown>).chrome = { runtime: {}, loadTimes: () => ({}), csi: () => ({}) };
    });
    await page.goto(finalUrl, { waitUntil: "domcontentloaded", timeout: timeoutMs });
    // #844: aguardar network idle (até 2s parado, máximo 5s) em vez de 5s
    // fixos. Páginas que hidratam rápido saem cedo; pesadas continuam até
    // o teto. Páginas que nunca ficam idle (tracking pixels, websockets
    // persistentes) caem no timeout interno e seguem normalmente.
    try {
      await page.waitForNetworkIdle({ idleTime: 2000, timeout: 5000 });
    } catch {
      // Timeout é esperado em sites com tracking persistente — proceder
      // com whatever the page rendered up to this point.
    }

    // #16380: o mesmo teto do caminho HTTP (aqui em caracteres).
    const bodyText = (await page.evaluate(() => document.body?.innerText ?? "")).slice(0, MAX_HTML_BYTES);
    // #12645: mesmo detector de prévia do path GET, com o HTML renderizado
    // (schema.org/meta/classe) e o texto visível (frase de corte + palavras).
    const renderedHtml = (await page.content()).slice(0, MAX_HTML_BYTES);
    const browserPaywallNote = detectPaywallPreview(renderedHtml, bodyText);
    if (browserPaywallNote) {
      return { verdict: "paywall", finalUrl, note: `browser ${browserPaywallNote}` };
    }
    if (bodyText.replace(/\s+/g, " ").trim().length < 500) {
      return { verdict: "uncertain", finalUrl, note: "browser body < 500 chars" };
    }
    // #3211: extrair published_date também no fallback do browser — o browser
    // já renderizou a página (custo zero de fetch adicional), mas até aqui só
    // usávamos `document.body.innerText` (texto visível, sem <script>/<meta>).
    // `page.content()` serializa o HTML completo renderizado (equivalente ao
    // rawBody do path primário), permitindo reusar extractDateFromBody com as
    // mesmas 7 estratégias (JSON-LD, og:article:published_time, etc). Sem
    // isso, artigos que só passam pelo fallback (ex: anti-bot) nunca tinham
    // published_date e o "benefício da dúvida" de filter-date-window.ts os
    // deixava passar mesmo com semanas de idade (#3211).
    const html = renderedHtml;
    const dateResult = extractDateFromBody(html);
    const pageSection = extractPageSection(html);
    // #7668: o path primário (GET) salva o body em `bodiesDir`, mas URLs que
    // só passam pelo browser fallback (body < 500 chars, fetch error, anti-bot
    // em publisher confiável) saiam daqui sem body — e viravam cache miss no
    // Stage 2, caindo silenciosamente na heurística de título e saindo
    // `(5 min)` para tudo. Persistir o HTML renderizado aqui fecha a lacuna
    // pro bucket use_melhor (#6739): o body está disponível (custo zero de
    // fetch adicional — o browser já renderizou a página) e o fail-soft
    // permanece: `saveCachedBody` é no-op quando bodiesDir é null ou falha.
    saveCachedBody(bodiesDir, finalUrl, html);
    return {
      verdict: "accessible",
      finalUrl,
      note: "browser fallback",
      ...(pageSection ? { page_section: pageSection } : {}),
      published_date: dateResult.date,
      published_date_note: dateResult.note,
    };
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    return { verdict: "uncertain", finalUrl, note: `browser error: ${msg}` };
  } finally {
    await page?.close().catch(() => {});
  }
}

async function main(): Promise<number | void> {
  // Conferência manual: --manual-ok <url> --note "evidência" [--cache <path>].
  // Procedimento: docs/manual-link-verification.md (#14500).
  // CLI shape preservada: positional <urls.json> [out.json], + flags opcionais
  // --bodies-dir <path>             (#717 hyp 1) — intra-edição body cache
  // --cache <path>                  (#717 hyp 2) — cross-edition verdict cache
  // --cache-ttl-days <N>            (#717 hyp 2) — TTL override (default 7)
  // --browser-concurrency <N>       (#717 hyp 3) — paralelismo do fallback Puppeteer (default 4)
  //
  // #836: módulo-level vars eliminadas. Toda configuração vive em locals
  // de main() ou na VerifyOptions threaded por chamada de verify().
  let manualUrl: string | undefined;
  let manualNote: string | undefined;
  let bodiesCacheDir: string | null = null;
  let verifyCachePath: string | null = null;
  let verifyCacheTtlMs: number = DEFAULT_TTL_MS;
  let browserConcurrency = DEFAULT_BROWSER_CONCURRENCY;
  // #3311: override SÓ pra isolamento de teste — sem essa flag, o logEvent
  // de auditoria abaixo cai no default de logEvent (process.cwd()), que em
  // testes E2E que spawnam este CLI via subprocess (test/verify-accessibility-e2e.test.ts)
  // resolve pro cwd real do processo spawnado (tipicamente a raiz do repo),
  // poluindo data/run-log.jsonl de produção a cada test run. Produção nunca
  // passa essa flag — mesmo padrão de --log-root-dir em resolve-edition-url.ts (#3310).
  let logRootDir: string | undefined;
  const positional: string[] = [];
  for (let i = 2; i < process.argv.length; i++) {
    const a = process.argv[i];
    if (a === "--manual-ok") {
      manualUrl = process.argv[++i] ?? "";
    } else if (a === "--note") {
      manualNote = process.argv[++i] ?? "";
    } else if (a === "--bodies-dir" && i + 1 < process.argv.length) {
      bodiesCacheDir = process.argv[i + 1];
      i++;
    } else if (a === "--cache" && i + 1 < process.argv.length) {
      verifyCachePath = process.argv[i + 1];
      i++;
    } else if (a === "--cache-ttl-days" && i + 1 < process.argv.length) {
      const days = Number(process.argv[i + 1]);
      if (Number.isFinite(days) && days > 0) {
        verifyCacheTtlMs = days * 24 * 60 * 60 * 1000;
      }
      i++;
    } else if (a === "--browser-concurrency" && i + 1 < process.argv.length) {
      const n = Number(process.argv[i + 1]);
      if (Number.isFinite(n) && n >= 1) {
        browserConcurrency = Math.floor(n);
      }
      i++;
    } else if (a === "--log-root-dir" && i + 1 < process.argv.length) {
      logRootDir = process.argv[i + 1];
      i++;
    } else {
      positional.push(a);
    }
  }
  if (manualUrl !== undefined || manualNote !== undefined) {
    try {
      if (!manualUrl || !manualNote?.trim() || positional.length > 0) {
        throw new Error('Usage: verify-accessibility.ts --manual-ok <url> --note "conferência do artigo completo, sem paywall" [--cache <path>]');
      }
      const parsed = new URL(manualUrl);
      if (!["http:", "https:"].includes(parsed.protocol)) throw new Error("URL deve ser HTTP(S)");
      const key = canonicalize(manualUrl);
      const path = verifyCachePath ?? "data/link-verify-cache.json";
      const cache = loadVerifyCache(path, verifyCacheTtlMs);
      setVerifyCached(cache, key, { verdict: "accessible", finalUrl: key, note: `manual: ${manualNote.trim()}` });
      saveVerifyCache(path, cache, true);
      console.log(`Conferência manual registrada: ${key} (${path})`);
      return 0;
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      return 1;
    }
  }
  const input = positional[0];
  if (!input) {
    console.error(
      "Usage: verify-accessibility.ts <urls.json | url1,url2,...> [out.json] [--bodies-dir <path>] [--cache <path>] [--cache-ttl-days N] [--browser-concurrency N] [--log-root-dir <path>]",
    );
    return 1;
  }

  // Carregar cache cross-edição se path foi passado.
  let verifyCache: Map<string, import("./lib/url-verify-cache.ts").CacheEntry> | null = null;
  if (verifyCachePath !== null) {
    verifyCache = loadVerifyCache(verifyCachePath, verifyCacheTtlMs);
    console.error(`[verify] cache carregado: ${verifyCache.size} entries (${verifyCachePath})`);
  }

  // Bag única passada pra cada verify() — todas as configurações em um lugar.
  const verifyOpts: VerifyOptions = {
    bodiesDir: bodiesCacheDir,
    verifyCache,
    verifyCacheTtlMs,
  };

  let urls: string[];
  if (input.endsWith(".json")) {
    const raw = readFileSync(input, "utf8");
    urls = JSON.parse(raw);
  } else {
    urls = input.split(",").map((s) => s.trim()).filter(Boolean);
  }

  // First pass: verify all URLs with undici (fast, no JS)
  const results = await Promise.all(urls.map(async (url) => ({ url, ...(await verify(url, verifyOpts)) })));

  // Second pass: retry uncertain results with Puppeteer (JS rendering).
  // #1524: includes HTTP 403 (ambiguous — anti-bot vs real block).
  const uncertainIdxs = results
    .map((r, i) => (r.verdict === "uncertain" ? i : -1))
    .filter((i) => i >= 0);

  if (uncertainIdxs.length > 0) {
    const effectiveConcurrency = Math.min(browserConcurrency, uncertainIdxs.length);
    console.error(
      `[verify] ${uncertainIdxs.length} uncertain — retrying with browser fallback (concurrency=${effectiveConcurrency})...`,
    );
    const fallbackStart = Date.now();
    let browser: Browser | null = null;
    try {
      browser = await puppeteer.launch({ headless: true, ...chromeLaunchOptions() });
      const launched = browser;
      await runBounded(uncertainIdxs, effectiveConcurrency, async (idx) => {
        const r = results[idx];
        const firstPassNote = r.note;
        const browserResult = await verifyWithBrowser(r.url, launched, bodiesCacheDir);
        // #4730: exhausted timeout (ambas tentativas falharam por infra) vira
        // needs_reverify em vez de uncertain — sinal específico pro gate do
        // Stage 2 forçar re-verificação determinística.
        results[idx] = { url: r.url, ...reclassifyExhaustedTimeout(firstPassNote, browserResult) };
      });
      const elapsedMs = Date.now() - fallbackStart;
      console.error(
        `[verify] browser fallback concluído: ${uncertainIdxs.length} URLs em ${(elapsedMs / 1000).toFixed(1)}s (concurrency=${effectiveConcurrency})`,
      );
    } catch (e) {
      console.error(`[verify] browser fallback failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      await browser?.close().catch(() => {});
    }
  }

  // #717 hypothesis #2: persistir verdicts cacheáveis no cross-edition cache.
  // Aplica a TODOS os results (incluindo browser-fallback ones) — verdict
  // estável conforme isCacheableVerdict.
  // #836: counters acumulados aqui em locais (era module-level antes).
  if (verifyCache !== null && verifyCachePath !== null) {
    // Cache foi configurado pra esta run, então toda URL passou pela
    // cache lookup (ela é a primeira coisa em verify()). Hit = explícito
    // `_cacheHit: true`. Miss = qualquer outro estado (incluindo paths
    // que short-circuitam pra video/aggregator/etc após o miss inicial).
    let cacheHits = 0;
    let cacheMisses = 0;
    for (const r of results) {
      if (r._cacheHit === true) cacheHits++;
      else cacheMisses++;
    }
    let added = 0;
    let bodiesCarriedToVerifyCache = 0;
    for (const r of results) {
      if (!isCacheableVerdict(r.verdict)) continue;
      const key = canonicalize(r.url);

      // #866: cache hits já estão no verify cache (potencialmente com body
      // de runs anteriores). Skip rewrite pra preservar body existente —
      // setVerifyCached overwriteria com entry sem body.
      if (r._cacheHit === true) continue;

      // #866: pra cache miss em URL accessible, lift body do bodies-dir
      // pro verify cache entry. Permite que verify-dates em runs futuros
      // (cross-edição) reuse o body sem refetch.
      let body: string | undefined;
      if (bodiesCacheDir && r.verdict === "accessible") {
        const cached = loadCachedBody(bodiesCacheDir, key);
        if (cached && cached.length <= MAX_CACHED_BODY_SIZE) {
          body = cached;
          bodiesCarriedToVerifyCache++;
        }
      }

      setVerifyCached(verifyCache, key, {
        verdict: r.verdict,
        finalUrl: r.finalUrl,
        ...(r.note ? { note: r.note } : {}),
        ...(body ? { body } : {}),
        ...(r.page_section ? { page_section: r.page_section } : {}),
      });
      added++;
    }
    saveVerifyCache(verifyCachePath, verifyCache);
    const cacheTotal = cacheHits + cacheMisses;
    const hitPct = cacheTotal > 0 ? Math.round((cacheHits / cacheTotal) * 100) : 0;
    const bodyNote = bodiesCarriedToVerifyCache > 0
      ? `, +${bodiesCarriedToVerifyCache} bodies (#866)`
      : "";
    console.error(
      `[verify] cross-edition cache: ${cacheHits}/${cacheTotal} hit (${hitPct}%), +${added} novos entries persistidos${bodyNote}`,
    );
  }

  const paywall = results.filter((r) => r.verdict === "paywall").length;
  const blocked = results.filter((r) => r.verdict === "blocked" || r.verdict === "anti_bot").length;
  const aggregator = results.filter((r) => r.verdict === "aggregator").length;
  const ok = results.filter((r) => r.verdict === "accessible" || r.verdict === "video").length;
  // #4730: needs_reverify = ambas tentativas (fetch + browser fallback)
  // esgotadas por timeout/erro de conexão — sinal visível no log pra não
  // desaparecer no stderr como o fallback Jaccard silencioso do #4654.
  const needsReverify = results.filter((r) => r.verdict === "needs_reverify").length;
  const total = results.length;
  logEvent({
    edition: null,
    stage: 1,
    agent: "verify-accessibility.ts",
    level: "info",
    message: `verify: ${paywall} paywall, ${blocked} blocked, ${aggregator} aggregator, ${ok} ok, ${needsReverify} needs_reverify`,
    details: { paywall, blocked, aggregator, ok, needsReverify, total },
  }, logRootDir);

  // Strip internal `_cacheHit` field before serialization — purely
  // pra accumulating stats em main(), não pertence ao output JSON.
  const serializable = results.map(({ _cacheHit, ...rest }) => rest);

  const out = positional[1];
  if (out) {
    writeFileSync(out, JSON.stringify(serializable, null, 2), "utf8");
    console.log(`Wrote ${serializable.length} results to ${out}`);
  } else {
    console.log(JSON.stringify(serializable, null, 2));
  }
}

if (isMainModule(import.meta.url)) {
  // #9911: grava process.exitCode em vez de process.exit — no Windows (Node 24) o exit logo após um fetch sai 127.
  runCli(main);
}
