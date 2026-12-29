/**
 * verify-dates.ts
 *
 * Verifica e corrige as datas de publicação de uma lista de artigos.
 * Para cada artigo, faz GET na URL e tenta extrair a data real de publicação
 * a partir dos metadados da página (JSON-LD → og:article:published_time →
 * meta pubdate → time[itemprop=datePublished]).
 *
 * Uso:
 *   npx tsx scripts/verify-dates.ts <articles.json>
 *   npx tsx scripts/verify-dates.ts <articles.json> <out.json>
 *
 * Input JSON: array de { url: string; date: string }
 * Output JSON: array de DateVerifyResult
 */

import { readFileSync, writeFileSync } from "node:fs";
import { loadCachedBody } from "./lib/url-body-cache.ts";
import {
  loadCache as loadVerifyCache,
  getCachedBody,
  type CacheEntry,
} from "./lib/url-verify-cache.ts";
import {
  parseArxivId,
  arxivIdSentinelDate,
  isClearlyBeforeCutoff,
  assertSentinelCoversWindow,
} from "./lib/arxiv-id.ts";
import type { VerifyDateOptions } from "./lib/verify-options.ts";
import { extractDateFromBody, normalizeDate } from "./lib/extract-date.ts"; // #1554 P2
import { isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { runCli } from "./lib/cli-exit.ts";
import { safeFetch, readTextCapped } from "./lib/safe-fetch.ts"; // #16379, #16380
refuseDryRunEntrypoint(import.meta.url, "verify-dates.ts"); // #17821

const DEFAULT_ARXIV_MARGIN_MONTHS = 1;

// User-Agent de browser real — muitos sites (openai.com, exame.com, etc)
// bloqueiam user-agents que identificam bots. Mantemos um header plausível.
const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

interface ArticleInput {
  url: string;
  date: string; // YYYY-MM-DD or ISO string
}

export interface DateVerifyResult {
  url: string;
  original_date: string;
  verified_date: string | null; // null if fetch failed or no date found
  changed: boolean;
  fetch_failed: boolean;
  /**
   * Flag determinística pra renderização (#226). Hoje é alias de `fetch_failed`
   * — true quando não foi possível confirmar a data via fetch da página.
   * Pré-populada aqui em vez de no research-reviewer (Haiku) que divergia
   * em produção, marcando como unverified mesmo quando date_corrected.
   */
  date_unverified: boolean;
  note?: string;
  /**
   * Sinaliza se este resultado veio do body cache (#717 hyp 1) ou do fetch
   * normal. Usado por `main()` pra acumular hits/misses. Undefined quando
   * o caminho não tocou cache (ex: arxiv pre-skip). #836: replaced module-
   * level CACHE_HITS/CACHE_MISSES counters.
   */
  _cacheHit?: boolean;
  /**
   * Sinaliza arxiv pre-skip (#717 hyp 4). Usado por main() pra contagem.
   * Undefined quando não foi pre-skip.
   */
  _arxivPreSkipped?: boolean;
}

// #1554 P2: normalizeDate + extractDateFromBody movidos pra lib/extract-date.ts
// pra serem reutilizados por verify-accessibility (populando published_date
// inline no link-verify-all.json, eliminando refetch em research-review-dates).
// Importados no topo do arquivo.

/**
 * Orquestra: carrega body do cache (se disponível) ou faz fetch, depois
 * delega pra `extractDateFromBody` pra parsing puro. Retorna o resultado
 * + cacheHit pra accumulação em main(). #836: substitui as vars module-
 * level CACHE_HITS/CACHE_MISSES por per-call return.
 *
 * #866: lookup de body em 2 fontes na ordem:
 *   1. `bodiesDir` intra-edição (#717 hyp 1) — preferred, sempre fresh
 *   2. `verifyCache` cross-edição (#866) — fallback quando verify cache
 *      hit não populou bodies-dir
 *   3. fetch via rede (último recurso)
 */
async function extractPublishedDate(
  url: string,
  bodiesDir: string | null,
  verifyCache: Map<string, CacheEntry> | null,
  timeoutMs = 10000,
): Promise<{
  date: string | null;
  note: string;
  cacheHit: boolean | undefined;
  cacheSource?: "bodies-dir" | "verify-cache";
}> {
  // Source 1: intra-edition body cache
  let body: string | null = loadCachedBody(bodiesDir, url);
  let cacheHit: boolean | undefined;
  let cacheSource: "bodies-dir" | "verify-cache" | undefined;
  if (body !== null) {
    cacheHit = true;
    cacheSource = "bodies-dir";
  } else if (verifyCache !== null) {
    // Source 2: cross-edition verify cache body (#866)
    body = getCachedBody(verifyCache, url);
    if (body !== null) {
      cacheHit = true;
      cacheSource = "verify-cache";
    }
  }

  if (body === null) {
    cacheHit = bodiesDir !== null || verifyCache !== null ? false : undefined;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);

    try {
      // Usamos `fetch` (undici global) em vez de `undici.request` para seguir
      // redirects automaticamente (303/301/302 são comuns em nature.com etc).
      const res = await safeFetch(url, {
        method: "GET",
        signal: ctrl.signal,
        headers: {
          "user-agent": BROWSER_UA,
          accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "accept-language": "pt-BR,pt;q=0.9,en;q=0.8",
          "sec-fetch-dest": "document",
          "sec-fetch-mode": "navigate",
          "sec-fetch-site": "none",
        },
      });

      if (res.status >= 400) {
        // #9991: o `finally` desarma o abort; corpo não lido seguraria o
        // socket e a saída via exitCode.
        await res.body?.cancel().catch(() => {});
        return { date: null, note: `HTTP ${res.status}`, cacheHit };
      }

      body = await readTextCapped(res);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      return { date: null, note: msg, cacheHit };
    } finally {
      clearTimeout(timer);
    }
  }

  const parsed = extractDateFromBody(body);
  return { ...parsed, cacheHit, ...(cacheSource ? { cacheSource } : {}) };
}

