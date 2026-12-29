#!/usr/bin/env npx tsx
/**
 * fetch-websearch-batch.ts (#1555 — P0 full)
 *
 * Substitui os agents `source-researcher` (Haiku) e `discovery-searcher` (Haiku)
 * por dispatch determinístico via Brave Search API + filtros TS. Quando
 * `BRAVE_API_KEY` está no env, este script roda step 1f inteiro de uma vez.
 * Quando ausente, orchestrator deve fallback pros agents.
 *
 * Economia: ~8-12min/edição vs 16 agents Haiku sequenciais.
 *
 * Uso:
 *   npx tsx scripts/fetch-websearch-batch.ts \
 *     --sources data/editions/{AAMMDD}/_internal/websearch-batch.json \
 *     --discovery data/editions/{AAMMDD}/_internal/inbox-topics.json \
 *     --cutoff-iso 2026-05-25 \
 *     --window-days 4 \
 *     --out data/editions/{AAMMDD}/_internal/websearch-results.json
 *
 * Sources input (mesmo shape de list-active-sources.ts):
 *   [{ "name": "OpenAI", "site_query": "openai.com" }, ...]
 *
 * Discovery topics input:
 *   [{ "query": "open source LLM benchmark" }, ...]
 *   OU array de strings: ["open source LLM benchmark", ...]
 *
 * Output (RunRecord[] compatível com researcher-results.json):
 *   [{ source, outcome, duration_ms, query_used, method, articles[], reason? }, ...]
 *
 * Variáveis de ambiente:
 *   BRAVE_API_KEY (obrigatória) — gerar em https://brave.com/search/api/
 */

