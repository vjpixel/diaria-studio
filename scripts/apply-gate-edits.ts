#!/usr/bin/env npx tsx
/**
 * apply-gate-edits.ts
 *
 * Roda após o gate humano do Stage 1. Parseia o `01-categorized.md` que
 * o editor pode ter editado (mover linhas, deletar itens, reordenar),
 * e aplica essas edições ao `_internal/01-categorized.json` para
 * produzir `_internal/01-approved.json`.
 *
 * Comportamento:
 *   - Parseia as 4 seções: `## Destaques`, `## Lançamentos`, `## Pesquisas`, `## Notícias`.
 *   - Para cada seção, extrai as URLs na ORDEM FÍSICA em que aparecem.
 *   - `Destaques`: 2–3 viram D1/D2/D3 (rank 1/2/3). 2 destaques é válido (editor
 *     demoveu D3 intencionalmente, #2316). Se < 2, completa com candidatos do scorer
 *     por rank. Se > 3, mantém as 3 primeiras. (#2333)
 *   - `Lançamentos` / `Pesquisas` / `Notícias`: honra exatamente as URLs que o editor
 *     deixou, na ordem que aparecem. Artigos removidos do MD são dropados.
 *   - Artigos podem ter sido movidos entre buckets — o categorizer original fica
 *     irrelevante; o bucket final é o que o editor escolheu.
 *
 *   - Destaque já publicado que o editor não escolheu é trocado (#16602); se
 *     sobrarem menos de 2, sai com exit 2 sem gravar nada, e o
 *     `01-approved.json`/`.step-1-gate.json` de antes viram `.stale`.
 *   - `--origem` diz QUEM DECIDIU, não quem digitou: `agente` só quando a
 *     escolha foi do agente, sem o editor. Se o editor a pediu (chat, MD,
 *     Studio), mesmo com o agente editando o arquivo, omitir (`editor`).
 *
 * Uso:
 *   npx tsx scripts/apply-gate-edits.ts \
 *     --md    data/editions/260423/01-categorized.md \
 *     --json  data/editions/260423/_internal/01-categorized.json \
 *     --out   data/editions/260423/_internal/01-approved.json
 */

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { canonicalize as canonicalize_, sanitizeUrlsDeep } from "./lib/url-utils.ts"; // #1863
import { computeTotalConsidered } from "./lib/categorized-stats.ts";
import {
  getTotalEditorSubmissions,
  formatCoverageLine,
  resolveEditorEmail,
  readInboxLinkCountFromMarker,
  readInjectPoolSizeFromMarker,
  computeDiariaDiscovered,
  readCaptureFailedFromMarker,
  renderCaptureFailedLine,
} from "./lib/inbox-stats.ts"; // #592, #609, #1864, #3696, #3709
import type { Article, Highlight, CategorizedJson, ApprovedJson } from "./lib/schemas/edition-state.ts";
import { parseArgsSimple as parseArgs, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { collectAlreadyPublished, dropDestaqueOnlyFromBuckets } from "./lib/destaque-upgrade.ts"; // #12193, #16602
import { dedupUrlKey } from "./lib/url-utils.ts";
import { isPlaceholderHighlightItem } from "./lib/placeholder-title-guard.ts";
import { DEFAULT_MAX_PER_DOMAIN, editorialDomain } from "./lib/domain-diversity.ts";
refuseDryRunEntrypoint(import.meta.url, "apply-gate-edits.ts"); // #17821

// #658 review: paths consistentes contra ROOT (não cwd) — segue padrão de
// inbox-drain.ts e drive-sync.ts.
const ROOT = resolve(import.meta.dirname, "..");

interface CoverageStats {
  /** Submissões do editor (forwards/links diretos) — count of inbox blocks. */
  editor_submitted: number;
  /** Artigos descobertos pela diar.ia.br (researchers + discovery). */
  diaria_discovered: number;
  /** Total selecionado para a edição (highlights + buckets aprovados). */
  selected: number;
  /** Linha de cobertura literal pronta pra colar em reviewed.md (writer.md Step 1b). */
  line: string;
}

type BucketName = "destaques" | "lancamento" | "radar" | "use_melhor" | "video";

/**
 * Extrai URLs na ordem física de cada seção do MD. Retorna um mapa
 * section-name → URLs[] preservando ordem.
 */
export function parseSections(md: string): Record<BucketName, string[]> {
  // Normalizar formato de link Markdown que o Google Drive adiciona:
  // [https://url](https://url) → https://url
  md = md.replace(/\[https?:\/\/[^\]]+\]\((https?:\/\/[^)]+)\)/g, '$1');
  // Colchetes escapados que o Drive adiciona: \[N\] → [N]
  md = md.replace(/\\\[(\d+)\\\]/g, '[$1]');

  const result: Record<BucketName, string[]> = {
    destaques: [],
    lancamento: [],
    radar: [],
    use_melhor: [],
    video: [],
  };

  // #1629: buckets internos alinhados com seções publicadas.
  // Aceita aliases legacy (Pesquisas/Notícias/Aprenda hoje) → radar/use_melhor
  // pra parsear MDs editados em Drive de edições históricas.
  const headingToBucket: Record<string, BucketName> = {
    "Destaques": "destaques",
    "Lançamentos": "lancamento",
    "Radar": "radar",
    // Aliases legacy
    "Pesquisas": "radar",
    "Notícias": "radar",
    "Outras Notícias": "radar",
    // #1568: renomeada de "Aprenda hoje" pra "Use melhor"
    "Use melhor": "use_melhor",
    "Aprenda hoje": "use_melhor",
    "Vídeos": "video",
  };

  // Split por ## headings
  const lines = md.split("\n");
  let currentBucket: BucketName | null = null;

  for (const line of lines) {
    const headingMatch = line.match(/^##\s+(.+?)\s*$/);
    if (headingMatch) {
      const name = headingMatch[1].trim();
      currentBucket = headingToBucket[name] ?? null;
      continue;
    }
    if (line.match(/^---\s*$/)) {
      // Separador — aborta bucket atual (pode vir antes de seção Saúde)
      currentBucket = null;
      continue;
    }
    if (!currentBucket) continue;

    // Extrai URL de linha-bullet OU numerada (#322).
    // Formatos aceitos:
    //   `- [score] Título ... — URL [— YYYY-MM-DD]`  (bullets legados)
    //   `1. [score] Título ... — URL [— YYYY-MM-DD]` (numerado, novo padrão)
    // #661: aceitar — (em-dash), -- (double-hyphen) e – (en-dash) —
    // Google Drive pode autocorrigir o em-dash para double-hyphen ou en-dash.
    const urlMatch = line.match(/^(?:-|\d+\.)\s.*?(?:—|--|–)\s+(https?:\/\/\S+?)(?:\s+(?:—|--|–)|\s*$)/);
    if (urlMatch) {
      // Strip pontuação trailing que editores mobile/autocomplete podem introduzir (#443)
      const rawUrl = urlMatch[1].replace(/[.,);:!?]+$/, "");
      result[currentBucket].push(rawUrl);
    }
  }

  // Dedup dentro de cada bucket preservando ordem (protege contra paste duplicado
  // acidental do editor).
  for (const key of Object.keys(result) as BucketName[]) {
    result[key] = [...new Set(result[key])];
  }

  return result;
}

