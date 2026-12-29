/**
 * finalize-stage1.ts (#720, #721)
 *
 * Encapsula os passos 1s do orchestrator (join de scores, filtro de score mínimo,
 * bypass de editor_submitted). Extraído do orchestrator para ser testável de forma
 * determinística.
 *
 * Responsabilidades:
 *   1. Join de scores: para cada artigo nos buckets, busca o score em `all_scored`
 *      por URL (igualdade de string). Se não encontrar (#720), tenta recovery por
 *      título normalizado e marca `score_recovered: true`.
 *   2. Filtro de score mínimo (#351): remove artigos com `score < 40` exceto
 *      - `flag === 'editor_submitted'` (inbox bypass)
 *      - artigos já em highlights ou runners_up
 *   3. Bypass editor_submitted endurece (#721): inbox bypass requer título
 *      não-placeholder, comprimento >= 15 e sem padrões de signup/meta.
 *      Falha → inclui o artigo mas marca `editor_submitted_placeholder: true`.
 *
 * Uso (via orchestrator — não chamado diretamente):
 *   import { joinScores, applyScoreFilter } from './finalize-stage1.ts';
 *
 * Ou como CLI (para debug):
 *   npx tsx scripts/finalize-stage1.ts \
 *     --scored data/editions/260506/_internal/tmp-scored.json \
 *     --categorized data/editions/260506/_internal/tmp-categorized.json \
 *     --out data/editions/260506/_internal/tmp-finalized.json \
 *     --edition 260506
 */