import "dotenv/config";
import { readFileSync, writeFileSync, existsSync, appendFileSync, unlinkSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { braveSearch, freshnessForWindow, type BraveWebResult, type BraveSearchResponse } from "./lib/brave-search.ts";
import { isAggregator } from "./lib/aggregator-blocklist.ts";
import { containsAITerms } from "./lib/ai-relevance.ts";
import { isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { isNonEditorialForSource } from "./lib/non-editorial-paths.ts"; // #1559 A, #11338
import { fetchOgMetadata } from "./lib/extract-og.ts"; // #1559 B
import { decodeTextEntities } from "./lib/decode-text-entities.ts"; // #14680
import { recordBraveCredit } from "./lib/brave-credits.ts"; // #1558
import { getHowToDiscoveryQueries } from "./lib/use-melhor-curation.ts"; // #2278
import { getNegativeImpactDiscoveryQueries } from "./lib/negative-impact-curation.ts"; // #3916, #3918
import { loadSearchDemandIdeas, pickSearchDemandDiscoveryQueries } from "./lib/search-demand-curation.ts"; // #8370 Peça 1
refuseDryRunEntrypoint(import.meta.url, "fetch-websearch-batch.ts"); // #17821

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// Brave free tier: 1 query/segundo. Adicionar buffer pra evitar 429.
const BRAVE_RATE_LIMIT_MS = 1100;

// #1559 B: top-N candidatos por query são enriquecidos com OG tags.
// Default 5 — top 5 results provavelmente contêm o highlight; resto fica
// com snippet da Brave (suficiente pra scorer descartar baixa relevância).
const OG_ENRICH_TOP_N = 5;
const OG_FETCH_CONCURRENCY = 5;

export interface SourceSpec {
  name: string;
  site_query?: string;
}

export interface DiscoveryTopic {
  query: string;
}

export interface BatchArticle {
  url: string;
  title: string;
  summary: string;
  source: string;
  date?: string;
  type_hint?: string;
  discovered_source?: boolean;
}

export interface RunRecord {
  source: string;
  outcome: "ok" | "empty" | "fail";
  duration_ms: number;
  query_used: string;
  method: "websearch_brave";
  articles: BatchArticle[];
  reason?: string;
  filtered_by_date?: number;
  filtered_by_aggregator?: number;
  filtered_by_relevance?: number;
  filtered_by_non_editorial_path?: number; // #1559 A
  og_enriched?: number; // #1559 B
  og_failed?: number; // #1559 B
}

interface Args {
  sources?: string;
  discovery?: string;
  cutoffIso: string;
  windowDays: number;
  out: string;
  edition?: string; // #1558: AAMMDD pra tracking de credits por edição
}

function parseArgs(argv: string[]): Args {
  const args: Partial<Args> = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--sources") args.sources = argv[++i];
    else if (k === "--discovery") args.discovery = argv[++i];
    else if (k === "--cutoff-iso") args.cutoffIso = argv[++i];
    else if (k === "--window-days") args.windowDays = Number(argv[++i]);
    else if (k === "--out") args.out = argv[++i];
    else if (k === "--edition") args.edition = argv[++i]; // #1558
  }
  if (!args.cutoffIso || args.windowDays === undefined || !args.out) {
    console.error(
      "Uso: fetch-websearch-batch.ts --cutoff-iso <YYYY-MM-DD> --window-days <N> --out <path> [--sources <path>] [--discovery <path>]",
    );
    process.exit(2);
  }
  return args as Args;
}

/**
 * Pure: converte uma Brave search result + source name num BatchArticle,
 * aplicando filtros (data, aggregator, relevância).
 *
 * Retorna `{ kept: BatchArticle | null, reason?: "filtered_by_date" | ... }`
 * pra caller acumular contadores.
 */
export function processResult(
  r: BraveWebResult,
  sourceName: string,
  cutoffIso: string,
  discovered = false,
  siteQuery?: string,
): { kept: BatchArticle | null; reason?: "date" | "aggregator" | "relevance" | "non_editorial_path" } {
  // 1. Aggregator check
  const aggCheck = isAggregator(r.url);
  if (aggCheck.blocked) {
    return { kept: null, reason: "aggregator" };
  }

  // 2. Non-editorial path check (#1559) — drop help/FAQ/about/legal pages
  // que vêm pelo site:query mas não são conteúdo editorial. Caso real 260529:
  // site:openai.com retornou help.openai.com/articles/... como artigo.
  // #11338: exceto quando o host de ajuda É a fonte cadastrada (site:help.openai.com).
  if (isNonEditorialForSource(r.url, discovered ? undefined : siteQuery)) {
    return { kept: null, reason: "non_editorial_path" };
  }

  // 3. AI relevance check (title + description)
  const text = `${r.title} ${r.description}`;
  if (!containsAITerms(text)) {
    return { kept: null, reason: "relevance" };
  }

  // 3. Date filter — usar page_age quando disponível
  let date: string | undefined;
  if (r.page_age) {
    const d = new Date(r.page_age);
    if (!isNaN(d.getTime())) {
      date = d.toISOString().split("T")[0];
      if (date && date < cutoffIso) {
        return { kept: null, reason: "date" };
      }
    }
  }
  // Se page_age ausente, deixar passar — verify-dates corrige downstream

  return {
    kept: {
      url: r.url,
      // Brave às vezes adiciona highlight tags e devolve entidades HTML
      // (`&#x27;`, `&#215;`) no título/snippet — decodifica aqui (#14680).
      title: decodeTextEntities(r.title.replace(/<\/?strong>/g, "")),
      summary: decodeTextEntities(r.description.replace(/<\/?strong>/g, "")),
      source: sourceName,
      ...(date ? { date } : {}),
      type_hint: "noticia",
      ...(discovered ? { discovered_source: true } : {}),
    },
  };
}

/**
 * Pure (#3389): decide se uma resposta Brave deve ser persistida no log de
 * créditos, e com que status.
 *
 * - `ok`/`rate_limited` SEMPRE gravam — são as únicas respostas que a Brave
 *   efetivamente cobra (invariante pré-existente, #1558/#2378).
 * - `error` (qualquer 4xx não-429, ex: 402 "usage limit exceeded" quando o
 *   free tier esgota) só grava SE a resposta trouxe um `quota_remaining` —
 *   isto é, se o header `X-RateLimit-Remaining` veio junto do erro. Essas
 *   entradas NUNCA contam como query cobrada (ver o guard `status === "error"`
 *   em `computeBraveCreditStats`) — existem só pra manter `quota_remaining_last_seen`
 *   fresco durante uma janela de exaustão.
 *
 * Causa raiz do falso-positivo persistente do alarme critical (#3002, #3122,
 * #3271, #3307, #3389): sem isto, a partir do momento em que o free tier
 * esgota, TODA query Path A passa a retornar `status: "error"` (402) e o guard
 * antigo (`ok || rate_limited`) descartava o header dessas respostas — mesmo
 * quando ele vinha preenchido. `quota_remaining_last_seen` (e portanto
 * `effective_used`/`alert_level`) CONGELAVA no último valor lido antes da
 * exaustão, pelo resto do mês, sem nenhum sinal de que a leitura estava obsoleta
 * (Path A continuava rodando normalmente edição após edição — só que toda
 * tentativa falhava silenciosamente sem deixar rastro no jsonl). Gravar o
 * header também nos erros mantém a leitura sempre corrente: se a exaustão
 * persistir, o alerta critical passa a ser uma confirmação fresca, não um eco
 * de dias atrás.
 */
export function shouldRecordBraveResponse(
  response: Pick<BraveSearchResponse, "status" | "quota_remaining">,
): boolean {
  if (response.status === "ok" || response.status === "rate_limited") return true;
  return typeof response.quota_remaining === "number";
}

/**
 * Roda uma query Brave + processa resultados.
 * Caller deve respeitar rate limit antes de chamar.
 */
async function runQuery(
  query: string,
  sourceName: string,
  args: Args,
  apiKey: string,
  discovered = false,
): Promise<RunRecord> {
  const startedAt = Date.now();
  const freshness = freshnessForWindow(args.windowDays);
  const response = await braveSearch(query, {
    apiKey,
    count: 15,
    freshness,
  });

  const duration_ms = Date.now() - startedAt;

  // #1558/#3389: log credit usage. ok/rate_limited sempre (são cobrados pela
  // Brave); error só quando trouxer quota_remaining (ver shouldRecordBraveResponse
  // acima) — nesse caso NUNCA conta como query real (guard em computeBraveCreditStats),
  // só preserva a leitura fresca do header.
  if (shouldRecordBraveResponse(response)) {
    recordBraveCredit({
      edition: args.edition,
      query,
      status: response.status,
      http_status: response.http_status,
      // (#2608 C) persist quota header for delta reconciliation
      ...(typeof response.quota_remaining === "number" ? { quota_remaining: response.quota_remaining } : {}),
      // (#7943) persist the monthly LIMIT alongside remaining — needed to detect
      // the "0 = no monthly cap" sentinel (Postpaid accounts) that makes
      // quota_remaining permanently uninformative for reconciliation.
      ...(typeof response.quota_limit_monthly === "number"
        ? { quota_limit_monthly: response.quota_limit_monthly }
        : {}),
    });
  }

  if (response.status !== "ok") {
    return {
      source: sourceName,
      outcome: "fail",
      duration_ms,
      query_used: query,
      method: "websearch_brave",
      articles: [],
      reason: `${response.status}: ${response.error_message ?? "unknown"}`,
    };
  }

  const articles: BatchArticle[] = [];
  let filtered_by_date = 0;
  let filtered_by_aggregator = 0;
  let filtered_by_relevance = 0;
  let filtered_by_non_editorial_path = 0;

  for (const r of response.results) {
    const { kept, reason } = processResult(r, sourceName, args.cutoffIso, discovered, query);
    if (kept) {
      articles.push(kept);
    } else if (reason === "date") filtered_by_date++;
    else if (reason === "aggregator") filtered_by_aggregator++;
    else if (reason === "non_editorial_path") filtered_by_non_editorial_path++;
    else if (reason === "relevance") filtered_by_relevance++;
  }

  // #1559 B: enriquecer top-N com OG tags (parallel fetches)
  let og_enriched = 0;
  let og_failed = 0;
  if (articles.length > 0) {
    const enrichResult = await enrichWithOgTags(articles);
    og_enriched = enrichResult.enriched;
    og_failed = enrichResult.failed;
  }

  return {
    source: sourceName,
    outcome: articles.length > 0 ? "ok" : "empty",
    duration_ms: Date.now() - startedAt, // recalcular após OG enrich
    query_used: query,
    method: "websearch_brave",
    articles,
    filtered_by_date,
    filtered_by_aggregator,
    filtered_by_relevance,
    filtered_by_non_editorial_path,
    og_enriched,
    og_failed,
  };
}

/**
 * #1559 B: enriquece top-N articles com OG metadata via fetch direto.
 * Brave snippet às vezes é pobre (FAQ truncado, sem date). OG tags do HTML
 * têm title/description/published_time de melhor qualidade.
 *
 * Falha de fetch (timeout, 4xx) → mantém snippet original. Defensive.
 * Atualiza article in-place quando OG retorna dados melhores.
 */
async function enrichWithOgTags(
  articles: BatchArticle[],
  topN: number = OG_ENRICH_TOP_N,
): Promise<{ enriched: number; failed: number }> {
  const targets = articles.slice(0, topN);
  let enriched = 0;
  let failed = 0;
  // Bounded concurrency via batches
  for (let i = 0; i < targets.length; i += OG_FETCH_CONCURRENCY) {
    const batch = targets.slice(i, i + OG_FETCH_CONCURRENCY);
    const results = await Promise.all(batch.map((a) => fetchOgMetadata(a.url)));
    for (let j = 0; j < batch.length; j++) {
      const og = results[j];
      const article = batch[j];
      if (!og) {
        failed++;
        continue;
      }
      let updated = false;
      // Só sobrescrever se OG retornou algo melhor (não-vazio + não-trivial)
      if (og.title && og.title.length > 5 && og.title !== article.title) {
        article.title = og.title;
        updated = true;
      }
      if (og.description && og.description.length > 20 && og.description !== article.summary) {
        article.summary = og.description;
        updated = true;
      }
      if (og.publishedTime && !article.date) {
        const d = new Date(og.publishedTime);
        if (!isNaN(d.getTime())) {
          article.date = d.toISOString().split("T")[0];
          updated = true;
        }
      }
      if (updated) enriched++;
    }
  }
  return { enriched, failed };
}

/**
 * Builds the site: query from source spec. If `site_query` already starts
 * with "site:", uses as-is; otherwise prefixes.
 */
export function buildSourceQuery(src: SourceSpec): string {
  const sq = src.site_query ?? "";
  const sitePart = sq.startsWith("site:") ? sq : `site:${sq}`;
  return `${sitePart} AI OR "inteligência artificial" OR "artificial intelligence"`;
}

async function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// ---------------------------------------------------------------------------
// Checkpoint por query (#7944)
// ---------------------------------------------------------------------------
//
// Stage 1 pode reiniciar várias vezes (crash, sessão interrompida, worktree
// colidindo — ver issue #7944, edição 260904: 6 restarts em ~1h30, cada um
// re-cobrando as ~53 queries Brave do zero). O `--out` final só é escrito
// atomicamente ao FIM de `main()` (ver renameSync abaixo) — um kill no meio
// perde 100% do progresso da tentativa, mesmo que dezenas de queries já
// tenham sido pagas à Brave.
//
// O checkpoint é um arquivo JSONL derivado do `--out` (mesmo diretório,
// escopado à MESMA edição — reruns de edições diferentes nunca colidem).
// Cada query bem-sucedida é apendada assim que completa, então um kill no
// meio preserva tudo que já rodou. Na próxima invocação (mesmo `--out`),
// cada query cujo checkpoint já tem outcome "ok"/"empty" é reaproveitada
// sem tocar a Brave; só "fail"/ausente é (re)executada.
//
// #7970: o checkpoint é APAGADO ao fim de um `main()` bem-sucedido (depois
// do `renameSync` do `--out`) — ele só existe enquanto a tentativa está
// INCOMPLETA, que é exatamente quando serve. Sem isto, uma reexecução
// DELIBERADA da mesma edição já terminada (`/diaria-1-pesquisa {mesma
// AAMMDD}` — uso documentado, tipicamente pra pegar notícias mais frescas)
// via `planQueriesWithCheckpoint` reaproveitaria TODAS as queries (`toRun`
// vazio), gerando zero chamadas Brave e regravando o `--out` com os MESMOS
// resultados antigos, em silêncio.

/** Pure: deriva o path do checkpoint incremental a partir do `--out` final. */
export function checkpointPathFor(outPath: string): string {
  return outPath.replace(/\.json$/i, "") + ".checkpoint.jsonl";
}

/**
 * Pure: chave de identidade de uma query no checkpoint. Separador NUL
 * (`\0`) -- nunca aparece em source name/query legitimos -- evita colisao
 * entre pares (source, query) distintos que, concatenados com um
 * separador comum (espaco, ex.), poderiam produzir a mesma string.
 */
export function checkpointKey(source: string, queryUsed: string): string {
  return `${source}\0${queryUsed}`;
}

/**
 * Pure: parseia um arquivo de checkpoint JSONL, tolerante a linha
 * corrompida/truncada (processo pode ter sido morto no meio de um append).
 * Quando a mesma chave aparece mais de uma vez, a ÚLTIMA ocorrência vence
 * (permite reprocessar uma query sem duplicar/sem precisar limpar o arquivo).
 */
export function parseCheckpointLines(raw: string): RunRecord[] {
  const byKey = new Map<string, RunRecord>();
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let rec: RunRecord;
    try {
      rec = JSON.parse(trimmed);
    } catch {
      continue; // linha corrompida/truncada — ignorar, não abortar o parse inteiro
    }
    if (!rec || typeof rec.source !== "string" || typeof rec.query_used !== "string") continue;
    byKey.set(checkpointKey(rec.source, rec.query_used), rec);
  }
  return [...byKey.values()];
}

