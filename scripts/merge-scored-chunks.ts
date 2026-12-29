/**
 * merge-scored-chunks.ts (#1611)
 *
 * Etapa 3 do scorer chunked-parallel (após os K agents `scorer-chunk`). Junta os
 * `{url, score}` de todos os chunks, reconstrói o pool completo a partir do
 * `categorized` original, e emite:
 *
 *   - all_scored: TODOS os artigos com score, ordenados por score desc. É o
 *     contrato que finalize-stage1.ts consome (join por URL exata).
 *   - finalists: os top-N artigos COMPLETOS (com score + bucket) que vão pro
 *     agent `scorer-select` escolher os 6 destaques + ordem editorial — até
 *     N+2: a garantia do #9359 acrescenta até 2 lançamentos oficiais de
 *     laboratório de fronteira que ficaram abaixo do corte (ordem por score
 *     desc preservada, pois vêm de depois do corte).
 *
 * Guard: se a contagem de artigos pontuados não bater com o pool, ECOA warning
 * no stderr e marca `incomplete: true` no manifest — um chunk pode ter falhado.
 * Artigos sem score recebem score 0 (finalize-stage1 depois os filtra por <40),
 * para nunca sumirem silenciosamente do all_scored.
 *
 * URLs são opacas (#720): join por igualdade de string, sem canonicalizar.
 *
 * --categorized DEVE ser o pool CAPADO emitido por split-articles-for-scoring.ts
 * via --pool-out (`tmp-scoring-pool.json`), NÃO `tmp-dates-reviewed.json` (#2496).
 * O pool capado é exatamente o que foi distribuído nos chunks — passar o pool
 * não-capado faz os itens use_melhor capados aparecerem como `missing` → falso
 * `catastrophic`. (finalize-stage1.ts é o oposto: usa tmp-dates-reviewed.json.)
 *
 * Uso:
 *   npx tsx scripts/merge-scored-chunks.ts \
 *     --categorized data/editions/{AAMMDD}/_internal/tmp-scoring-pool.json \
 *     --chunk-scores data/editions/{AAMMDD}/_internal/scoring-chunks/scored-chunk-0.json,...,scored-chunk-2.json \
 *     --allscored-out data/editions/{AAMMDD}/_internal/tmp-allscored.json \
 *     --finalists-out data/editions/{AAMMDD}/_internal/tmp-finalists.json \
 *     [--top 15] [--require-done]
 *
 * Output stdout: JSON manifest { pool_size, scored_count, finalists_count, incomplete }.
 *
 * #11749 — `--require-done`: cada `scored-chunk-{i}.json` precisa do marcador
 * de conclusão `scored-chunk-{i}.json.done`, que o `scorer-chunk` grava como
 * ÚLTIMO passo (depois de validar e de qualquer correção no arquivo). JSON
 * parseável não prova que o agente terminou: na edição 261103 o Agent voltou
 * assíncrono, o merge leu um chunk válido que o agente ainda estava corrigindo
 * e um artigo teria ficado com score 0 em silêncio (`incomplete` com gap ≤ 2
 * não bloqueia). Chunk sem marcador, ou com marcador mais velho que o arquivo
 * (o agente reescreveu depois de marcar), é PENDENTE: o merge não grava nada,
 * imprime `{ pending: true, pending_chunks }` e sai com exit 3 — esperar os
 * agentes terminarem e rodar de novo.
 *
 * Exit codes: 0 ok/incompleto-recuperável · 1 erro de args/input ·
 * 2 catastrófico (#1669) · 3 chunk(s) pendente(s) (#11749, só com --require-done).
 */