/**
 * Canonicaliza URL para comparação: lowercase do scheme+host, remove tracking
 * params, hash e trailing slash. Permite que variações triviais introduzidas
 * por editores (mobile autocomplete, copy-paste com slash extra, etc.) ainda
 * encontrem o artigo no pool original (#439).
 */
export function canonicalizeUrl(url: string): string {
  return canonicalize_(url);
}

/**
 * Um candidato do scorer foi pulado no fill-loop de `resolveDestaques` porque
 * sua URL não está (mais) em nenhum bucket do MD — tipicamente porque
 * `dedup-intra-edition.ts` (Stage 1 §1u-bis, roda ANTES do gate) removeu a
 * cópia do destaque no bucket secundário. Ver #4943.
 */
export interface DestaqueSkip {
  rank: number;
  url: string;
}

/** #9750: flag do rebaixamento por MESMO FATO, no highlight ou no `article`. */
function isSameFactDemoted(h: { same_fact_demoted?: unknown; article?: { same_fact_demoted?: unknown } | null }): boolean {
  const flag = h.same_fact_demoted ?? h.article?.same_fact_demoted;
  return flag !== undefined && flag !== null && flag !== false;
}

/**
 * Resolve a lista final de URLs para a seção Destaques (#663, #2333).
 *
 * Se o editor deixou 0 ou 1 destaque, completa com candidatos do scorer
 * por rank — mas **apenas** URLs que ainda existem em algum bucket do MD.
 * Artigos que o editor removeu dos buckets não podem voltar como destaques.
 *
 * Se o editor deixou 2 destaques (demoção intencional de D3, #2316), essa
 * decisão é preservada: não se completa até 3. O piso editorial válido é 2.
 *
 * `onSkip` (#4943), quando fornecido, é chamado para cada candidato do
 * scorer que foi pulado no fill-loop por sua URL não estar em nenhum bucket
 * do MD. Em modo `--auto` (sem edição humana, `sections.destaques` sempre
 * vazio), isso NÃO significa "editor removeu de propósito" — pode ser um
 * artigo que `dedup-intra-edition.ts` removeu do bucket por engano (falso
 * positivo de entidade). O chamador decide se/como logar; esta função só
 * reporta o fato.
 *
 * Retorna array de 0–3 URLs na ordem editorial.
 */