/**
 * Verifica/corrige a data de publicação de um único artigo. Threaded
 * `opts` carrega bodiesDir e cutoffIso; counters retornam em `_cacheHit`
 * e `_arxivPreSkipped` no resultado, acumulados por main().
 *
 * #836: opts substitui ~5 vars module-level (BODIES_CACHE_DIR,
 * CACHE_HITS, CACHE_MISSES, ARXIV_CUTOFF_ISO, ARXIV_PRESKIP_COUNT).
 */
export async function verifyDate(
  article: ArticleInput,
  opts: VerifyDateOptions = {},
): Promise<DateVerifyResult> {
  const bodiesDir = opts.bodiesDir ?? null;
  const cutoffIso = opts.cutoffIso ?? null;
  const verifyCache = opts.verifyCache ?? null;

  // #717 hypothesis #4: arxiv pre-skip. Quando o URL é arxiv e o YYMM do ID
  // é claramente anterior ao cutoff (1+ mês de margem), retorna data sintética
  // sem fetch. filter-date-window remove naturalmente.
  if (cutoffIso !== null) {
    const arxiv = parseArxivId(article.url);
    if (arxiv !== null && isClearlyBeforeCutoff(arxiv, cutoffIso)) {
      const sentinel = arxivIdSentinelDate(arxiv);
      const originalNorm = normalizeDate(article.date);
      return {
        url: article.url,
        original_date: article.date,
        verified_date: sentinel,
        changed: originalNorm !== sentinel,
        fetch_failed: false,
        date_unverified: false,
        note: `arxiv pre-skip: id ${arxiv.id} → ${sentinel} (cutoff ${cutoffIso}, sem fetch)`,
        _arxivPreSkipped: true,
      };
    }
  }

  const { date, note, cacheHit, cacheSource } = await extractPublishedDate(
    article.url,
    bodiesDir,
    verifyCache,
  );
  const originalNorm = normalizeDate(article.date);
  // Note opcional pra rastreabilidade (#866) — útil pra debug
  void cacheSource;

  if (!date) {
    return {
      url: article.url,
      original_date: article.date,
      verified_date: null,
      changed: false,
      fetch_failed: true,
      date_unverified: true,
      note,
      _cacheHit: cacheHit,
    };
  }

  const changed = originalNorm !== date;
  return {
    url: article.url,
    original_date: article.date,
    verified_date: date,
    changed,
    fetch_failed: false,
    date_unverified: false,
    note: changed ? `era ${originalNorm ?? article.date} → encontrado ${date} (${note})` : undefined,
    _cacheHit: cacheHit,
  };
}