import { readFileSync, statSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import {
  flattenCategorized,
  type Article,
  type Categorized,
} from "./split-articles-for-scoring.ts";
import { parseArgs as parseCliArgs, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { coverageBonus } from "./lib/coverage-bonus.ts"; // #3920
import { articleNewsletterMentions, newsletterMentionBonus } from "./lib/newsletter-mention-bonus.ts"; // #9365
import { SOURCE_UNREADABLE_BONUS_ENTRY, sourceUnreadablePenalty } from "./lib/diaria/source-readability.ts"; // #12258
import { isGuaranteedFrontierLaunch, pickFrontierLaunchFinalists } from "./lib/frontier-signals.ts"; // #9359

import { recordScorerFinalists } from "./lib/scorer-inputs.ts"; // #16233
refuseDryRunEntrypoint(import.meta.url, "merge-scored-chunks.ts"); // #17821

const ROOT = resolve(import.meta.dirname, "..");

export interface ScorePair {
  url: string;
  score: number;
  // #4842: decomposição do score para auditoria retroativa do rubrico.
  // score_base = nota antes de qualquer bônus/penalidade itemizado (relevância
  // + atualidade); bonuses_applied = entradas "<slug>:+N"/"<slug>:-N" pelos
  // bônus/penalidades que o scorer-chunk (LLM) de fato aplicou. Ambos
  // opcionais no input do chunk (compat com agentes/versões antigas que não
  // decompõem) — merge-scored-chunks sempre normaliza score_base pra um valor
  // presente no output final (ver mergeChunks).
  score_base?: number;
  bonuses_applied?: string[];
  // #3916/#3918: artigo documenta impacto NEGATIVO real da IA (tag do
  // scorer-chunk/scorer). Opcional — omitido/false para o resto do pool.
  negative_impact?: boolean;
}

export interface ChunkScoreFile {
  all_scored?: ScorePair[];
  scored?: ScorePair[];
}

export interface Finalist {
  url: string;
  score: number;
  bucket: string;
  article: Article;
}

export interface MergeResult {
  all_scored: ScorePair[];
  finalists: Finalist[];
  /**
   * #9359: URLs acrescentadas aos finalistas ALÉM do top-N pela garantia de
   * lançamento oficial de laboratório de fronteira (vazio na maioria dos dias).
   */
  frontier_launch_added: string[];
  pool_size: number;
  scored_count: number;
  missing_count: number; // pool_size - scored_count
  failed_chunks: number; // chunk files que não carregaram (ausente/corrompido)
  incomplete: boolean; // qualquer gap (scored_count < pool_size)
  /**
   * Perda CATASTRÓFICA — um chunk inteiro sumiu (failed_chunks > 0) ou o gap é
   * grande demais pra ser ruído de agente (> MAX_BENIGN_MISSING). Distingue
   * "1-2 artigos omitidos" (recuperável, segue com warning) de "~30 artigos —
   * uma fatia round-robin dos MELHORES — perdidos" (exige retry/single-call
   * fallback, senão o #1 highlight some silenciosamente). #1567 audit finding F.
   */
  catastrophic: boolean;
}

/** Gap ≤ isto = ruído recuperável de agente; acima (ou chunk inteiro perdido) = catastrófico. */
export const MAX_BENIGN_MISSING = 2;

const BUCKET_ORDER = ["lancamento", "radar", "use_melhor", "video"] as const;
function bucketOf(a: Article): string {
  // #1629: article.category é Category (per-article) — mapear pra Bucket (per-seção).
  switch (a.category) {
    case "lancamento":
      return "lancamento";
    case "pesquisa":
    case "noticias":
      return "radar";
    case "tutorial":
      return "use_melhor";
    case "video":
      return "video";
    default:
      return "radar"; // fallback safe
  }
}

/**
 * Lê e parseia os chunk files, tolerando arquivos ausentes/corrompidos. Um chunk
 * que falha (não escrito, truncado por socket error, JSON inválido) é PULADO com
 * warning — os demais chunks sobrevivem, e os artigos do chunk perdido caem no
 * guard `incomplete` do mergeChunks (score 0 → filtrados em finalize-stage1).
 * Sem isso, 1 chunk corrompido derrubaria todo o trabalho paralelo (#1611).
 */
export function loadChunks(
  paths: string[],
  readFile: (p: string) => string,
): { chunks: ChunkScoreFile[]; failed: string[] } {
  const chunks: ChunkScoreFile[] = [];
  const failed: string[] = [];
  for (const p of paths) {
    try {
      chunks.push(JSON.parse(readFile(p)));
    } catch (e) {
      failed.push(p);
      process.stderr.write(
        `WARN [merge-scored-chunks]: chunk ilegível pulado (${p}): ${(e as Error).message}\n`,
      );
    }
  }
  return { chunks, failed };
}

/** #11749: sufixo do marcador de conclusão que o `scorer-chunk` grava por último. */
export const DONE_MARKER_SUFFIX = ".done";

export function doneMarkerPath(chunkPath: string): string {
  return `${chunkPath}${DONE_MARKER_SUFFIX}`;
}

export interface PendingChunk {
  path: string;
  reason: "chunk-ausente" | "marcador-ausente" | "reescrito-depois-do-marcador";
}

/**
 * #11749: chunks cujo agente ainda não terminou. `mtimeOf` devolve o mtime em
 * ms ou `null` quando o arquivo não existe. Chunk ausente E sem marcador é
 * pendente (o agente nem gravou ainda); chunk ausente COM marcador não é —
 * o agente terminou sem arquivo, e o merge trata como chunk ilegível
 * (catastrófico, exit 2), como antes.
 */
export function findPendingChunks(
  paths: string[],
  mtimeOf: (p: string) => number | null,
): PendingChunk[] {
  const pending: PendingChunk[] = [];
  for (const p of paths) {
    const chunkMtime = mtimeOf(p);
    const markerMtime = mtimeOf(doneMarkerPath(p));
    if (markerMtime == null) {
      pending.push({ path: p, reason: chunkMtime == null ? "chunk-ausente" : "marcador-ausente" });
    } else if (chunkMtime != null && chunkMtime > markerMtime) {
      pending.push({ path: p, reason: "reescrito-depois-do-marcador" });
    }
  }
  return pending;
}

/** Extrai os pares {url, score, score_base?, bonuses_applied?, negative_impact?} de um chunk (aceita `all_scored` ou `scored`). */
export function extractScores(chunk: ChunkScoreFile): ScorePair[] {
  const arr = chunk.all_scored ?? chunk.scored ?? [];
  return arr
    .filter((p) => p && typeof p.url === "string")
    .map((p) => ({
      url: p.url,
      score: typeof p.score === "number" ? p.score : 0,
      // #4842: propaga só quando o chunk de fato forneceu — merge-scored-chunks
      // (mergeChunks) normaliza score_base ausente com fallback pro próprio score.
      ...(typeof p.score_base === "number" ? { score_base: p.score_base } : {}),
      ...(Array.isArray(p.bonuses_applied) && p.bonuses_applied.length > 0
        ? { bonuses_applied: p.bonuses_applied }
        : {}),
      // #3916/#3918: só propaga quando explicitamente `true` — omitido/false
      // não deve virar `negative_impact: false` explícito no output (ruído).
      ...(p.negative_impact === true ? { negative_impact: true as const } : {}),
    }));
}

/**
 * Junta scores dos chunks ao pool. Cada artigo do pool recebe seu score (0 se
 * ausente). all_scored ordenado desc; finalists = top-N completos.
 *
 * Em caso de URL duplicada entre chunks (não deveria acontecer), o maior score
 * vence — defensivo.
 */
export function mergeChunks(
  categorized: Categorized,
  chunks: ChunkScoreFile[],
  topN: number,
  failedChunks = 0,
): MergeResult {
  const pool = flattenCategorized(categorized);

  const scoreByUrl = new Map<string, number>();
  // #4842: decomposição do score do chunk (LLM), atrelada ao MESMO pair que
  // venceu o score (maior score entre chunks) — mantém score_base/bonuses
  // consistentes com o score que de fato prevaleceu.
  const scoreBaseByUrl = new Map<string, number>();
  const bonusesByUrl = new Map<string, string[]>();
  // #3916/#3918: tag de impacto-negativo por URL, OR-ed entre chunks (URL
  // não deveria aparecer em >1 chunk, mas OR é o combinador seguro se acontecer).
  const negativeImpactByUrl = new Map<string, boolean>();
  for (const chunk of chunks) {
    for (const { url, score, score_base, bonuses_applied, negative_impact } of extractScores(chunk)) {
      const prev = scoreByUrl.get(url);
      if (prev == null || score > prev) {
        scoreByUrl.set(url, score);
        scoreBaseByUrl.set(url, typeof score_base === "number" ? score_base : score);
        bonusesByUrl.set(url, bonuses_applied ?? []);
      }
      if (negative_impact === true) negativeImpactByUrl.set(url, true);
    }
  }

  let scoredCount = 0;
  const enriched = pool.map((article) => {
    const has = scoreByUrl.has(article.url);
    if (has) scoredCount++;
    const baseScore = scoreByUrl.get(article.url) ?? 0;
    // #3920: bônus de cobertura determinístico — +5 por fonte extra do cluster
    // same-story (cluster_sources[] anexado pelo dedup ou pelo topic-cluster). Aplicado ANTES da
    // seleção (finalists → scorer-select) pra empurrar histórias muito cobertas
    // pra destaque. Registrado em score_base/score_bonus_coverage pra auditoria.
    const clusterSources = (article as { cluster_sources?: unknown[] }).cluster_sources;
    const extraSources = Array.isArray(clusterSources) ? clusterSources.length : 0;
    const bonus = coverageBonus(extraSources);
    if (bonus > 0) {
      (article as { score_bonus_coverage?: number }).score_bonus_coverage = bonus;
    }
    // #9365: bônus de menção em newsletter recebida — +5 por newsletter
    // DISTINTA que cita o item (próprio artigo + perdedores do cluster), teto
    // +15. Mesmo ponto do bônus de cobertura: antes do corte de finalistas.
    const newsletterBonus = newsletterMentionBonus(
      articleNewsletterMentions(article).length,
    );
    if (newsletterBonus > 0) {
      (article as { score_bonus_newsletter?: number }).score_bonus_newsletter = newsletterBonus;
    }
    // #12258: fonte não lida (403/vídeo/resumo de uma frase) leva desconto,
    // pra não competir com item verificado. Mesmo ponto dos bônus acima.
    const unreadPenalty = sourceUnreadablePenalty(article);
    const score = baseScore + bonus + newsletterBonus - unreadPenalty;
    // #4842: score_base generalizado — SEMPRE presente (não só quando há bônus
    // de cobertura), reconstituído a partir do que o scorer-chunk decompôs
    // (fallback pro score do chunk quando o chunk não decompôs). bonuses_applied
    // acumula os bônus itemizados do LLM (scorer-chunk) + o bônus determinístico
    // de cobertura calculado aqui, numa única lista auditável.
    const chunkScoreBase = scoreBaseByUrl.get(article.url) ?? baseScore;
    const chunkBonuses = bonusesByUrl.get(article.url) ?? [];
    const bonusesApplied = [
      ...chunkBonuses,
      ...(bonus > 0 ? [`coverage:+${bonus}`] : []),
      ...(newsletterBonus > 0 ? [`newsletter:+${newsletterBonus}`] : []),
      ...(unreadPenalty > 0 ? [SOURCE_UNREADABLE_BONUS_ENTRY] : []),
    ];
    (article as { score_base?: number }).score_base = chunkScoreBase;
    if (bonusesApplied.length > 0) {
      (article as { bonuses_applied?: string[] }).bonuses_applied = bonusesApplied;
    }
    // #3916/#3918: propaga a tag pro artigo — finalists[].article carrega pro
    // scorer-select; all_scored carrega pro join em finalize-stage1.ts (que
    // propaga pros artigos que NÃO viraram finalist).
    const negativeImpact = negativeImpactByUrl.get(article.url) === true;
    if (negativeImpact) {
      (article as { negative_impact?: boolean }).negative_impact = true;
    }
    // #9359: post oficial de lançamento de modelo-carro-chefe de laboratório
    // de fronteira — tag visível pro scorer-select (ver scorer-select.md).
    if (isGuaranteedFrontierLaunch(article)) {
      (article as { frontier_launch?: boolean }).frontier_launch = true;
    }
    return {
      article,
      url: article.url,
      score,
      bucket: bucketOf(article),
      negativeImpact,
      scoreBase: chunkScoreBase,
      bonusesApplied,
    };
  });

  enriched.sort((a, b) => b.score - a.score);

  // #4842: score_base/bonuses_applied também vão pro all_scored — é o join
  // que finalize-stage1.ts usa pra propagar auditoria até artigos que NÃO
  // viraram finalist (all_scored cobre o pool INTEIRO, finalists só o top-N).
  const all_scored: ScorePair[] = enriched.map((e) => ({
    url: e.url,
    score: e.score,
    score_base: e.scoreBase,
    ...(e.bonusesApplied.length > 0 ? { bonuses_applied: e.bonusesApplied } : {}),
    ...(e.negativeImpact ? { negative_impact: true as const } : {}),
  }));
  const toFinalist = ({ article, url, score, bucket }: (typeof enriched)[number]): Finalist => ({ article, url, score, bucket });
  const finalists: Finalist[] = enriched.slice(0, Math.max(0, topN)).map(toFinalist);
  // #9359: garantia de vaga nos FINALISTAS (não nos 6 — ver frontier-signals.ts
  // pra medição que decidiu o nível) pro post oficial de lançamento de modelo
  // de laboratório de fronteira que ficou abaixo do corte por score. Acrescenta,
  // nunca desloca um finalista por mérito.
  const frontierExtra = pickFrontierLaunchFinalists(enriched, topN);
  finalists.push(...frontierExtra.map(toFinalist));

  const missing = pool.length - scoredCount;

  return {
    all_scored,
    finalists,
    frontier_launch_added: frontierExtra.map((e) => e.url),
    pool_size: pool.length,
    scored_count: scoredCount,
    missing_count: missing,
    failed_chunks: failedChunks,
    incomplete: missing > 0,
    catastrophic: failedChunks > 0 || missing > MAX_BENIGN_MISSING,
  };
}

export function main(): void {
  const parsed = parseCliArgs(process.argv.slice(2));
  const args = parsed.values;
  const categorizedPath = args.categorized;
  const chunkScoresArg = args["chunk-scores"];
  const allscoredOut = args["allscored-out"];
  const finalistsOut = args["finalists-out"];
  const topN = parseInt(args.top ?? "15", 10);
  const requireDone = parsed.flags.has("require-done");

  if (!categorizedPath || !chunkScoresArg || !allscoredOut || !finalistsOut) {
    console.error(
      "Uso: merge-scored-chunks.ts --categorized <tmp-scoring-pool.json> --chunk-scores <f1,f2,...> --allscored-out <file> --finalists-out <file> [--top 15] [--require-done]",
    );
    process.exit(1);
  }

  const raw = JSON.parse(readFileSync(resolve(ROOT, categorizedPath), "utf8"));
  const categorized: Categorized = raw.categorized ?? raw;

  const chunkFiles = chunkScoresArg.split(",").map((s) => s.trim()).filter(Boolean);

  // #11749: com --require-done, nenhum output é gravado enquanto algum
  // scorer-chunk não tiver marcado a conclusão.
  if (requireDone) {
    const pending = findPendingChunks(chunkFiles, (f) => {
      try {
        return statSync(resolve(ROOT, f)).mtimeMs;
      } catch {
        return null;
      }
    });
    if (pending.length > 0) {
      process.stderr.write(
        `WARN [merge-scored-chunks]: ${pending.length} chunk(s) sem marcador de conclusão (#11749) — ` +
          `o scorer-chunk ainda não terminou. Espere os agentes e rode o merge de novo:\n` +
          pending.map((p) => `  ${p.path} (${p.reason})\n`).join(""),
      );
      process.stdout.write(JSON.stringify({ pending: true, pending_chunks: pending }) + "\n");
      process.exitCode = 3;
      return;
    }
  }
  const { chunks, failed } = loadChunks(chunkFiles, (f) =>
    readFileSync(resolve(ROOT, f), "utf8"),
  );

  const result = mergeChunks(categorized, chunks, topN, failed.length);

  writeFileSync(
    resolve(ROOT, allscoredOut),
    JSON.stringify({ all_scored: result.all_scored }, null, 2),
    "utf8",
  );
  writeFileSync(
    resolve(ROOT, finalistsOut),
    JSON.stringify({ finalists: result.finalists }, null, 2),
    "utf8",
  );

  // #16233: pool marcado + finalistas em arquivo que o GC preserva. Merge
  // catastrófico não alimenta o scorer-select, então vai sem finalistas.
  recordScorerFinalists(
    dirname(resolve(ROOT, finalistsOut)),
    flattenCategorized(categorized),
    result.catastrophic ? null : result.finalists,
  );

  if (result.catastrophic) {
    // Perda de chunk inteiro: NÃO é só warning — o orchestrator (1q.3) deve
    // retry o(s) chunk(s) e, se persistir, cair no single-call fallback (#1567 F).
    process.stderr.write(
      `ERROR [merge-scored-chunks]: perda CATASTRÓFICA — ${result.scored_count}/${result.pool_size} ` +
        `pontuados (${result.missing_count} sem score, ${result.failed_chunks} chunk(s) ilegível). ` +
        `Retry o(s) chunk(s) ou caia no single-call fallback antes de seguir.\n`,
    );
  } else if (result.incomplete) {
    process.stderr.write(
      `WARN [merge-scored-chunks]: ${result.scored_count}/${result.pool_size} artigos pontuados — ` +
        `${result.missing_count} sem score (gap pequeno, recuperável). Recebem score 0.\n`,
    );
  }

  process.stdout.write(
    JSON.stringify({
      pool_size: result.pool_size,
      scored_count: result.scored_count,
      finalists_count: result.finalists.length,
      ...(result.frontier_launch_added.length > 0 ? { frontier_launch_added: result.frontier_launch_added } : {}),
      missing_count: result.missing_count,
      failed_chunks: result.failed_chunks,
      incomplete: result.incomplete,
      catastrophic: result.catastrophic,
    }) + "\n",
  );

  // #1669: guard DETERMINÍSTICO. Perda catastrófica → exit 2 (arquivos +
  // manifest já foram escritos acima pra diagnóstico/retry). Sem isso o script
  // saía 0 e a decisão de retry/single-call-fallback dependia do orchestrator
  // (LLM) parsear `catastrophic:true` do stdout — não-determinístico e contra a
  // invariante CLAUDE.md ("validar via TS determinístico, não o gloss do LLM").
  // O passo 1q.3 do orchestrator ramifica no exit code (|| fallback).
  //
  // Usar `process.exitCode = 2` (NÃO `process.exit(2)`): o exit() força saída
  // imediata e pode TRUNCAR o write assíncrono do manifest pro stdout; setar o
  // código deixa main() retornar e o event loop drenar o stdout antes de sair.
  if (result.catastrophic) process.exitCode = 2;
}

if (isMainModule(import.meta.url)) {
  main();
}