export function resolveDestaques(
  sections: Record<BucketName, string[]>,
  originalHighlights: Array<{
    rank?: number;
    url?: string;
    same_fact_demoted?: unknown;
    negative_promotion_excluded?: unknown;
    article?: { url?: string; same_fact_demoted?: unknown } | null;
  }>,
  onSkip?: (skip: DestaqueSkip) => void,
): string[] {
  let destaquesUrls = [...sections.destaques];

  // #2333: limiar 2 pra ativar fill; alvo do fill continua 3.
  // Se o editor deixou ≥2 destaques, respeitar (demoção intencional de D3 → não preencher).
  // Só entrar no fill-loop quando 0 ou 1 destaque (lacuna provavelmente acidental).
  if (destaquesUrls.length < 2) {
    // #663: só aceitar URLs que ainda estão em algum bucket do MD
    const mdBucketUrls = new Set([
      ...sections.lancamento,
      ...sections.radar,
      ...sections.use_melhor,
      ...sections.video,
    ]);
    const scorerRanked = [...originalHighlights].sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0));
    for (const h of scorerRanked) {
      if (destaquesUrls.length >= 3) break;
      const url = h.url ?? (h.article as { url?: string } | null)?.url;
      if (!url || destaquesUrls.includes(url)) continue;
      // #9750: item rebaixado por MESMO FATO (§1u-quater, #9100) nunca volta a
      // destaque pelo preenchimento automático — só o editor o promove, pondo-o
      // na seção Destaques do MD.
      if (isSameFactDemoted(h)) continue;
      // #10795: negativo tirado do top-3 por processo/acusação ou tema recente idem.
      if (h.negative_promotion_excluded != null) continue;
      if (mdBucketUrls.has(url)) {
        destaquesUrls.push(url);
      } else {
        onSkip?.({ rank: h.rank ?? 0, url });
      }
    }
  } else if (destaquesUrls.length > 3) {
    destaquesUrls = destaquesUrls.slice(0, 3);
  }

  return destaquesUrls;
}

/** #16602: destaque já publicado que o preenchimento automático tirou. */
export interface RepeatedSwap {
  removido: string;
  /** `null`: sem substituto válido, o item só saiu. */
  substituto: string | null;
  motivo: string;
}

type ScorerItem = {
  rank?: number;
  url?: string;
  title?: unknown;
  bucket?: unknown;
  negative_impact?: unknown;
  same_fact_demoted?: unknown;
  negative_promotion_excluded?: unknown;
  article?: Record<string, unknown> | null;
};

/**
 * Pure (#16602): tira do trio o destaque já publicado que ninguém escolheu à
 * mão e põe no fim o próximo candidato válido (`highlights` por rank, depois
 * `runners_up` na ordem). `keep` = URLs de decisão explícita do editor
 * (#7401), nunca tocadas. `allowed` (caminho `--md`) = URLs que continuam
 * nas seções do MD: item que o editor cortou não volta. Quando o trio perde o único item de impacto
 * negativo, um substituto negativo tem preferência.
 */
export function swapRepeatedDestaques(input: {
  urls: string[];
  keep: string[];
  highlights: ScorerItem[];
  runnersUp: ScorerItem[];
  allowed?: string[];
  buckets: Record<"lancamento" | "radar" | "use_melhor" | "video", Article[]>;
}): { urls: string[]; swaps: RepeatedSwap[]; warnings: string[] } {
  const { urls, highlights, runnersUp, buckets } = input;
  const poolItems = [...buckets.lancamento, ...buckets.radar, ...buckets.video];
  const published = collectAlreadyPublished(
    [...highlights, ...runnersUp, ...poolItems, ...buckets.use_melhor],
    dedupUrlKey,
  );
  // Pedido de destaque do editor no inbox (#12193) também é decisão dele.
  const requested = [...highlights, ...runnersUp, ...poolItems].flatMap((i: ScorerItem | Article) => {
    const item = i as { url?: string; editor_destaque_request?: unknown; article?: Record<string, unknown> | null };
    return (item.editor_destaque_request ?? item.article?.editor_destaque_request) && item.url ? [item.url] : [];
  });
  const keep = new Set([...input.keep, ...requested].map(dedupUrlKey));

  const repeated = urls.filter((u) => published.has(dedupUrlKey(u)) && !keep.has(dedupUrlKey(u)));
  if (repeated.length === 0) return { urls, swaps: [], warnings: [] };

  // Artigo do pool por chave; `use_melhor` fica de fora (#3436).
  const poolByKey = new Map(poolItems.map((a) => [dedupUrlKey(a.url), a]));
  const allowed = input.allowed ? new Set(input.allowed.map(dedupUrlKey)) : null;
  const isNegative = (item: ScorerItem | undefined, url: string): boolean =>
    item?.negative_impact === true ||
    item?.article?.negative_impact === true ||
    poolByKey.get(dedupUrlKey(url))?.negative_impact === true;
  const scorerByKey = new Map<string, ScorerItem>();
  const ordered = [...[...highlights].sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0)), ...runnersUp];
  const candidates: Array<{ url: string; key: string; negative: boolean }> = [];
  for (const item of ordered) {
    const raw = item.url ?? (item.article?.url as string | undefined);
    if (!raw) continue;
    const key = dedupUrlKey(raw);
    if (scorerByKey.has(key)) continue;
    scorerByKey.set(key, item);
    const inPool = poolByKey.get(key);
    if (!inPool || published.has(key) || (allowed && !allowed.has(key))) continue;
    if (isSameFactDemoted(item) || item.negative_promotion_excluded != null) continue;
    // #13341/#13662: data velha ou notícia de 31-84 dias rebaixada no Stage 1.
    if (["stale_date_demoted", "stale_repeat_demoted"].some((f) => (item as Record<string, unknown>)[f] ?? item.article?.[f])) continue;
    const title = inPool.title ?? item.article?.title;
    if (typeof title === "string" && title.trim() && isPlaceholderHighlightItem({ article: inPool })) continue;
    candidates.push({ url: inPool.url, key, negative: isNegative(item, raw) });
  }
  const negativeUrl = (u: string): boolean => isNegative(scorerByKey.get(dedupUrlKey(u)), u);
  const hadNegative = urls.some(negativeUrl);

  const result = urls.filter((u) => !repeated.includes(u));
  const used = new Set(urls.map(dedupUrlKey));
  const swaps: RepeatedSwap[] = [];
  const warnings: string[] = [];
  for (const removed of repeated) {
    const fits = candidates.filter((c) => {
      if (used.has(c.key)) return false;
      const domain = editorialDomain(c.url);
      return !domain || result.filter((u) => editorialDomain(u) === domain).length < DEFAULT_MAX_PER_DOMAIN;
    });
    const needsNegative = hadNegative && !result.some(negativeUrl);
    const pick = (needsNegative ? fits.find((c) => c.negative) : undefined) ?? fits[0];
    if (pick) {
      result.push(pick.url);
      used.add(pick.key);
    }
    swaps.push({
      removido: removed,
      substituto: pick?.url ?? null,
      motivo: `link já publicado: ${published.get(dedupUrlKey(removed))}`,
    });
  }
  if (hadNegative && !result.some(negativeUrl)) {
    warnings.push("a troca deixou a edição sem destaque de impacto negativo: não há substituto negativo válido (#3916)");
  }
  return { urls: result, swaps, warnings };
}