/** Uma query planejada (source ou discovery topic) antes de rodar. */
export interface PlannedQuery {
  name: string; // source name, ou "discovery: <query truncada>"
  query: string;
  discovered: boolean;
}

/**
 * Pure: dado o checkpoint carregado e a lista de queries que este batch
 * precisa cobrir, separa as que já têm resultado reaproveitável (outcome
 * "ok"/"empty" no checkpoint — sucesso, mesmo sem artigos encontrados) das
 * que precisam ser (re)executadas contra a Brave (ausentes do checkpoint
 * OU outcome "fail" na tentativa anterior).
 */
export function planQueriesWithCheckpoint(
  planned: PlannedQuery[],
  checkpoint: RunRecord[],
): { toRun: PlannedQuery[]; reused: RunRecord[] } {
  const byKey = new Map(checkpoint.map((r) => [checkpointKey(r.source, r.query_used), r] as const));
  const toRun: PlannedQuery[] = [];
  const reused: RunRecord[] = [];
  for (const p of planned) {
    const hit = byKey.get(checkpointKey(p.name, p.query));
    if (hit && hit.outcome !== "fail") {
      reused.push(hit);
    } else {
      toRun.push(p);
    }
  }
  return { toRun, reused };
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const args = parseArgs(argv);

  const apiKey = process.env.BRAVE_API_KEY;
  if (!apiKey) {
    console.error("[fetch-websearch-batch] BRAVE_API_KEY ausente — caller deve fallback pra agents");
    process.exit(3); // exit code 3 = "no api key, fallback"
  }

  // Load sources
  const sources: SourceSpec[] = args.sources && existsSync(resolve(ROOT, args.sources))
    ? JSON.parse(readFileSync(resolve(ROOT, args.sources), "utf8"))
    : [];

  // Load discovery topics (aceita ambos shapes: array de strings ou array de {query})
  let discoveryTopics: DiscoveryTopic[] = [];
  if (args.discovery && existsSync(resolve(ROOT, args.discovery))) {
    const raw = JSON.parse(readFileSync(resolve(ROOT, args.discovery), "utf8"));
    if (Array.isArray(raw)) {
      discoveryTopics = raw.map((item) =>
        typeof item === "string" ? { query: item } : item,
      );
    }
  }


  // #2278: how-to PT-BR discovery queries — rotaciona por edição
  const _editionNum = parseInt(args.edition ?? "0", 10);
  // #7: warn when --edition is missing so callers know which rotation was used.
  // The orchestrator always passes --edition; this catches manual/test invocations.
  // #2305: guard against NaN (non-numeric --edition) — NaN !== 0, so the old
  // `=== 0` check missed it; use Number.isFinite to catch both 0 and NaN.
  if (!args.edition || !Number.isFinite(_editionNum) || _editionNum <= 0) {
    console.error("[fetch-websearch-batch] WARN: --edition not set or is invalid; how-to queries will use rotation slot 0 (first 3 topics). Pass --edition AAMMDD to rotate.");
  }
  // Skip how-to queries entirely when edition is NaN to avoid pushing undefined entries.
  const safeEditionNum = Number.isFinite(_editionNum) && _editionNum > 0 ? _editionNum : 0;
  const howtoQueries = getHowToDiscoveryQueries(safeEditionNum);
  for (const q of howtoQueries) {
    // NaN-safe: skip any undefined query (defensive, should not occur with safeEditionNum).
    if (q === undefined) {
      console.error("[fetch-websearch-batch] WARN: skipping undefined how-to query (edition rotation index out of range)");
      continue;
    }
    discoveryTopics.push({ query: q });
  }
  console.error(`[fetch-websearch-batch] +${howtoQueries.length} how-to PT-BR queries adicionadas (#2278)`);

  // #3916/#3918: +1 query dedicada ao ângulo crítico/impacto-negativo — rotaciona
  // por edição (mesmo esquema de safeEditionNum acima). Aditivo, não substitui
  // nenhuma query existente.
  const negativeImpactQueries = getNegativeImpactDiscoveryQueries(safeEditionNum);
  for (const q of negativeImpactQueries) {
    if (q === undefined) {
      console.error("[fetch-websearch-batch] WARN: skipping undefined negative-impact query (edition rotation index out of range)");
      continue;
    }
    discoveryTopics.push({ query: q });
  }
  console.error(`[fetch-websearch-batch] +${negativeImpactQueries.length} query(ies) de impacto-negativo adicionada(s) (#3916, #3918)`);

  // #8370 Peça 1: demanda de busca real (Google Keyword Planner, #8366) como
  // FONTE de queries — complementa as estáticas com um sinal exógeno que não
  // deriva do que já publicamos. Fail-soft: sem pull mensal ainda rodado,
  // `demandQueries` é [] e não muda nada do fluxo existente.
  const demandIdeas = loadSearchDemandIdeas(ROOT);
  const demandQueries = pickSearchDemandDiscoveryQueries(demandIdeas, safeEditionNum, 2);
  for (const q of demandQueries) {
    discoveryTopics.push({ query: q });
  }
  console.error(`[fetch-websearch-batch] +${demandQueries.length} query(ies) de demanda de busca adicionada(s) (#8370)`);

  const totalQueries = sources.length + discoveryTopics.length;
  console.error(
    `[fetch-websearch-batch] ${sources.length} fontes + ${discoveryTopics.length} discovery queries = ${totalQueries} total`,
  );

  // #7944: checkpoint por query — pula o que uma tentativa anterior desta
  // MESMA edição já resolveu com sucesso, mesmo que o `--out` final nunca
  // tenha sido escrito (restart no meio do batch).
  const outAbs = resolve(ROOT, args.out);
  const checkpointPath = checkpointPathFor(outAbs);
  const checkpointRaw = existsSync(checkpointPath) ? readFileSync(checkpointPath, "utf8") : "";
  const checkpointRecords = parseCheckpointLines(checkpointRaw);

  const plannedSourceQueries: PlannedQuery[] = sources.map((src) => ({
    name: src.name,
    query: buildSourceQuery(src),
    discovered: false,
  }));
  const plannedDiscoveryQueries: PlannedQuery[] = discoveryTopics.map((topic) => ({
    name: `discovery: ${topic.query.slice(0, 40)}`,
    query: topic.query,
    discovered: true,
  }));
  const planned = [...plannedSourceQueries, ...plannedDiscoveryQueries];

  const { toRun, reused } = planQueriesWithCheckpoint(planned, checkpointRecords);
  if (reused.length > 0) {
    console.error(
      `[fetch-websearch-batch] checkpoint (resume): ${reused.length}/${planned.length} queries já resolvidas numa tentativa anterior — 0 chamadas Brave pra elas. ${toRun.length} a (re)executar.`,
    );
  }

  // Rate-limited serial dispatch (Brave free tier: 1 req/sec) — só pras
  // queries que faltam ou falharam antes.
  const startBatch = Date.now();
  const freshByKey = new Map<string, RunRecord>();
  let queryIdx = 0;

  for (const p of toRun) {
    if (queryIdx > 0) await sleep(BRAVE_RATE_LIMIT_MS);
    queryIdx++;
    const result = await runQuery(p.query, p.name, args, apiKey, p.discovered);
    freshByKey.set(checkpointKey(p.name, p.query), result);
    // Append imediato — sobrevive a um kill do processo logo em seguida.
    appendFileSync(checkpointPath, JSON.stringify(result) + "\n", "utf8");
    console.error(
      `[fetch-websearch-batch] ${queryIdx}/${toRun.length} (+${reused.length} via checkpoint) ${p.name}: ${result.outcome} (${result.articles.length} articles, ${result.duration_ms}ms)`,
    );
  }

  // Reconstrói a ordem original (sources primeiro, depois discovery) a
  // partir do que rodou agora + do que veio do checkpoint.
  const reusedByKey = new Map(reused.map((r) => [checkpointKey(r.source, r.query_used), r] as const));
  const results: RunRecord[] = planned.map((p) => {
    const key = checkpointKey(p.name, p.query);
    const rec = freshByKey.get(key) ?? reusedByKey.get(key);
    if (!rec) throw new Error(`[fetch-websearch-batch] invariante quebrado: query "${p.name}" sem resultado fresco nem reaproveitado`);
    return rec;
  });

  const totalMs = Date.now() - startBatch;
  const totalArticles = results.reduce((s, r) => s + r.articles.length, 0);
  const ok = results.filter((r) => r.outcome === "ok").length;
  const empty = results.filter((r) => r.outcome === "empty").length;
  const fail = results.filter((r) => r.outcome === "fail").length;

  // Atomic write
  const tmpPath = outAbs + ".tmp";
  writeFileSync(tmpPath, JSON.stringify(results, null, 2), "utf8");
  const { renameSync } = await import("node:fs");
  renameSync(tmpPath, outAbs);

  // #7970: apagar o checkpoint SÓ depois do `--out` final estar gravado com
  // sucesso — o checkpoint existe pra sobreviver a uma tentativa
  // INTERROMPIDA (kill no meio), não pra sobreviver ao PRÓPRIO sucesso. Ver
  // o bloco de comentário no topo da seção "Checkpoint por query" acima pro
  // cenário de falha completo. Fail-soft: falha ao apagar (permissão, já
  // removido por outra tentativa concorrente) não deve derrubar um run que
  // já terminou com sucesso — só loga.
  try {
    if (existsSync(checkpointPath)) unlinkSync(checkpointPath);
  } catch (e) {
    console.error(`[fetch-websearch-batch] WARN: falha ao apagar checkpoint ${checkpointPath}: ${(e as Error).message}`);
  }

  console.error(
    `[fetch-websearch-batch] done in ${(totalMs / 1000).toFixed(1)}s: ${ok} ok, ${empty} empty, ${fail} fail, ${totalArticles} articles total (${reused.length} via checkpoint) → ${args.out}`,
  );
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error(`[fetch-websearch-batch] fatal: ${(e as Error).message}`);
    process.exit(1);
  });
}