import { readFileSync, writeFileSync, existsSync } from "node:fs";
// #1068 phase 2: helpers de extração de past URLs reusados do dedup.ts.
import { extractPublishedUrlsBeforeWindow } from "./lib/past-editions-extract.ts"; // #15247
import { extractPastUrlsWithinDays, extractPastDestaqueUrls, DEFAULT_PAST_WINDOW, DEDUP_URL_WINDOW_DAYS } from "./dedup.ts";
import { dedupUrlKey, sanitizeUrlsDeep } from "./lib/url-utils.ts"; // #1863
import { normalizeCategorizedBuckets } from "./lib/categorized-buckets.ts"; // #1670
import { rootDomain, promoteHowTosFromRadar } from "./lib/use-melhor-curation.ts"; // #2336: domain-cap; #2448: radar→use_melhor
import { coverageBonus } from "./lib/coverage-bonus.ts"; // #3920
import { assessSourceReadability } from "./lib/diaria/source-readability.ts"; // #12258
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { parseArgsSimple as parseArgs, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
refuseDryRunEntrypoint(import.meta.url, "finalize-stage1.ts"); // #17821

const ROOT = resolve(import.meta.dirname, "..");

// ---------------------------------------------------------------------------
// Tipos
// ---------------------------------------------------------------------------

export interface Article {
  url: string;
  title?: string;
  flag?: string;
  score?: number;
  score_recovered?: boolean;
  editor_submitted_placeholder?: boolean;
  /** #7662: sender em `newsletter_auto_capture.always_consider_senders` — bypassa o piso de score abaixo, mesmo tratamento de `editor_submitted`. */
  always_consider?: boolean;
  [key: string]: unknown;
}

export interface ScoredEntry {
  url: string;
  score: number;
  [key: string]: unknown;
}

export interface ScoredOutput {
  highlights: Array<{ rank: number; score?: number; bucket: string; reason?: string; article?: Article; url?: string; [key: string]: unknown }>;
  runners_up: Array<{ article?: Article; url?: string; score?: number; [key: string]: unknown }>;
  all_scored: ScoredEntry[];
}

export interface CategorizedBuckets {
  lancamento: Article[];
  radar: Article[];
  use_melhor?: Article[];
  video?: Article[];
  [key: string]: unknown;
}

export interface JoinResult {
  article: Article;
  url_mismatch: boolean;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Normaliza título para comparação: lowercase, sem pontuação, sem espaços extras.
 * Usado pelo recovery de URL mismatch (#720).
 */
export function normalizeTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^\w\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Join de score por URL exata. Se não encontrado, tenta recovery via título normalizado.
 *
 * Returns:
 *  - `article` com `score` injetado (e `score_recovered: true` se via title-recovery)
 *  - `url_mismatch: true` se o score veio de recovery (URL diferente)
 *
 * Se ainda assim não encontrar: `score: null`, `url_mismatch: true` — logar warn.
 *
 * @param article  Artigo do pool de categorized
 * @param scoreMap Map<url, ScoredEntry> (igualdade de string — #720: NUNCA normalizar)
 * @param scoredList Lista completa de all_scored (para title recovery)
 */
export function joinScore(
  article: Article,
  scoreMap: Map<string, ScoredEntry>,
  scoredList: ScoredEntry[],
  titleIndex: Map<string, ScoredEntry>,
): JoinResult {
  // Tentativa 1: join por URL string exata (#720: sem canonicalização)
  const byUrl = scoreMap.get(article.url);
  if (byUrl !== undefined) {
    return {
      article: {
        ...article,
        score: byUrl.score,
        // #3916/#3918: propaga a tag do scorer pro artigo final — é assim que
        // artigos que NÃO viraram highlight/finalist (mas passaram pelo
        // scorer-chunk normalmente) também carregam negative_impact até
        // 01-categorized.json/01-approved.json.
        ...(byUrl.negative_impact === true ? { negative_impact: true } : {}),
        // #4842: idem para score_base/bonuses_applied — auditoria do rubrico
        // precisa chegar em TODO artigo aprovado, não só em highlights/finalists.
        ...(typeof byUrl.score_base === "number" ? { score_base: byUrl.score_base } : {}),
        ...(Array.isArray(byUrl.bonuses_applied) && (byUrl.bonuses_applied as unknown[]).length > 0
          ? { bonuses_applied: byUrl.bonuses_applied }
          : {}),
      },
      url_mismatch: false,
    };
  }

  // Tentativa 2: recovery por título normalizado
  const artTitle = article.title ? normalizeTitle(article.title) : "";
  if (artTitle.length > 0) {
    const byTitle = titleIndex.get(artTitle);
    if (byTitle !== undefined) {
      return {
        article: {
          ...article,
          score: byTitle.score,
          score_recovered: true,
          ...(byTitle.negative_impact === true ? { negative_impact: true } : {}),
          ...(typeof byTitle.score_base === "number" ? { score_base: byTitle.score_base } : {}),
          ...(Array.isArray(byTitle.bonuses_applied) && (byTitle.bonuses_applied as unknown[]).length > 0
            ? { bonuses_applied: byTitle.bonuses_applied }
            : {}),
        },
        url_mismatch: true,
      };
    }
  }

  // Não encontrado
  return {
    article: { ...article, score: null as unknown as number },
    url_mismatch: true,
  };
}

/**
 * Chaves de bucket reconhecidas. Inclui os nomes novos (#1629) e os legados
 * (pré-#1629) pra detecção robusta de qual nível do JSON contém os buckets.
 */
const KNOWN_BUCKET_KEYS = [
  "lancamento",
  "radar",
  "use_melhor",
  "video",
  // legacy (pré-#1629) — só pra detecção do nível correto em inputs antigos
  "pesquisa",
  "noticias",
  "tutorial",
] as const;

/**
 * Desembrulha o JSON de input pro shape `CategorizedBuckets`, aceitando os três
 * formatos que aparecem no pipeline (#1642):
 *   - `{ kept: { lancamento, radar, ... } }`        (filter-date-window.ts)
 *   - `{ categorized: { lancamento, radar, ... } }` (research-review-dates.ts)
 *   - `{ lancamento, radar, ... }`                  (flat)
 *
 * Antes desta função, o main() lia `raw.kept ?? raw` — quando o input vinha de
 * `research-review-dates.ts` (buckets sob `.categorized`), `raw.kept` era
 * undefined, caía em `raw`, e `raw.lancamento` ficava undefined → buckets
 * vazios → **perda silenciosa de artigos** (#1642). Aqui detectamos o nível que
 * de fato contém arrays de bucket e, se nenhum candidato tiver buckets
 * reconhecíveis, **falhamos alto** em vez de produzir output vazio.
 */
export function unwrapCategorizedInput(raw: unknown): CategorizedBuckets {
  if (!raw || typeof raw !== "object") {
    throw new Error("[finalize-stage1] input categorized inválido: não é objeto");
  }
  const obj = raw as Record<string, unknown>;

  const hasKnownBucket = (c: Record<string, unknown>): boolean =>
    KNOWN_BUCKET_KEYS.some((k) => Array.isArray(c[k]));

  // Ordem: wrappers explícitos antes do flat (um wrapper { kept: {...} } também
  // é um objeto e poderia falsa-positivar no flat se top-level tivesse buckets).
  const candidates: Array<unknown> = [obj.kept, obj.categorized, obj];
  for (const candidate of candidates) {
    if (candidate && typeof candidate === "object") {
      const c = candidate as Record<string, unknown>;
      if (hasKnownBucket(c)) {
        // #1670: remapear keys legacy (pesquisa+noticias→radar, tutorial→use_melhor)
        // pros nomes novos que o loop de bucketNames itera. Sem isso, um input
        // legacy-keyed passa hasKnownBucket mas seus artigos somem silenciosamente
        // (mesma classe do #1642). Spread preserva metadata extra; os 4 buckets
        // canônicos são sobrescritos pelos normalizados.
        return {
          ...c,
          ...normalizeCategorizedBuckets<Article>(c),
        } as unknown as CategorizedBuckets;
      }
    }
  }

  // Nenhum bucket reconhecível em .kept, .categorized ou top-level → schema
  // mismatch. Falhar alto previne a perda silenciosa do #1642.
  throw new Error(
    "[finalize-stage1] schema mismatch: nenhum bucket reconhecível em " +
      ".kept, .categorized ou top-level. Keys encontradas: " +
      `[${Object.keys(obj).join(", ")}]`,
  );
}

/**
 * Constrói os índices usados por joinScore a partir de `all_scored`.
 */
export function buildScoreIndexes(allScored: ScoredEntry[]): {
  scoreMap: Map<string, ScoredEntry>;
  titleIndex: Map<string, ScoredEntry>;
} {
  const scoreMap = new Map<string, ScoredEntry>();
  const titleIndex = new Map<string, ScoredEntry>();

  for (const entry of allScored) {
    // URL index: igualdade de string exata — sem canonicalização (#720)
    scoreMap.set(entry.url, entry);
    // Title index: para recovery
    const t = (entry as { title?: string }).title;
    if (t) {
      const nt = normalizeTitle(t);
      if (nt.length > 0 && !titleIndex.has(nt)) {
        titleIndex.set(nt, entry);
      }
    }
  }

  return { scoreMap, titleIndex };
}

// ---------------------------------------------------------------------------
// Bypass checks (#721)
// ---------------------------------------------------------------------------

const PLACEHOLDER_TITLE_RE = /^\((inbox|no title|sem título)\)$/i;
const SIGNUP_META_RE = /buttondown|subscribe|newsletter|sign.?up/i;

/**
 * Checa se o bypass de editor_submitted é válido (#721).
 *
 * Retorna `true` se o bypass deve ser concedido (artigo não tem score mínimo
 * mas tem flag editor_submitted com título válido).
 * Retorna `false` + motivo se o bypass falhou — artigo ainda entra mas com
 * `editor_submitted_placeholder: true`.
 */
export function checkEditorSubmittedBypass(
  article: Article,
): { bypass: true } | { bypass: false; reason: string } {
  const title = (article.title ?? "").trim();

  if (!title || PLACEHOLDER_TITLE_RE.test(title)) {
    return { bypass: false, reason: "title_empty_or_placeholder" };
  }
  if (title.length < 15) {
    return { bypass: false, reason: "title_too_short" };
  }
  if (SIGNUP_META_RE.test(title)) {
    return { bypass: false, reason: "title_matches_signup_meta" };
  }

  return { bypass: true };
}

// ---------------------------------------------------------------------------
// Filtro de score mínimo (#351 + #721)
// ---------------------------------------------------------------------------

/**
 * Aplica o filtro de score mínimo em um bucket de artigos.
 *
 * Artigos removidos:
 *   - score < threshold (default 40) E não são bypass legítimos
 *
 * Bypass legítimo: flag === 'editor_submitted' com título válido (#721).
 * Bypass inválido: inclui o artigo mas marca editor_submitted_placeholder.
 *
 * Artigos em highlightUrls ou runnerUpUrls são preservados sem verificação.
 */
/**
 * Pure (#1067): cap N URLs por domínio. Itera `articles` (assumidos ordenados
 * por score desc) e mantém os top N por hostname. URLs em `protectedUrls`
 * (highlights + runners_up do scorer) passam sempre — não contam pro cap nem
 * são droppadas. URLs com hostname inválido passam (defensive, warn).
 *
 * Retorna `{ kept, dropped }` onde dropped tem domain + score pra audit.
 */
export function applyDomainCap(
  articles: Article[],
  capPerDomain: number,
  protectedUrls: Set<string>,
): {
  kept: Article[];
  dropped: Array<{ url: string; title?: string; domain: string; score: number | null }>;
} {
  const kept: Article[] = [];
  const dropped: Array<{ url: string; title?: string; domain: string; score: number | null }> = [];
  const countByDomain = new Map<string, number>();

  for (const article of articles) {
    // Highlights/runners_up: passam sempre (issue #1067 explicit)
    if (protectedUrls.has(article.url)) {
      kept.push(article);
      continue;
    }

    let host: string | null = null;
    try {
      host = new URL(article.url).hostname.replace(/^www\./, "");
    } catch {
      // URL inválida — defensive pass-through. Outros validators downstream pegam.
    }
    if (!host) {
      kept.push(article);
      continue;
    }

    const count = countByDomain.get(host) ?? 0;
    if (count < capPerDomain) {
      kept.push(article);
      countByDomain.set(host, count + 1);
    } else {
      dropped.push({
        url: article.url,
        title: article.title,
        domain: host,
        score: (article.score as number | null | undefined) ?? null,
      });
    }
  }

  return { kept, dropped };
}

/**
 * Pure (#1068 phase 2): drop URLs que apareceram como secondary em edições
 * passadas E não foram promovidas a highlight neste run (= continuam em
 * bucket non-highlight no scored output).
 *
 * Phase 1 (em `scripts/dedup.ts`) bloqueia past-destaques e libera
 * past-secondaries pra passar pelo scorer. Esta phase 2 captura o caso
 * "past secondary + atual secondary = bloquear repetição real" depois que
 * o scorer já decidiu o que vai virar highlight.
 *
 * URLs em `highlightUrls` bypassam (foram promovidas — comportamento OK
 * conforme issue #1068). URLs com hostname inválido: passa (defensive).
 */
export function applyPastSecondaryFilter(
  articles: Article[],
  pastSecondaryUrls: Set<string>,
  highlightUrls: Set<string>,
): {
  kept: Article[];
  dropped: Array<{ url: string; title?: string; score: number | null }>;
} {
  const kept: Article[] = [];
  const dropped: Array<{ url: string; title?: string; score: number | null }> = [];
  // #14020/#14021: chave do dedup (`dedupUrlKey`: sem prefixo de idioma, sem
  // `www.`, http→https), a mesma do Pass 1 de `dedup.ts` — com `canonicalize`
  // a variante `/pt-BR/` ou `www.` do link passado passava como nova.
  const pastKeys = new Set([...pastSecondaryUrls].map(dedupUrlKey));
  const highlightKeys = new Set([...highlightUrls].map(dedupUrlKey));

  for (const article of articles) {
    const key = dedupUrlKey(article.url);
    // Promovido a highlight nesta edição: bypass (Phase 1 já permitiu)
    if (highlightUrls.has(article.url) || highlightKeys.has(key)) {
      kept.push(article);
      continue;
    }
    if (pastKeys.has(key)) {
      dropped.push({
        url: article.url,
        title: article.title,
        score: (article.score as number | null | undefined) ?? null,
      });
      continue;
    }
    kept.push(article);
  }

  return { kept, dropped };
}

export function applyScoreFilter(
  articles: Article[],
  threshold: number,
  highlightUrls: Set<string>,
  runnerUpUrls: Set<string>,
): {
  kept: Article[];
  removed: Array<{ url: string; title?: string; score: number | null }>;
  bypassed: Article[];
  bypassed_placeholders: Article[];
} {
  const kept: Article[] = [];
  const removed: Array<{ url: string; title?: string; score: number | null }> = [];
  const bypassed: Article[] = [];
  const bypassed_placeholders: Article[] = [];

  for (const article of articles) {
    const score = article.score as number | null | undefined;
    const isInHighlights = highlightUrls.has(article.url);
    const isInRunnerUp = runnerUpUrls.has(article.url);

    // Artigos em highlights/runners_up passam sempre
    if (isInHighlights || isInRunnerUp) {
      kept.push(article);
      continue;
    }

    // Score ok → passa
    if (score !== null && score !== undefined && score >= threshold) {
      kept.push(article);
      continue;
    }

    // Score abaixo do threshold — verificar bypass
    if (article.flag === "editor_submitted") {
      const check = checkEditorSubmittedBypass(article);
      if (check.bypass) {
        bypassed.push(article);
        kept.push(article);
      } else {
        // Bypass falhou: inclui mas marca placeholder (#721)
        const marked: Article = { ...article, editor_submitted_placeholder: true };
        bypassed_placeholders.push(marked);
        kept.push(marked);
      }
      continue;
    }

    // #7662: sender allowlisted bypassa o piso de score dentro da edição —
    // mesmo tratamento que load-carry-over.ts já dá a newsletter_extracted
    // no carry-over entre edições (#1278), agora estendido ao corte
    // intra-edição que a issue aponta como lacuna. Sem o check de título
    // placeholder do editor_submitted acima: o título aqui é sempre
    // sintético (`(newsletter:{sender})`), não uma submissão manual.
    if (article.always_consider === true) {
      bypassed.push(article);
      kept.push(article);
      continue;
    }

    // Artigo removido
    removed.push({
      url: article.url,
      title: article.title,
      score: score ?? null,
    });
  }

  return { kept, removed, bypassed, bypassed_placeholders };
}

// ---------------------------------------------------------------------------
// Função principal: join + filtro nos buckets
// ---------------------------------------------------------------------------

/**
 * Aplica join de scores e filtro de score mínimo a todos os buckets.
 * Retorna os buckets enriquecidos e métricas de log.
 */
// #1067: cap default de 3 URLs por domínio. Caller pode override via opts.
export const DEFAULT_DOMAIN_CAP = 3;

export function finalizeStage1(
  categorized: CategorizedBuckets,
  scoredOutput: ScoredOutput,
  options: {
    threshold?: number;
    domainCap?: number;
    /** #1068 phase 2: URLs em past-secondary (= apareceram como non-highlight
     * em edições passadas). Quando fornecido, drop pós-scorer dos URLs que
     * ficaram em bucket non-highlight neste run (= secondary→secondary). */
    pastSecondaryUrls?: Set<string>;
    /** #15247: URLs publicadas antes da janela de URL (#15183). Pega o link
     * que entrou depois do dedup (troca por fonte primária). Mesmo bypass de
     * highlight; submissão do editor fica (já marcada ou a marcar no gate). */
    oldPublishedUrls?: Map<string, string>;
  } = {},
): {
  buckets: CategorizedBuckets;
  url_mismatches: Array<{ article_url: string; article_title?: string }>;
  removed_total: number;
  bypass_placeholders: Array<{ url: string; title?: string }>;
  domain_capped: Array<{ url: string; title?: string; domain: string; score: number | null }>;
  past_secondary_dropped: Array<{ url: string; title?: string; score: number | null }>;
  /** #2448: how-tos do RADAR promovidos para USE MELHOR. */
  radar_promoted_to_use_melhor: number;
} {
  const threshold = options.threshold ?? 40;
  const domainCap = options.domainCap ?? DEFAULT_DOMAIN_CAP;
  const pastSecondaryUrls = options.pastSecondaryUrls ?? new Set<string>();
  const oldPublishedByKey = new Map<string, string>();
  for (const [url, aammdd] of options.oldPublishedUrls ?? []) {
    oldPublishedByKey.set(dedupUrlKey(url), aammdd);
  }
  const { scoreMap, titleIndex } = buildScoreIndexes(scoredOutput.all_scored);

  // URLs já em highlights e runners_up (excluídas do filtro de score)
  const highlightUrls = new Set<string>();
  for (const h of scoredOutput.highlights) {
    const url = h.url ?? h.article?.url;
    if (url) highlightUrls.add(url as string);
  }
  const runnerUpUrls = new Set<string>();
  for (const r of scoredOutput.runners_up) {
    const url = (r as { url?: string }).url ?? (r as { article?: { url?: string } }).article?.url;
    if (url) runnerUpUrls.add(url as string);
  }

  const urlMismatches: Array<{ article_url: string; article_title?: string }> = [];
  let removedTotal = 0;
  const bypassPlaceholders: Array<{ url: string; title?: string }> = [];
  const domainCapped: Array<{ url: string; title?: string; domain: string; score: number | null }> = [];
  const pastSecondaryDropped: Array<{ url: string; title?: string; score: number | null }> = [];
  // #1067: highlights + runners_up bypassam o cap por domínio (issue explicit).
  const protectedUrls = new Set([...highlightUrls, ...runnerUpUrls]);

  const bucketNames = ["lancamento", "radar", "use_melhor", "video"] as const;
  const enriched: Record<string, Article[]> = {};

  for (const bucket of bucketNames) {
    const articles = (categorized[bucket] as Article[] | undefined) ?? [];

    // Step 1: join scores
    const joined: Article[] = [];
    for (const article of articles) {
      const { article: enrichedArticle, url_mismatch } = joinScore(
        article,
        scoreMap,
        scoredOutput.all_scored,
        titleIndex,
      );
      // #3920: audit do bônus de cobertura no artigo final do bucket. O score
      // já vem BOOSTADO do all_scored (bônus somado em merge-scored-chunks).
      // Recompute determinístico a partir do cluster_sources (mesmo helper),
      // sem re-somar — mantido só pra `score_bonus_coverage` (compat).
      const clusterSources = (enrichedArticle as { cluster_sources?: unknown[] }).cluster_sources;
      const extraSources = Array.isArray(clusterSources) ? clusterSources.length : 0;
      const score = enrichedArticle.score as number | null | undefined;
      if (extraSources > 0 && typeof score === "number") {
        const bonus = coverageBonus(extraSources);
        (enrichedArticle as { score_bonus_coverage?: number }).score_bonus_coverage = bonus;
      }
      // #9365: auditoria do bônus de menção em newsletter SÓ quando ele de
      // fato entrou no score — i.e. `bonuses_applied` (vindo do all_scored do
      // merge-scored-chunks) traz `newsletter:+N`. No fallback single-call do
      // scorer o merge não roda e o bônus não é somado; gravar o campo ali
      // afirmaria um bônus que não existe (review PR #9434).
      const applied = (enrichedArticle as { bonuses_applied?: unknown }).bonuses_applied;
      const newsletterEntry = (Array.isArray(applied) ? (applied as unknown[]) : [])
        .filter((b): b is string => typeof b === "string")
        .find((b) => /^newsletter:\+\d+$/.test(b));
      if (newsletterEntry && typeof score === "number") {
        (enrichedArticle as { score_bonus_newsletter?: number }).score_bonus_newsletter = Number(newsletterEntry.split("+")[1]);
      }
      // #12258: marca o item cuja fonte não foi lida (403/vídeo/resumo curto)
      // — o gate do Stage 4 lista esses itens e o swap avisa ao promover um.
      // O desconto de score já veio do all_scored (merge-scored-chunks); aqui
      // só a marcação, que vale também no fallback single-call do scorer.
      const readability = assessSourceReadability(enrichedArticle);
      if (!readability.readable) {
        (enrichedArticle as { source_readable?: boolean }).source_readable = false;
        (enrichedArticle as { source_unreadable_reason?: string }).source_unreadable_reason = readability.reason;
      }
      // #4842: score_base já foi propagado por joinScore a partir de
      // all_scored (decomposição completa: score_base do scorer-chunk +
      // bonuses_applied, coverage incluso). Só cai no fallback abaixo quando
      // all_scored não trouxe decomposição (all_scored de edição/versão
      // anterior ao #4842) — nesse caso o único bônus rastreável é o de
      // cobertura, recomputado acima.
      if (typeof enrichedArticle.score_base !== "number" && typeof score === "number") {
        const bonus = extraSources > 0 ? coverageBonus(extraSources) : 0;
        (enrichedArticle as { score_base?: number }).score_base = score - bonus;
      }
      joined.push(enrichedArticle);
      if (url_mismatch) {
        urlMismatches.push({ article_url: article.url, article_title: article.title });
      }
    }

    // Step 2: sort by score desc (null scores go last)
    joined.sort((a, b) => {
      const sa = (a.score as number | null | undefined) ?? -1;
      const sb = (b.score as number | null | undefined) ?? -1;
      return sb - sa;
    });

    // Step 3: apply score filter
    const { kept, removed, bypassed_placeholders } = applyScoreFilter(
      joined,
      threshold,
      highlightUrls,
      runnerUpUrls,
    );

    enriched[bucket] = kept;
    removedTotal += removed.length;
    for (const bp of bypassed_placeholders) {
      bypassPlaceholders.push({ url: bp.url, title: bp.title });
    }
  }

  // Step 3.4 (#1068 phase 2): drop URLs em past-secondary que não viraram
  // highlight neste run. Phase 1 (dedup.ts) liberou todas pra passar pelo
  // scorer; aqui retiramos as que ficaram em bucket non-highlight (=
  // secondary→secondary, repetição real do conteúdo).
  if (oldPublishedByKey.size > 0) {
    const highlightKeys = new Set([...highlightUrls].map(dedupUrlKey));
    for (const bucket of bucketNames) {
      enriched[bucket] = (enriched[bucket] ?? []).flatMap((article) => {
        const key = dedupUrlKey(article.url);
        const oldEdition = oldPublishedByKey.get(key);
        if (!oldEdition || highlightKeys.has(key)) return [article];
        if (article.flag === "editor_submitted") {
          const note = `url já publicada na edição ${oldEdition}, fora da janela de URL repetida (#15183)`;
          return [{ ...article, old_publication_flagged: note }];
        }
        console.error(`[finalize-stage1] URL já publicada na edição ${oldEdition} (#15247): ${article.url}`);
        return [];
      });
    }
  }

  if (pastSecondaryUrls.size > 0) {
    for (const bucket of bucketNames) {
      const { kept: filtered, dropped } = applyPastSecondaryFilter(
        enriched[bucket] ?? [],
        pastSecondaryUrls,
        highlightUrls,
      );
      enriched[bucket] = filtered;
      pastSecondaryDropped.push(...dropped);
    }
    if (pastSecondaryDropped.length > 0) {
      console.error(
        `[finalize-stage1] past-secondary filter (#1068 phase 2): dropped ${pastSecondaryDropped.length} URL(s)`,
      );
      for (const d of pastSecondaryDropped) {
        console.error(`  ${d.url} | title: ${d.title?.slice(0, 80) ?? "(sem)"}`);
      }
    }
  }

  // Step 3.5 (#1067 — global): cap N URLs por domínio ATRAVÉS de todos os
  // buckets. Antes (per-bucket) editor podia ter 3 exame.com em radar + 3
  // em lancamento = 6 totais do mesmo domínio. Agora cap é global: top N por
  // hostname considerando o universo inteiro de candidatos kept.
  //
  // Estratégia: agregar tudo num flat sorted-by-score, aplicar cap, depois
  // re-distribuir pelos buckets originais. Highlights/runners_up bypassam via
  // protectedUrls (issue #1067 explicit).
  type FlatEntry = { bucket: string; article: Article };
  const flat: FlatEntry[] = [];
  for (const bucket of bucketNames) {
    for (const a of enriched[bucket] ?? []) flat.push({ bucket, article: a });
  }
  flat.sort((a, b) => {
    const sa = (a.article.score as number | null | undefined) ?? -1;
    const sb = (b.article.score as number | null | undefined) ?? -1;
    return sb - sa;
  });

  const globalCountByDomain = new Map<string, number>();
  const droppedUrls = new Set<string>();
  for (const entry of flat) {
    if (protectedUrls.has(entry.article.url)) continue;
    let host: string | null = null;
    try {
      host = new URL(entry.article.url).hostname.replace(/^www\./, "");
    } catch {
      continue; // URL inválida passa (defensive)
    }
    const count = globalCountByDomain.get(host) ?? 0;
    if (count >= domainCap) {
      droppedUrls.add(entry.article.url);
      domainCapped.push({
        url: entry.article.url,
        title: entry.article.title,
        domain: host,
        score: (entry.article.score as number | null | undefined) ?? null,
      });
    } else {
      globalCountByDomain.set(host, count + 1);
    }
  }

  if (droppedUrls.size > 0) {
    for (const bucket of bucketNames) {
      enriched[bucket] = (enriched[bucket] ?? []).filter(
        (a) => !droppedUrls.has(a.url),
      );
    }
  }

  if (domainCapped.length > 0) {
    // Log audit summary — orchestrator pode pipear pra run-log se quiser.
    const byDomain = new Map<string, number>();
    for (const d of domainCapped) {
      byDomain.set(d.domain, (byDomain.get(d.domain) ?? 0) + 1);
    }
    console.error(
      `[finalize-stage1] domain cap (${domainCap}): dropped ${domainCapped.length} URLs across ${byDomain.size} domain(s)`,
    );
    for (const [domain, count] of byDomain) {
      console.error(`  ${domain}: −${count}`);
    }
  }

  // Step 3.7 (#2448): promover how-tos do RADAR para USE MELHOR.
  // Alguns tutoriais chegam ao RADAR porque o categorizador não os reconheceu
  // (domínio neutro, slug sem how-to) mas o título é claramente um how-to
  // acionável ("Como montar um PC para IA local", "Tutorial passo a passo...").
  // Máximo de 2 promoções para não esvaziar o RADAR.
  //
  // #2469 (finding 1): movido para ANTES do Step 3.6 (cap de domínio por-bucket).
  // Antes, itens promovidos escapavam do USE_MELHOR_DOMAIN_CAP=1 porque a promoção
  // rodava APÓS o cap — um how-to de docs.aws.amazon.com podia virar o 2º item de
  // amazon.com em use_melhor. Agora o Step 3.6 aplica o cap sobre o pool já com
  // os promovidos incluídos.
  let radarPromotedCount = 0;
  {
    const radarArr = (enriched["radar"] as Article[] | undefined) ?? [];
    const umArr = (enriched["use_melhor"] as Article[] | undefined) ?? [];
    if (radarArr.length > 0) {
      const { newUseMelhor, newRadar, promoted } = promoteHowTosFromRadar(
        radarArr as Array<{ url: string; title?: string; summary?: string; [k: string]: unknown }>,
        umArr as Array<{ url: string; title?: string; summary?: string; [k: string]: unknown }>,
        2, // maxPromote
      );
      if (promoted > 0) {
        enriched["use_melhor"] = newUseMelhor as Article[];
        enriched["radar"] = newRadar as Article[];
        radarPromotedCount = promoted;
        console.error(
          `[finalize-stage1] radar→use_melhor (#2448): promovidos ${promoted} how-to(s) do RADAR`,
        );
        for (const a of newUseMelhor.slice(0, promoted)) {
          console.error(`  + ${a.url.slice(0, 80)} | "${(a.title ?? "").slice(0, 60)}"`);
        }
      }
    }
  }

  // Step 3.6 (#2313 #5): cap de domínio por-bucket para use_melhor = 1.
  // O cap global (Step 3.5) é 3 (DEFAULT_DOMAIN_CAP) — suficiente para radar/lancamento,
  // mas insuficiente para use_melhor onde 3× AWS ou 2× langchain ainda sobram.
  // Em split-articles-for-scoring.ts já há maxPerDomain:2 (pré-scoring), mas após o
  // scorer o global cap de 3 pode trazer 3 do mesmo domínio de volta.
  // Fix: aplicar cap 1 por domínio exclusivamente no bucket use_melhor pós-global-cap
  // E pós-promoção (Step 3.7 agora roda antes — #2469 finding 1).
  const USE_MELHOR_DOMAIN_CAP = 1;
  if ((enriched["use_melhor"] ?? []).length > 0) {
    const umCountByDomain = new Map<string, number>();
    const umDropped: Array<{ url: string; title?: string; domain: string; score: number | null }> = [];
    enriched["use_melhor"] = (enriched["use_melhor"] ?? []).filter((a) => {
      if (protectedUrls.has(a.url)) return true; // highlight/runner-up bypassa
      // #2336: usa rootDomain (colapsa subdomínios) em vez de hostname —
      // para que aws.amazon.com e docs.aws.amazon.com contem juntos sob cap=1,
      // alinhado com dedupeUseMelhorBucket que também usa rootDomain.
      const host = rootDomain(a.url);
      if (!host) return true; // URL inválida ou rootDomain vazio passa (defensive)
      const count = umCountByDomain.get(host) ?? 0;
      if (count >= USE_MELHOR_DOMAIN_CAP) {
        umDropped.push({ url: a.url, title: a.title, domain: host, score: a.score ?? null });
        return false;
      }
      umCountByDomain.set(host, count + 1);
      return true;
    });
    if (umDropped.length > 0) {
      console.error(
        `[finalize-stage1] use_melhor domain cap (${USE_MELHOR_DOMAIN_CAP}): ` +
        `dropped ${umDropped.length} URL(s) (#2313/#5)`,
      );
      for (const d of umDropped) {
        console.error(`  ${d.domain}: ${d.url.slice(0, 80)}`);
      }
      // Adicionar ao domainCapped geral para auditoria
      domainCapped.push(
        ...umDropped.map((d) => ({
          url: d.url,
          title: d.title,
          domain: d.domain,
          score: d.score, // #2321: usar score real (não null) para logs de auditoria úteis
        })),
      );
    }
  }

  return {
    buckets: {
      ...categorized,
      ...enriched,
    },
    url_mismatches: urlMismatches,
    removed_total: removedTotal,
    bypass_placeholders: bypassPlaceholders,
    domain_capped: domainCapped,
    past_secondary_dropped: pastSecondaryDropped,
    radar_promoted_to_use_melhor: radarPromotedCount,
  };
}

// ---------------------------------------------------------------------------
// CLI (debug)
// ---------------------------------------------------------------------------

function logWarn(edition: string | null, message: string, details: unknown): void {
  const args = [
    "npx", "tsx", "scripts/log-event.ts",
    "--level", "warn",
    "--agent", "finalize-stage1",
    "--message", message,
    "--details", JSON.stringify(details),
  ];
  if (edition) args.push("--edition", edition, "--stage", "1");
  spawnSync(args[0], args.slice(1), { cwd: ROOT, stdio: "inherit" });
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const scoredPath = args["scored"];
  const categorizedPath = args["categorized"];
  const outPath = args["out"];
  const edition = args["edition"] ?? null;

  if (!scoredPath || !categorizedPath || !outPath) {
    console.error(
      "Uso: finalize-stage1.ts --scored <tmp-scored.json> --categorized <tmp-categorized.json> --out <tmp-finalized.json> [--edition AAMMDD]",
    );
    process.exit(1);
  }

  const scoredOutput: ScoredOutput = JSON.parse(readFileSync(resolve(ROOT, scoredPath), "utf8"));
  const raw = JSON.parse(readFileSync(resolve(ROOT, categorizedPath), "utf8"));
  // categorized pode vir como `{ kept: {...} }` (filter-date-window),
  // `{ categorized: {...} }` (research-review-dates, #1642) ou flat. unwrap
  // detecta o nível correto e falha alto em caso de mismatch (em vez de
  // produzir buckets vazios silenciosamente).
  const categorized: CategorizedBuckets = unwrapCategorizedInput(raw);

  // #1068 phase 2: carrega past URLs flat - past destaque URLs = past-secondary.
  // Caller pode override via --past-editions e --editions-dir; defaults
  // batem com convenções do dedup.ts.
  const pastEditionsPath = args["past-editions"] ?? "data/past-editions.md";
  const editionsDir = args["editions-dir"] ?? "data/editions";
  // Alinhar com dedup.ts (DEFAULT_PAST_WINDOW). Mismatch anterior (14) fazia
  // phase 2 dropar past-secondary fora da janela que phase 1 já tinha
  // permitido — comportamento incoerente entre as duas fases.
  const window = args["window"] ? parseInt(args["window"], 10) : DEFAULT_PAST_WINDOW;
  let pastSecondaryUrls: Set<string> = new Set();
  const pastMdAbs = resolve(ROOT, pastEditionsPath);
  let oldPublishedUrls: Map<string, string> = new Map();
  if (existsSync(pastMdAbs)) {
    try {
      const pastMd = readFileSync(pastMdAbs, "utf8");
      // #9955: URL na mesma janela em DIAS do dedup.ts (DEDUP_URL_WINDOW_DAYS).
      const allPastUrls = extractPastUrlsWithinDays(pastMd, DEDUP_URL_WINDOW_DAYS, edition ?? undefined);
      const pastDestaque = extractPastDestaqueUrls(
        resolve(ROOT, editionsDir),
        window,
        edition ?? undefined,
        DEDUP_URL_WINDOW_DAYS,
      );
      oldPublishedUrls = extractPublishedUrlsBeforeWindow(
        pastMd,
        resolve(ROOT, editionsDir),
        DEDUP_URL_WINDOW_DAYS,
        edition ?? undefined,
      );
      // Set difference: past flat \ past destaques = past secondary
      pastSecondaryUrls = new Set(
        [...allPastUrls].filter((u) => !pastDestaque.has(u)),
      );
    } catch (e) {
      console.warn(
        `[finalize-stage1] WARN: falha ao carregar past-secondary URLs (#1068 phase 2): ${(e as Error).message}`,
      );
    }
  }

  const { buckets, url_mismatches, removed_total, bypass_placeholders, domain_capped, past_secondary_dropped, radar_promoted_to_use_melhor } = finalizeStage1(
    categorized,
    scoredOutput,
    { pastSecondaryUrls, oldPublishedUrls },
  );

  // Log warn por URL mismatches (#720)
  if (url_mismatches.length > 0) {
    console.warn(
      `[finalize-stage1] WARN: ${url_mismatches.length} URL mismatch(es) entre scorer e pool`,
    );
    for (const m of url_mismatches) {
      const truncTitle = m.article_title ? m.article_title.slice(0, 80) : "(sem título)";
      console.warn(`  - ${truncTitle} | url: ${m.article_url}`);
    }
    logWarn(edition, "scorer URL mismatch(es) detectados", {
      count: url_mismatches.length,
      mismatches: url_mismatches.map((m) => ({
        url: m.article_url,
        title: m.article_title?.slice(0, 80),
      })),
    });
  }

  if (removed_total > 0) {
    console.warn(`[finalize-stage1] scorer threshold filter: removidos ${removed_total} artigos com score < 40`);
  }

  // Log bypass placeholders (#721)
  for (const bp of bypass_placeholders) {
    console.warn(
      `[finalize-stage1] inbox bypass strict-mode failed: title too short or placeholder | url: ${bp.url} | title: ${bp.title?.slice(0, 80) ?? ""}`,
    );
  }

  // #1863: strip determinístico de sufixo de markdown (`)=`, `]=`, `)` solto)
  // dos campos `url` dos BUCKETS (lancamento/radar/use_melhor/video) — DEPOIS do
  // join por URL exata (#720), pra a URL limpa chegar ao 01-categorized.md/gate.
  // A limpeza autoritativa do 01-approved.json (que tem highlights + runners_up)
  // mora no apply-gate-edits. Caso 260605: `…/meta-business-agent/)=`.
  sanitizeUrlsDeep(buckets);

  writeFileSync(resolve(ROOT, outPath), JSON.stringify(buckets, null, 2), "utf8");
  process.stdout.write(
    JSON.stringify({
      out: outPath,
      url_mismatches: url_mismatches.length,
      removed_total,
      bypass_placeholders: bypass_placeholders.length,
      domain_capped: domain_capped.length,
      past_secondary_dropped: past_secondary_dropped.length,
      radar_promoted_to_use_melhor,
    }) + "\n",
  );
}

if (isMainModule(import.meta.url)) {
  main();
}