/**
 * #4842: proveniência determinística do gate humano do Stage 1.
 *
 * Antes disso, o único sinal de "auto vs editor" era grep em mensagens do
 * run-log — que também captura mensagens de OUTROS gates (Stage 4/6),
 * produzindo falsos positivos: 10 de 32 edições marcadas "auto" tinham
 * substituição de destaque registrada, o que é mecanicamente IMPOSSÍVEL sob
 * `--auto` (a seção Destaques do MD simulado é sempre vazia; `resolveDestaques`
 * só PREENCHE por rank do scorer nesse modo, nunca substitui). Calculado aqui,
 * na fonte determinística (este script), em vez de inferido depois por grep.
 *
 * `itens_movidos` conta quantos destaques finais NÃO estão entre os top-3
 * originais do scorer (por rank) — i.e., substituições reais feitas pelo
 * editor no gate. Sob `--auto` costumava ser sempre 0 por construção
 * (destaquesUrls seria exatamente o fill dos top-3 originais) — **isso não é
 * mais verdade (#4943)**: se `dedup-intra-edition.ts` removeu a cópia de um
 * top-3 do bucket antes do gate (falso positivo de entidade), o fill-loop de
 * `resolveDestaques` pula esse rank e promove o próximo — produzindo
 * `itens_movidos > 0` mesmo em `--auto`, sem nenhuma edição humana. Ver o
 * warn emitido em `main()` via `resolveDestaques(..., onSkip)` para o sinal
 * explícito desse cenário.
 */
export interface GateProvenance {
  auto_approved: boolean;
  origem: GateOrigin | "--no-gates";
  itens_movidos: number;
  generated_at: string;
  /** #16602: destaques já publicados trocados pelo preenchimento automático. */
  trocas_repetidas?: RepeatedSwap[];
  /** #16602: avisos da troca (ex.: ficou sem destaque negativo). */
  avisos_troca?: string[];
}

/** #16602: quem DECIDIU o MD passado em `--md` (`--origem`, default `editor`). */
export type GateOrigin = "editor" | "agente";

export function computeGateProvenance(
  autoMode: boolean,
  destaquesUrls: string[],
  originalHighlights: Array<{ rank?: number; url?: string; article?: { url?: string } | null }>,
  mdOrigin: GateOrigin = "editor",
): GateProvenance {
  const canonOriginalTop3 = new Set(
    [...originalHighlights]
      .sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0))
      .slice(0, 3)
      .map((h) => h.url ?? h.article?.url)
      .filter((u): u is string => Boolean(u))
      .map(canonicalizeUrl),
  );
  const itensMovidos = destaquesUrls.filter((u) => !canonOriginalTop3.has(canonicalizeUrl(u))).length;
  return {
    // #16602: MD editado pelo agente não é gate humano.
    auto_approved: autoMode || mdOrigin === "agente",
    origem: autoMode ? "--no-gates" : mdOrigin,
    itens_movidos: itensMovidos,
    generated_at: new Date().toISOString(),
  };
}

/**
 * #4865: normaliza `url` === `article.url` em itens de `runners_up[]`,
 * espelhando a normalização que `buildHighlight()` já aplica a `highlights[]`
 * desde #4837. Diferente de `highlights` (reconstruído aqui via `findArticle()`
 * a partir do MD), `runners_up[]` é copiado VERBATIM de `data.runners_up` — a
 * saída do `scorer-select` (um LLM escrevendo `tmp-selection.json`). A mesma
 * classe de divergência pode aparecer ali por um caminho diferente (o agent
 * gravando `url` e `article.url` textualmente distintos), sem passar por
 * `findArticle()`/canonicalização nenhuma — mas a correção é a mesma:
 * `article.url` é o valor autoritativo (downstream sempre lê `article`, nunca
 * o `url` top-level). No-op quando o item não tem `article.url` (shape flat,
 * ou runner-up degenerado sem article nested).
 */