async function main(): Promise<number | void> {
  // CLI shape preservada: positional <articles.json> [out.json], + flags opcionais
  // --bodies-dir <path> (#717 hyp 1) e --cutoff-iso <YYYY-MM-DD> (#717 hyp 4).
  // --window-days N (#849 / #836) — opcional, dispara assert da relação
  // marginMonths/windowDays e avisa se desproporcional. Não afeta o
  // comportamento de pre-skip (margin segue default).
  // #836: módulo-level vars eliminadas. Toda configuração vive em locals
  // de main() ou na VerifyDateOptions threaded por chamada.
  let bodiesDir: string | null = null;
  let cutoffIso: string | null = null;
  let windowDays: number | null = null;
  let verifyCachePath: string | null = null;
  const positional: string[] = [];
  for (let i = 2; i < process.argv.length; i++) {
    const a = process.argv[i];
    if (a === "--bodies-dir" && i + 1 < process.argv.length) {
      bodiesDir = process.argv[i + 1];
      i++;
    } else if (a === "--cutoff-iso" && i + 1 < process.argv.length) {
      cutoffIso = process.argv[i + 1];
      i++;
    } else if (a === "--window-days" && i + 1 < process.argv.length) {
      const n = Number(process.argv[i + 1]);
      if (Number.isFinite(n) && n > 0) {
        windowDays = n;
      }
      i++;
    } else if (a === "--verify-cache" && i + 1 < process.argv.length) {
      // #866: path do cross-edition verify cache. Quando set, body cached
      // em entries de runs anteriores serve como fallback ao bodies-dir.
      verifyCachePath = process.argv[i + 1];
      i++;
    } else {
      positional.push(a);
    }
  }
  const inputArg = positional[0];
  if (!inputArg) {
    console.error(
      "Uso: verify-dates.ts <articles.json> [out.json] [--bodies-dir <path>] [--cutoff-iso YYYY-MM-DD] [--window-days N] [--verify-cache <path>]",
    );
    console.error("  articles.json: array de { url, date }");
    return 1;
  }

  // #849 — quando ambos `--cutoff-iso` e `--window-days` foram passados,
  // validar a relação margin/window. Pré-skip silencioso pode levar a
  // false-negative em janelas grandes (ex: catch-up depois de feriado).
  if (cutoffIso !== null && windowDays !== null) {
    const check = assertSentinelCoversWindow(DEFAULT_ARXIV_MARGIN_MONTHS, windowDays);
    if (!check.ok) {
      console.error(check.message);
    }
  }

  const articles: ArticleInput[] = JSON.parse(readFileSync(inputArg, "utf8"));

  // #866: carregar cross-edition verify cache pra fallback de body em
  // verify-dates. Quando verify-accessibility lifted body pra cache no
  // run anterior, evita refetch aqui.
  let verifyCacheMap: Map<string, CacheEntry> | null = null;
  if (verifyCachePath !== null) {
    verifyCacheMap = loadVerifyCache(verifyCachePath);
    console.error(
      `[verify-dates] verify cache carregado: ${verifyCacheMap.size} entries (#866 body fallback)`,
    );
  }

  const verifyOpts: VerifyDateOptions = {
    bodiesDir,
    cutoffIso,
    verifyCache: verifyCacheMap,
  };

  // Concurrency limit: no máximo 5 fetches simultâneos para evitar rate limiting
  const CONCURRENCY = 5;
  const results: DateVerifyResult[] = [];
  for (let i = 0; i < articles.length; i += CONCURRENCY) {
    const batch = articles.slice(i, i + CONCURRENCY);
    results.push(...(await Promise.all(batch.map((a) => verifyDate(a, verifyOpts)))));
  }

  // #836: counters acumulados aqui em locals (era module-level antes).
  let cacheHits = 0;
  let cacheMisses = 0;
  let arxivPreSkipped = 0;
  for (const r of results) {
    if (r._cacheHit === true) cacheHits++;
    else if (r._cacheHit === false) cacheMisses++;
    if (r._arxivPreSkipped === true) arxivPreSkipped++;
  }

  const changed = results.filter((r) => r.changed).length;
  const failed = results.filter((r) => r.fetch_failed).length;
  let cacheLine = "";
  if (bodiesDir !== null) {
    const total = cacheHits + cacheMisses;
    const hitPct = total > 0 ? Math.round((cacheHits / total) * 100) : 0;
    cacheLine = ` [body-cache: ${cacheHits}/${total} hit (${hitPct}%)]`;
  }
  let arxivLine = "";
  if (cutoffIso !== null) {
    arxivLine = ` [arxiv-pre-skip: ${arxivPreSkipped} (cutoff ${cutoffIso})]`;
  }
  console.error(
    `verify-dates: ${results.length} artigos — ${changed} datas corrigidas, ${failed} fetches falhos${cacheLine}${arxivLine}`
  );

  // Strip internal _cacheHit / _arxivPreSkipped fields antes de serializar.
  const serializable = results.map(({ _cacheHit, _arxivPreSkipped, ...rest }) => rest);

  const outArg = positional[1];
  if (outArg) {
    writeFileSync(outArg, JSON.stringify(serializable, null, 2), "utf8");
    console.error(`Wrote ${serializable.length} results to ${outArg}`);
  } else {
    process.stdout.write(JSON.stringify(serializable, null, 2));
  }
}

// Detecta execução direta (npx tsx verify-dates.ts ...) de forma portável no Windows e Unix
const _isMain = isMainModule(import.meta.url);
// #9911: grava process.exitCode em vez de process.exit — no Windows (Node 24) o exit logo após um fetch sai 127.
if (_isMain) runCli(main);