export function normalizeRunnerUp(item: Highlight): Highlight {
  const article = item.article as Article | undefined;
  if (article && typeof article.url === "string" && article.url.length > 0 && item.url !== article.url) {
    return { ...item, url: article.url };
  }
  return item;
}

function findArticle(
  url: string,
  pools: Article[][],
): { article: Article; origBucket: string | null } | null {
  const canonUrl = canonicalizeUrl(url);
  for (const pool of pools) {
    const found = pool.find((a) => canonicalizeUrl(a.url) === canonUrl);
    if (found) return { article: found, origBucket: (found.category as string) ?? null };
  }
  return null;
}

function buildHighlight(
  url: string,
  rank: number,
  bucket: string,
  article: Article,
  originalHighlights: Highlight[],
): Highlight {
  const orig = originalHighlights.find((h) => h.url === url);
  // #4837: `url` (parâmetro) é a string de BUSCA usada por findArticle() pra
  // localizar `article` — texto literal parseado do MD, ou `h.url` do scorer
  // no fill-loop de resolveDestaques — e o match contra o pool é feito via
  // canonicalizeUrl (tolerante a tracking params, trailing slash etc., #439).
  // Preservar a string de busca original em `url` produzia um highlight com
  // `url !== article.url` sempre que as duas divergiam textualmente (mesmo
  // sendo a MESMA URL canonicamente) — 8 highlights em 5 edições jul/ago
  // (#4837). `article.url` é o valor AUTORITATIVO (writer-destaque/publish
  // downstream sempre leem `article`, nunca o `url` top-level) — derivar
  // `url` dele garante os dois campos sempre idênticos no highlight final.
  return {
    rank,
    score: article.score ?? orig?.score ?? 0,
    bucket,
    reason: orig?.reason ?? "selecionado pelo editor no gate",
    url: article.url || url,
    article,
  };
}

export function main(rawArgv: string[] = process.argv.slice(2)) {
  // #3459: `--auto` é uma flag booleana (sem valor). `parseArgsSimple` (aliased
  // `parseArgs` neste arquivo) só entende pares `--key value` — um `--auto`
  // solto seria mis-interpretado como consumindo o PRÓXIMO argumento como seu
  // valor (ex: `--auto --json foo.json` faria `auto="--json"` e dropraria
  // `--json`/`foo.json` do parse). Filtra `--auto` do argv antes de parsear.
  const autoMode = rawArgv.includes("--auto");
  const args = parseArgs(rawArgv.filter((a) => a !== "--auto"));
  const mdPath = args["md"];
  const jsonPath = args["json"];
  const outPath = args["out"];
  const inboxMdPath = args["inbox-md"] ?? resolve(ROOT, "data/inbox.md");
  // Modo auto-approve (`--no-gates`) do gate do Stage 1. Sem MD editado por
  // humano — o orchestrator antes copiava _internal/01-categorized.json
  // literal para 01-approved.json, preservando os 6 highlights do scorer em
  // vez de aplicar o slice de first-3 que o fluxo humano aplica via
  // resolveDestaques (quando a seção Destaques do MD está vazia). Com
  // --auto, simulamos exatamente esse "MD sem edição" — Destaques vazio,
  // buckets intactos na ordem original — reusando o MESMO resolveDestaques
  // e todo o pipeline de coverage/sanitize abaixo, sem precisar do arquivo MD.

  const mdOrigin = (args["origem"] ?? "editor") as GateOrigin;

  if (!jsonPath || !outPath || (!autoMode && !mdPath) || (mdOrigin !== "editor" && mdOrigin !== "agente")) {
    console.error(
      "Uso: apply-gate-edits.ts --json <categorized.json> --out <approved.json> (--md <categorized.md> [--origem editor|agente] | --auto) [--inbox-md <path>] [--gate-out <path>]",
    );
    process.exit(1);
  }

  const data: CategorizedJson = JSON.parse(readFileSync(jsonPath, "utf8"));

  const originalHighlights = data.highlights ?? [];
  const originalBuckets = {
    lancamento: data.lancamento ?? [],
    radar: data.radar ?? [],
    use_melhor: data.use_melhor ?? [],
    video: data.video ?? [],
  };
  const allPools = [originalBuckets.lancamento, originalBuckets.radar, originalBuckets.use_melhor, originalBuckets.video];

  const sections: Record<BucketName, string[]> = autoMode
    ? {
        destaques: [],
        lancamento: originalBuckets.lancamento.map((a) => a.url),
        radar: originalBuckets.radar.map((a) => a.url),
        use_melhor: originalBuckets.use_melhor.map((a) => a.url),
        video: originalBuckets.video.map((a) => a.url),
      }
    : parseSections(readFileSync(mdPath!, "utf8"));

  // ---- Destaques ---------------------------------------------------------
  // #4943: coleta candidatos do scorer pulados no fill-loop por sua URL não
  // estar (mais) em nenhum bucket do MD — sinal explícito quando isso
  // acontece sob `--auto` (sem editor: só pode ser dedup upstream removendo
  // a cópia do destaque, nunca uma decisão editorial de descarte).
  const skippedDestaques: DestaqueSkip[] = [];
  const resolvedUrls = resolveDestaques(sections, originalHighlights, (skip) => {
    skippedDestaques.push(skip);
  });
  // #16602: destaque já publicado só passa se o editor o escolheu.
  const {
    urls: destaquesUrls,
    swaps,
    warnings: swapWarnings,
  } = swapRepeatedDestaques({
    urls: resolvedUrls,
    keep: mdOrigin === "editor" ? sections.destaques : [],
    highlights: originalHighlights,
    runnersUp: data.runners_up ?? [],
    // #7401: com MD, só o que continua nas seções dele pode entrar.
    allowed: autoMode ? undefined : [...sections.lancamento, ...sections.radar, ...sections.video],
    buckets: originalBuckets,
  });
  for (const s of swaps) {
    console.error(
      `[apply-gate-edits] WARN #16602: destaque ${s.removido} retirado (${s.motivo}) — ` +
        (s.substituto ? `entrou ${s.substituto}` : "sem substituto válido"),
    );
  }
  for (const w of swapWarnings) console.error(`[apply-gate-edits] WARN #16602: ${w}`);

  if (autoMode) {
    for (const skip of skippedDestaques) {
      console.error(
        `[apply-gate-edits] WARN --auto: destaque rank ${skip.rank} pulado — URL não encontrada nos buckets (provável remoção por dedup-intra-edition, falso positivo de entidade — #4943): ${skip.url}`,
      );
    }
  }

  if (sections.destaques.length > 3) {
    console.error(
      `[apply-gate-edits] ${sections.destaques.length} destaques no MD — mantendo só os 3 primeiros por posição.`,
    );
  } else if (sections.destaques.length === 2) {
    // #2333: 2 destaques é decisão editorial válida (demoção de D3, #2316) — não preencher.
    console.error(
      `[apply-gate-edits] INFO: Editor deixou 2 destaques (demoção de D3 preservada — #2316/#2333).`,
    );
  } else if (sections.destaques.length < 2) {
    // #2333: só completar quando o editor deixou 0 ou 1 (lacuna provavelmente acidental).
    const filled = destaquesUrls.length - sections.destaques.length;
    if (destaquesUrls.length === 0) {
      console.error(
        `[apply-gate-edits] WARN: Destaques vazio e todos os candidatos do scorer foram removidos dos buckets — aprovado com 0 destaques.`,
      );
    } else if (filled > 0) {
      console.error(
        `[apply-gate-edits] Destaques incompletos (${sections.destaques.length}) — completando com ${filled} candidato(s) do scorer presentes nos buckets.`,
      );
    }
  }

  const highlights: Highlight[] = [];
  for (let i = 0; i < destaquesUrls.length; i++) {
    const url = destaquesUrls[i];
    const found = findArticle(url, allPools);
    if (!found) {
      console.error(`[apply-gate-edits] WARN: URL do Destaques não encontrada no JSON: ${url}`);
      continue;
    }
    // O bucket do destaque é o bucket ORIGINAL do artigo (onde ele estava antes
    // de ser movido para Destaques). O editor move linhas do bucket para o topo
    // sem sair da seção editorial original.
    // #1629: bucket here uses Category labels (per-article); fallback radar.
    const bucket = found.origBucket ?? "radar";
    const built = buildHighlight(url, i + 1, bucket, found.article, originalHighlights);
    // #16602: substituto automático não é "selecionado pelo editor".
    if (swaps.some((s) => s.substituto === url) && !originalHighlights.some((h) => h.url === url)) {
      built.reason = "substituiu destaque já publicado (#16602)";
    }
    highlights.push(built);
  }

  // ---- Buckets: honra a curadoria do editor -----------------------------
  // Para cada bucket no MD, extrai URLs (na ordem editorial) e resolve artigos.
  // Artigos não listados no MD são dropados (editor os removeu).
  function resolveBucket(urls: string[]): Article[] {
    const out: Article[] = [];
    for (const url of urls) {
      const found = findArticle(url, allPools);
      if (!found) {
        console.error(`[apply-gate-edits] WARN: URL do MD não encontrada no JSON: ${url}`);
        continue;
      }
      out.push(found.article);
    }
    return out;
  }

  const useMelhorResolved = resolveBucket(sections.use_melhor);
  const videoResolved = resolveBucket(sections.video);
  const approved: ApprovedJson = {
    highlights,
    // #4865: normaliza url === article.url também aqui — antes era copiado
    // verbatim (ver normalizeRunnerUp() acima).
    runners_up: (data.runners_up ?? []).map(normalizeRunnerUp),
    lancamento: resolveBucket(sections.lancamento),
    radar: resolveBucket(sections.radar),
    use_melhor: useMelhorResolved, // sempre array — consumers não precisam de ?? [] (#328)
    video: videoResolved, // sempre array
  };

  // #12193: URL já publicada (seção não-destaque) entrou só como candidata a
  // destaque. Se não ficou entre os destaques aprovados, sai de qualquer seção
  // normal — repetir o link no RADAR/USE MELHOR continua proibido.
  const poolBuckets: Record<string, Article[] | undefined> = {
    lancamento: approved.lancamento,
    radar: approved.radar,
    use_melhor: approved.use_melhor,
    video: approved.video,
  };
  const destaqueOnlyDropped = dropDestaqueOnlyFromBuckets(
    poolBuckets,
    highlights.map((h) => h.url).filter((u): u is string => typeof u === "string" && u.length > 0),
  );
  approved.lancamento = poolBuckets.lancamento ?? [];
  approved.radar = poolBuckets.radar ?? [];
  approved.use_melhor = poolBuckets.use_melhor ?? [];
  approved.video = poolBuckets.video ?? [];
  for (const d of destaqueOnlyDropped) {
    console.error(
      `[apply-gate-edits] #12193: ${d.url} saiu de ${d.bucket} — URL repetida só pode voltar como destaque (${d.note})`,
    );
  }

  // #592 + #609: linha de cobertura — submissões / descobertos / selecionados
  const platformConfigPath = resolve(ROOT, "platform.config.json");
  const editorEmail = resolveEditorEmail(platformConfigPath);
  const inboxMarkerDir = dirname(jsonPath);
  // #3696: X = blocos do inbox archive + newsletters capturadas fora do
  // inbox.md (caminho "captured-articles", #1520) — antes, só
  // `countEditorSubmissions` sozinha, que não enxerga `captured-newsletters.json`
  // e subcontava X sempre que 0b-bis alimentava newsletters pelo caminho de
  // captura direta (caso real 260720: 3 em vez de 12).
  const editorSubmissions = getTotalEditorSubmissions(inboxMdPath, inboxMarkerDir, editorEmail); // X = nº de e-mails
  const totalSelected =
    approved.highlights.length +
    approved.lancamento.length +
    approved.radar.length +
    (approved.use_melhor?.length ?? 0) +
    (approved.video?.length ?? 0);
  // #1864: Y = "a diar.ia.br encontrou outros Y artigos" = LINKS do pool MENOS os
  // LINKS que vieram pelo canal do editor (forwards + newsletters). X conta
  // e-mails (submissões), Y conta links — métricas em unidades diferentes.
  //
  // Os DOIS operandos têm que ser do MESMO estágio: o `total_pool_size` e o
  // `total_editor_urls + total_newsletter_urls` do marker são ambos PRÉ-filtro
  // (escritos no inject). Antes, subtrair os links pré-filtro de `totalConsidered`
  // (pós-categorize) zerava o Y (138 − 157 < 0 → 0) (#1864 review). Fallback
  // (marker ausente): totalConsidered − editorSubmissions (comportamento antigo).
  const diariaDiscovered = computeDiariaDiscovered({
    rawPoolSize: readInjectPoolSizeFromMarker(inboxMarkerDir),
    inboxLinks: readInboxLinkCountFromMarker(inboxMarkerDir),
    totalConsidered: computeTotalConsidered(jsonPath, data),
    editorSubmissions,
  });
  // #3709: mesmo guard que #2878 já aplica em `sync-coverage-line.ts` (Stage
  // 2), agora também aqui (Stage 1) — se `fetch-newsletter-threads.ts` (0b-bis)
  // falhou por auth/rede, `editorSubmissions` acima pode estar subcontado
  // (captured_newsletter_count: 0 indistinguível de "editor não enviou nada").
  // Não afirmar um X que não pode confiar já no 01-approved.json — trocar a
  // linha por um aviso gate-blocking em vez de publicar um número plausível
  // mas errado.
  const captureFailure = readCaptureFailedFromMarker(inboxMarkerDir);
  if (diariaDiscovered !== null) {
    approved.coverage = {
      editor_submitted: editorSubmissions,
      diaria_discovered: diariaDiscovered,
      selected: totalSelected,
      line: captureFailure.failed
        ? renderCaptureFailedLine(captureFailure.error ?? "motivo desconhecido")
        : formatCoverageLine({
            editorSubmissions,
            diariaDiscovered,
            selected: totalSelected,
          }),
    };
  }

  // #1863: limpa sufixo de markdown (`)=`, `]=`, `)` solto) de TODO campo `url`
  // do 01-approved.json — highlights + runners_up (#4865: normalizados via
  // normalizeRunnerUp() acima, não mais verbatim) + buckets — DEPOIS de toda a
  // resolução por URL (canonicalize match acima). Garante que o link público
  // no gate/publicação é válido. Caso 260605: URL Meta
  // `…/meta-business-agent/)=` (artefato de parse do agent).
  sanitizeUrlsDeep(approved);

  // #4842: o registro do gate mora ao lado de outPath, salvo --gate-out.
  const gateOutPath = args["gate-out"] ?? resolve(dirname(outPath), ".step-1-gate.json");

  // #16602: retirar repetido nunca deixa a edição abaixo de 2. Nada é gravado,
  // e o que sobrou de uma rodada anterior vira `.stale`: um `01-approved.json`
  // no lugar faria a retomada pular para a Etapa 2.
  if (swaps.length > 0 && highlights.length < 2) {
    const staled = [outPath, gateOutPath].filter((p) => existsSync(p));
    for (const p of staled) renameSync(p, `${p}.stale`);
    console.error(
      `[apply-gate-edits] ERRO #16602: só ${highlights.length} destaque(s) depois de retirar link já publicado, ` +
        "sem substituto válido. A edição precisa de 2 ou 3: escolha outro na seção Destaques do MD e rode com --md " +
        "(--origem agente só se a escolha for do agente, sem o editor). " +
        `Nada foi gravado em ${outPath}.` +
        (staled.length ? ` De uma rodada anterior, renomeado (não apagado): ${staled.map((p) => `${p}.stale`).join(", ")}.` : ""),
    );
    process.exitCode = 2;
    return;
  }

  writeFileSync(outPath, JSON.stringify(approved, null, 2), "utf8");

  // #4842: proveniência determinística do gate.
  const gateProvenance = computeGateProvenance(autoMode, destaquesUrls, originalHighlights, mdOrigin);
  if (swaps.length > 0) gateProvenance.trocas_repetidas = swaps;
  if (swapWarnings.length > 0) gateProvenance.avisos_troca = swapWarnings;
  writeFileSync(gateOutPath, JSON.stringify(gateProvenance, null, 2) + "\n", "utf8");

  const origTotals = `L=${originalBuckets.lancamento.length} R=${originalBuckets.radar.length} U=${originalBuckets.use_melhor.length} V=${originalBuckets.video.length}`;
  const approvedTotals = `L=${approved.lancamento.length} R=${approved.radar.length} U=${approved.use_melhor?.length ?? 0} V=${approved.video?.length ?? 0}`;
  console.error(
    `[apply-gate-edits] original ${origTotals} → approved ${approvedTotals} — destaques: ${approved.highlights.length}`,
  );
  process.stdout.write(
    JSON.stringify({
      out: outPath,
      destaques: approved.highlights.length,
      lancamento: approved.lancamento.length,
      radar: approved.radar.length,
      use_melhor: approved.use_melhor?.length ?? 0,
      video: approved.video?.length ?? 0,
      gate_out: gateOutPath,
      gate_provenance: gateProvenance,
    }) + "\n",
  );

}

/**
 * Merge da curadoria do editor (MD existente) com um novo CategorizedJson (#293).
 *
 * Chamada pelo render-categorized-md quando detecta que o editor modificou o MD
 * (via hash fingerprint) e um re-render seria solicitado — evitando perder edições.
 *
 * Regras:
 * - URL em ambos: artigo do novo JSON (dados frescos) no bucket/ordem do editor.
 * - URL só no novo JSON (novo artigo): bucket original, marcado `new_in_pool: true`.
 * - URL só no MD do editor (removida do pool): warning, excluída do resultado.
 * - URLs no Destaques do MD: flutuam ao topo do bucket original no novo JSON.
 */
export function mergeWithNewJson(
  existingMd: string,
  newJson: CategorizedJson,
): { merged: CategorizedJson; warnings: string[] } {
  const warnings: string[] = [];
  const editorSections = parseSections(existingMd);

  // Índice url → { article, origBucket } do novo JSON
  const urlToNew = new Map<string, { article: Article; origBucket: string }>();
  const bucketEntries: [string, Article[]][] = [
    ["lancamento", newJson.lancamento ?? []],
    ["radar", newJson.radar ?? []],
    ["use_melhor", newJson.use_melhor ?? []],
    ["video", newJson.video ?? []],
  ];
  for (const [bucketName, pool] of bucketEntries) {
    for (const a of pool) {
      urlToNew.set(a.url, { article: a, origBucket: bucketName });
    }
  }

  // Todas as URLs que o editor tinha no MD (destaques incluídos)
  const editorAllUrls = new Set<string>([
    ...editorSections.destaques,
    ...editorSections.lancamento,
    ...editorSections.radar,
    ...editorSections.use_melhor,
    ...editorSections.video,
  ]);

  // URLs no MD do editor que sumiram do novo JSON → avisar
  for (const url of editorAllUrls) {
    if (!urlToNew.has(url)) {
      warnings.push(`dropped from new pool: ${url}`);
    }
  }

  // Construir buckets do resultado mesclado
  const out: Record<string, Article[]> = {
    lancamento: [], radar: [], use_melhor: [], video: [],
  };
  const placed = new Set<string>();

  // 1. URLs nos Destaques do editor → topo do bucket original
  for (const url of editorSections.destaques) {
    const entry = urlToNew.get(url);
    if (!entry || placed.has(url)) continue;
    out[entry.origBucket].push(entry.article);
    placed.add(url);
  }

  // 2. URLs nas seções regulares do editor → bucket do editor, na ordem do editor
  for (const [editorBucket, urls] of [
    ["lancamento", editorSections.lancamento],
    ["radar", editorSections.radar],
    ["use_melhor", editorSections.use_melhor],
    ["video", editorSections.video],
  ] as [string, string[]][]) {
    for (const url of urls) {
      const entry = urlToNew.get(url);
      if (!entry || placed.has(url)) continue;
      out[editorBucket].push(entry.article);
      placed.add(url);
    }
  }

  // 3. Artigos novos (não estavam no MD do editor) → bucket original, marcados
  for (const [url, { article, origBucket }] of urlToNew) {
    if (!placed.has(url)) {
      out[origBucket].push({ ...article, new_in_pool: true });
      placed.add(url);
    }
  }

  return {
    merged: {
      ...newJson,
      lancamento: out.lancamento,
      radar: out.radar,
      use_melhor: out.use_melhor,
      video: out.video,
    },
    warnings,
  };
}

if (isMainModule(import.meta.url)) {
  main();
}
