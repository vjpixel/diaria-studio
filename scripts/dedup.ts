import { copyComparisonTitle, sameContentCopy } from "./lib/content-copy.ts";
/**
 * dedup.ts
 *
 * Remove artigos duplicados da lista de candidatos.
 * Dois passes:
 *   1. Contra `past-editions.md` — URL canônica (últimos ~30 dias, #9955);
 *      antes da janela, URL exata contra todo o histórico (past-editions.md
 *      antigo + `02-reviewed.md` das pastas locais + arquivo Beehiiv
 *      `data/beehiiv-cache/posts`, #15183)
 *      1r. Contra itens CORTADOS pelo editor no Stage 4 das mesmas N edições (#9360)
 *      1g. Cobertura de imprensa de lançamento já publicado pelo link oficial,
 *          pelo nome do produto, em todo o past-editions.md (#15260)
 *   2. Dentro da própria lista — URL canônica + similaridade de título
 *
 * Uso:
 *   npx tsx scripts/dedup.ts --articles <articles.json> --past-editions data/past-editions.md [--window 3] [--url-window-days 30] [--title-threshold 0.85] [--beehiiv-posts-dir data/beehiiv-cache/posts] [--out <out.json>]
 *
 * Input:  array JSON de artigos (cada um com ao menos { url, title? })
 * Output: { kept: Article[], removed: RemovedEntry[] }
 */

import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path"; // #15183
import { isAggregator } from "./lib/aggregators";
import { isEditoriallyBlocked } from "./lib/editorial-blocklist.ts";
import { isUrlBlocked } from "./lib/url-blocklist.ts";
import { isMinorRelease } from "./lib/minor-release-blocklist.ts";
import { extractVersionedProducts } from "./lib/same-fact-check.ts";
import { matchProductVersionStory, hasStorySecondSignal } from "./lib/product-version-story.ts"; // #11576
import { CONFIG } from "./lib/config.ts";
import { canonicalize, dedupUrlKey } from "./lib/url-utils.ts";
import { runMain } from "./lib/exit-handler.ts";
import { logEvent } from "./lib/run-log.ts";
import { parseArgs as parseCliArgs, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import {
  detectEntityDuplicates,
  extractPastHighlights,
} from "./lib/entity-dedup.ts";
// #2833: extraido pra scripts/lib/title-similarity.ts (movimentacao pura) --
// re-exportado abaixo pra manter compat com importadores existentes.
import {
  normalizeTitle,
  titleSimilarity,
  tokenizeForJaccard,
  jaccardSimilarity,
  subjectSimilarity,
  extractNamedEntities,
  thresholdForPair,
} from "./lib/title-similarity.ts";
// #2833: extraido pra scripts/lib/past-editions-extract.ts (movimentacao
// pura) -- re-exportado abaixo pra manter compat com importadores existentes.
import {
  isValidEditionDir,
  DEFAULT_PAST_WINDOW,
  DEDUP_URL_WINDOW_DAYS,
  readPastEditionsMd,
  extractPastUrls,
  extractPastUrlsWithinDays,
  extractPastUrlsUnbounded,
  extractPastUrlsByEdition,
  extractPastTitles,
  extractPastItemTitles,
  extractPastThemeEntities,
  matchesRecentTheme,
  extractPastThemeFacts,
  matchesRecentThemeFact,
  extractPastDestaqueTitles,
  readReviewedDestaqueUrls,
  readNewsletterHtmlDestaqueUrls,
  recentEditionDirs,
  deriveCurrentEdition,
  extractPastDestaqueUrls,
  extractPastEditionArticleTitles,
  extractPastTitlesWithEdition,
  extractPastEditionArticleTitlesWithEdition,
  extractPastEditionArticleTitleByUrl,
  extractPastEditionArticleSummaries,
  extractDestaqueUpgradeEligibleUrls,
  extractPastPublicationsWithinDays,
  extractPublishedUrlsBeforeWindow,
} from "./lib/past-editions-extract.ts";
import { DESTAQUE_ONLY_FIELD, attachDestaqueOnlyOrigins } from "./lib/destaque-upgrade.ts"; // #12193, #13883
// #2833: extraido pra scripts/lib/inbox-title-resolve.ts (movimentacao pura)
// -- re-exportado abaixo pra manter compat com importadores existentes.
import {
  needsTitleResolution,
  fetchTitle,
  resolveInboxTitles,
} from "./lib/inbox-title-resolve.ts";
// #3920: preserva perdedores de clusters same-story como cluster_sources[] no
// vencedor mais completo, em vez de descartá-los.
import { foldCluster, promotePrimarySource, type ClusterArticle } from "./lib/cluster-sources.ts";
import { unionNewsletterMentions } from "./lib/newsletter-mention-bonus.ts"; // #9365
// #4102 finding 3: checagem por CONTEÚDO do título atual (não por flag) — um
// newsletter_extracted já enriquecido (título real) deve poder clusterizar.
import { isNonDescriptiveTitle } from "./lib/placeholder-title-guard.ts"; // #10929
import { findSameEvent, minDistanceByTitle, STRONG_CONCEPT_MAX_DISTANCE_DAYS } from "./lib/event-dedup.ts";
import { findSameFact } from "./lib/fact-signature.ts";
import { extractBeehiivArchiveUrlsBeforeWindow } from "./lib/beehiiv-archive-urls.ts"; // #15183
import { extractPastOfficialLaunches, findLaunchCoverage, type PastOfficialLaunch } from "./lib/launch-coverage-dedup.ts"; // #15260
import { extractEditorRejectedItems, type EditorRejectedItem } from "./lib/editor-rejected-items.ts";
import { dedupComparisonTitle, proxyNote } from "./lib/placeholder-dedup-title.ts"; // #10641
refuseDryRunEntrypoint(import.meta.url, "dedup.ts"); // #17821

export { canonicalize };
export {
  normalizeTitle,
  titleSimilarity,
  tokenizeForJaccard,
  jaccardSimilarity,
  subjectSimilarity,
  extractNamedEntities,
  thresholdForPair,
};
export {
  isValidEditionDir,
  DEFAULT_PAST_WINDOW,
  DEDUP_URL_WINDOW_DAYS,
  readPastEditionsMd,
  extractPastUrls,
  extractPastUrlsWithinDays,
  extractPastUrlsUnbounded,
  extractPastTitles,
  extractPastThemeEntities,
  matchesRecentTheme,
  readReviewedDestaqueUrls,
  readNewsletterHtmlDestaqueUrls,
  recentEditionDirs,
  deriveCurrentEdition,
  extractPastDestaqueUrls,
  extractPastEditionArticleTitles,
};
export { needsTitleResolution, fetchTitle, resolveInboxTitles };

// URL canonicalization -- centralizada em scripts/lib/url-utils.ts (#523)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Main dedup logic
// ---------------------------------------------------------------------------

interface Article {
  url: string;
  title?: string;
  summary?: string;
  source?: string;
  discovered_source?: boolean;
  flag?: string;
  /** #4193: quando um sobrevivente herda a proveniência do editor de uma
   *  cópia same-story removida, guarda a URL original que o editor enviou. */
  editor_submitted_url?: string;
  [key: string]: unknown;
}

interface RemovedEntry {
  url: string;
  title?: string;
  dedup_note: string;
  /** #4192: true quando o artigo removido tinha `flag: "editor_submitted"` —
   *  usado pra decidir o que precisa aparecer no aviso do gate (Stage 1) e
   *  pra alimentar a checagem de "resgate" same-story do Pass 3 (#4193). */
  editor_submitted?: boolean;
}

/**
 * #4192/#4193: registra uma remoção marcando se o artigo era
 * `flag: "editor_submitted"`. Todo `removed.push(...)` do dedup passa por
 * aqui — é o que permite ao CLI (main()) e ao gate do Stage 1 saberem quando
 * uma submissão do editor foi descartada por QUALQUER pass, não só o
 * Pass-1d (#1475), sem precisar duplicar a checagem em cada call site.
 */
function pushRemoved(
  removed: RemovedEntry[],
  art: { url: string; title?: string; flag?: string },
  note: string,
): void {
  removed.push({
    url: art.url,
    title: art.title,
    dedup_note: note,
    editor_submitted: art.flag === "editor_submitted",
  });
}

export function dedup(
  articles: Article[],
  pastUrlsSet: Set<string>,
  titleThreshold: number,
  pastTitles: string[] = [],
  titleVsPastThreshold = 0.70,
  pastArticleTitles: string[] = [],
  subjectVsPastThreshold = 0.6,
  // #1068: URLs que foram destaques (D1–D3, lidas de 02-reviewed.md) em
  // edições passadas. Desde #1512 qualquer URL de pastUrlsSet bloqueia; desde
  // #9100 uma URL deste Set também bloqueia mesmo ausente de pastUrlsSet
  // (past-editions.md defasado/incompleto — caso 260918 × 260917).
  pastDestaqueUrlsSet?: Set<string>,
  // #1331: threshold mais permissivo quando candidato e past compartilham
  // entidades nomeadas (default 0.55 vs 0.6 do baseline). Cobre cross-domain
  // duplicates onde vocabulário diverge mas entidades coincidem.
  subjectVsPastThresholdLowered = 0.55,
  pastThemeEntities: Set<string> = new Set(),
  // #1492: past highlights for entity-based dedup. When provided, articles
  // sharing 2+ entities (1 named + 1 numeric) with a past highlight are
  // flagged as entity_duplicate. Catches same-event coverage across
  // different URLs/titles (e.g., "DeepSeek corta 75%" vs "IA concorrente
  // do Gemini derruba preco em 75%").
  pastHighlights: { title: string; url: string; themes?: string[] }[] = [],
  // #9360: itens que o editor CORTOU no Stage 4 das últimas edições (nunca
  // publicados → ausentes de past-editions.md). Ver lib/editor-rejected-items.ts.
  editorRejected: EditorRejectedItem[] = [],
  // #8666: título passado → distância em dias úteis seg–sex (#9565) até a
  // edição corrente. Habilita o sinal (C) do event-dedup (mesma empresa + 1
  // conceito forte) só para os títulos a ≤2 dias úteis. Ausente/vazio → Pass-1f segue só com A1/A2/B.
  pastEventDistanceDays: Map<string, number> = new Map(),
  // #9646: entidade de tema → texto do FATO da edição que a gerou (manchete +
  // D1). Presente → Pass-1d exige entidade (palavra inteira) E ≥1 termo em
  // comum com esse fato. Vazio (callers legados) → regra antiga só-entidade.
  pastThemeFacts: Map<string, string> = new Map(),
  // #10641: URL canônica → título real nos 01-approved.json recentes. Artigo
  // com título ainda placeholder é comparado (Pass-1b/1c) por esse título, ou
  // pelo slug da URL — ver lib/placeholder-dedup-title.ts.
  pastArticleTitleByUrl: Map<string, string> = new Map(),
  // #11511: títulos publicados no markdown, janela curta, mesmo sem pastas locais.
  pastItemTitles: string[] = [],
  // #12193: URLs da janela que saíram SÓ em seção não-destaque (prova pelas
  // pastas locais, `extractDestaqueUpgradeEligibleUrls`). Ficam no pool
  // marcadas com `dedup_destaque_only`: só podem voltar como destaque. Vazio
  // (default, callers legados) = bloqueio total de sempre.
  destaqueUpgradeEligibleUrls: Set<string> = new Set(),
  // #15183: URLs publicadas ANTES da janela de URL (todo o histórico:
  // past-editions.md antigo + 02-reviewed.md das pastas locais) → AAMMDD.
  // Vazio (default, callers legados) = sem bloqueio fora da janela.
  publishedBeforeWindow: Map<string, string> = new Map(),
  // #15260: lançamentos com link oficial em past-editions.md (todas as seções
  // antes da edição corrente) e a edição corrente (AAMMDD), que limita a
  // remoção a lançamento recente. Vazio (default, callers legados) = pass off.
  pastOfficialLaunches: PastOfficialLaunch[] = [],
  currentAammdd?: string,
  // #16030: título passado → resumo (de 01-approved.json das edições recentes).
  // Alimenta o sinal entidade + valor do Pass-1f (mesmo fato PT×EN sem token
  // em comum no título). Vazio (default, callers legados) = sinal desligado.
  pastArticleSummaries: Map<string, string> = new Map(),
): {
  kept: Article[];
  removed: RemovedEntry[];
  /** #4192: submissões do editor removidas por qualquer pass SEM sobrevivente
   *  same-story que tenha herdado a proveniência — o que precisa aparecer no
   *  aviso do gate da Etapa 1. Subconjunto de `removed` (mesmas entries). */
  editorSubmittedLost: RemovedEntry[];
} {
  const kept: Article[] = [];
  const removed: RemovedEntry[] = [];

  // ---- Pass 0: reject aggregator URLs + blacklist editorial (safety net) --
  const afterPass0: Article[] = [];
  let pass0Rejected = 0;
  let pass0Editorial = 0;
  let pass0Url = 0;
  let pass0MinorRelease = 0;
  for (const art of articles) {
    // #16222: agregador que já carrega o original em cluster_sources troca de
    // URL antes do descarte (mutação in-place: o Pass-3 busca por URL em `articles`).
    promotePrimarySource(
      art as unknown as ClusterArticle,
      (u) => !isEditoriallyBlocked(u) && !isUrlBlocked(u),
    );
    if (isAggregator(art.url)) {
      pushRemoved(removed, art, "agregador/roundup bloqueado (use fonte primária)");
      pass0Rejected++;
    } else if (isEditoriallyBlocked(art.url)) {
      // #1760: fonte que o editor decidiu não incluir (ex: simonwillison.net).
      pushRemoved(removed, art, "fonte em blacklist editorial (#1760)");
      pass0Editorial++;
    } else if (isUrlBlocked(art.url)) {
      // #4340: artigo específico que o editor decidiu não incluir (fonte continua válida).
      pushRemoved(removed, art, "artigo em blacklist por URL (#4340)");
      pass0Url++;
    } else if (art.flag !== "editor_submitted" && isMinorRelease(art.url)) {
      // #12933: release menor (patch/pré-release) de repo de ritmo diário
      // (ex: anthropics/claude-code v2.1.323). Submissão do editor fica.
      pushRemoved(removed, art, "release menor em blacklist editorial (#12933)");
      pass0MinorRelease++;
    } else {
      afterPass0.push(art);
    }
  }
  if (pass0Rejected > 0) {
    console.error(`dedup Pass-0: ${pass0Rejected} URL(s) de agregador/roundup rejeitadas`);
  }
  if (pass0Editorial > 0) {
    console.error(`dedup Pass-0: ${pass0Editorial} URL(s) de fonte em blacklist editorial rejeitadas (#1760)`);
  }
  if (pass0Url > 0) {
    console.error(`dedup Pass-0: ${pass0Url} URL(s) em blacklist por artigo rejeitadas (#4340)`);
  }
  if (pass0MinorRelease > 0) {
    console.error(`dedup Pass-0: ${pass0MinorRelease} release(s) menor(es) em blacklist editorial rejeitadas (#12933)`);
  }

  // ---- Pass 1: dedup against past editions (URL only) --------------------
  // #1068: quando pastDestaqueUrlsSet fornecido, distingue destaque-passado
  // (bloqueia sempre) vs só-secondary-passado (permite promoção). Quando
  // ausente, comportamento legacy: bloqueia tudo em pastUrlsSet.
  // #12592: comparação pela chave sem prefixo de idioma (`dedupUrlKey`) —
  // `openai.com/pt-BR/index/x` é a mesma página de `openai.com/index/x` já
  // publicada. Os Sets chegam canonicalizados; re-chaveados aqui uma vez.
  const pastUrlKeys = new Set([...pastUrlsSet].map(dedupUrlKey));
  const pastDestaqueUrlKeys = pastDestaqueUrlsSet
    ? new Set([...pastDestaqueUrlsSet].map(dedupUrlKey))
    : undefined;
  const destaqueUpgradeEligibleKeys = new Set([...destaqueUpgradeEligibleUrls].map(dedupUrlKey));
  // #14305: o mapa URL → título passado chega chaveado por `canonicalize`; o
  // Pass 1 casa por `dedupUrlKey` (www./esquema/idioma), então a busca do
  // título passado precisa da mesma chave, senão `https://www.x.com/a`
  // publicado não acha o título de `https://x.com/a` que volta. Re-chaveado
  // uma vez; a 1ª entrada (edição mais recente) vence, como na origem.
  const pastTitleByKey = new Map<string, string>();
  for (const [url, title] of pastArticleTitleByUrl) {
    const key = dedupUrlKey(url);
    if (!pastTitleByKey.has(key)) pastTitleByKey.set(key, title);
  }
  // #15183: mesma chave (`dedupUrlKey`) para o histórico fora da janela.
  const oldPublishedByKey = new Map<string, string>();
  for (const [url, aammdd] of publishedBeforeWindow) {
    const key = dedupUrlKey(url);
    const prev = oldPublishedByKey.get(key);
    if (!prev || aammdd > prev) oldPublishedByKey.set(key, aammdd);
  }
  const afterPass1: Article[] = [];
  let promotedFromSecondary = 0;
  let oldPublicationRemoved = 0;
  for (const art of afterPass0) {
    const canon = dedupUrlKey(art.url);
    const wasInPast = pastUrlKeys.has(canon);
    // #9100: URL de D1–D3 publicado (02-reviewed.md local) bloqueia mesmo
    // quando `past-editions.md` não a tem — caso 260918 × 260917
    // (claude.com/blog/cowork-is-now-claude): o D2 entrou por troca pós-gate
    // 1, o past-editions.md da época só listava os links do 01-approved.json
    // (#8298) e a URL passou. Esse Set já era carregado e não era usado.
    const wasPastDestaque = !wasInPast && (pastDestaqueUrlKeys?.has(canon) ?? false);
    if (!wasInPast && !wasPastDestaque) {
      // #15183: URL publicada antes da janela de URL é item velho que voltou
      // com data não verificável (o researcher a repõe com data recente
      // quando a página bloqueia robô). Fora da janela não há promoção a
      // destaque (#12193). Submissão do editor fica, só marcada (#4192).
      const oldEdition = oldPublishedByKey.get(canon);
      if (oldEdition) {
        const note = `url já publicada na edição ${oldEdition}, fora da janela de URL repetida (#15183)`;
        if (art.flag === "editor_submitted") {
          afterPass1.push({ ...art, old_publication_flagged: note });
        } else {
          pushRemoved(removed, art, note);
          oldPublicationRemoved++;
        }
        continue;
      }
      afterPass1.push(art);
      continue;
    }
    // #12193 (regra do editor de 04/11/2026, reverte o #1512 só para
    // destaque): URL que saiu apenas em seção não-destaque pode voltar como
    // DESTAQUE. Fica no pool marcada; finalize-stage1 (phase 2) e
    // apply-gate-edits a tiram de qualquer seção normal. Destaque passado
    // (pastDestaqueUrlsSet) nunca é elegível, mesmo se o Set de elegíveis
    // vier inconsistente.
    if (
      wasInPast &&
      destaqueUpgradeEligibleKeys.has(canon) &&
      !(pastDestaqueUrlKeys?.has(canon) ?? false)
    ) {
      afterPass1.push({
        ...art,
        [DESTAQUE_ONLY_FIELD]:
          "url já publicada em seção não-destaque na janela de dedup — só pode voltar como destaque (#12193)",
      });
      promotedFromSecondary++;
      continue;
    }
    // #1512: URL that appeared in a past edition is blocked — same URL in a
    // published newsletter never re-appears in a normal section; the only
    // exception is the destaque upgrade above (#12193).
    pushRemoved(
      removed,
      art,
      wasPastDestaque ? "url-match com destaque de edição anterior (02-reviewed.md, #9100)" : "url-match com edição anterior",
    );
  }
  if (oldPublicationRemoved > 0) {
    console.error(
      `dedup Pass-1 (#15183): ${oldPublicationRemoved} URL(s) publicada(s) antes da janela de URL removida(s)`,
    );
  }
  if (promotedFromSecondary > 0) {
    console.error(
      `dedup Pass-1 (#12193): ${promotedFromSecondary} URL(s) já publicada(s) em seção não-destaque mantida(s) só como candidata(s) a destaque`,
    );
  }

  // ---- Pass 1r: itens cortados pelo editor no Stage 4 (#9360) ------------
  // Item cortado nunca é publicado, então o Pass 1 não o conhece e ele volta
  // no dia seguinte (casos reais: wired "OpenAI Pauses Training..." cortado em
  // 260930 e 261001). Match por URL canônica, ou título quase idêntico
  // (>= titleThreshold, o mesmo critério do cluster intra-lista) para a
  // mesma matéria recapturada sob outra URL. Submissão do editor nunca é
  // removida (#4192) — ele pode ter mudado de ideia; só fica marcada.
  if (editorRejected.length > 0) {
    const rejectedByUrl = new Map(editorRejected.map((r) => [dedupUrlKey(r.url), r]));
    const before = afterPass1.length;
    const survivors: Article[] = [];
    for (const art of afterPass1) {
      const hit =
        rejectedByUrl.get(dedupUrlKey(art.url)) ??
        (art.title && !isNonDescriptiveTitle(art.title) // #10929: "Found" não casa por título
          ? editorRejected.find((r) => titleSimilarity(art.title as string, r.title) >= titleThreshold)
          : undefined);
      if (!hit) {
        survivors.push(art);
        continue;
      }
      const note = `cortado pelo editor no Stage 4 da edição ${hit.edition} (#9360): "${hit.title}"`;
      if (art.flag === "editor_submitted") {
        survivors.push({ ...art, editor_rejected_flagged: note });
        continue;
      }
      pushRemoved(removed, art, note);
    }
    afterPass1.length = 0;
    afterPass1.push(...survivors);
    if (before > afterPass1.length) {
      console.error(
        `dedup Pass-1r (#9360): ${before - afterPass1.length} artigo(s) removido(s) por já terem sido cortados pelo editor em edição recente`,
      );
    }
  }

  // #12193: o item promovível a destaque (Pass 1) casaria com o PRÓPRIO
  // título publicado na edição anterior nos passes por título (1b/1c/1f) e
  // sairia de novo. Esses títulos de si mesmo (pelo título real da URL no
  // pool recente e pelo título atual) não contam para ele; os demais títulos
  // passados, e os passes de tema/entidade contra destaques (1d/1e), seguem
  // valendo — mesma história que já foi destaque continua barrada.
  const normTitle = (t: string): string => t.trim().toLowerCase();
  const selfPastTitles = (art: Article): Set<string> => {
    const out = new Set<string>();
    if (typeof art[DESTAQUE_ONLY_FIELD] !== "string") return out;
    const byUrl = pastTitleByKey.get(dedupUrlKey(art.url)); // #14305
    if (byUrl) out.add(normTitle(byUrl));
    if (art.title) out.add(normTitle(art.title));
    return out;
  };

  // ---- Pass 1b: title similarity vs past edition headlines (#231 defense-in-depth) ---
  // Threshold mais permissivo (0.70 vs 0.85 dentro da lista) — títulos de newsletter
  // diferem em idioma/ângulo mas evento idêntico deve ter sim > 0.70.
  // Só roda se pastTitles foi fornecido (backward-compat).
  const afterPass1b: Article[] = [];
  if (pastTitles.length > 0) {
    for (const art of afterPass1) {
      // #10641: título placeholder compara pelo substituto (mesma URL no
      // pool recente, ou slug), senão o placeholder não casa com nada.
      const { title: cmpTitle, source: cmpSource } = dedupComparisonTitle(art, pastTitleByKey); // #14305: chave dedupUrlKey
      if (!cmpTitle) {
        afterPass1b.push(art);
        continue;
      }
      const selfTitles = selfPastTitles(art); // #12193
      let isDupVsPast = false;
      for (const pastTitle of pastTitles) {
        if (selfTitles.has(normTitle(pastTitle))) continue;
        const sim = titleSimilarity(cmpTitle, pastTitle);
        if (sim >= titleVsPastThreshold) {
          pushRemoved(
            removed,
            art,
            `título similar (${(sim * 100).toFixed(0)}%) ao headline de edição anterior "${pastTitle}"${proxyNote(cmpSource)}`,
          );
          isDupVsPast = true;
          break;
        }
      }
      if (!isDupVsPast) afterPass1b.push(art);
    }
    if (afterPass1.length > afterPass1b.length) {
      console.error(`dedup Pass-1b: ${afterPass1.length - afterPass1b.length} artigo(s) removido(s) por similaridade com headline de edição anterior`);
    }
  } else {
    afterPass1b.push(...afterPass1);
  }

  // ---- Pass 1c: subject (Jaccard) similarity vs past edition ARTICLES (#897) ---
  // Diferença pra Pass-1b: 1b compara contra o headline-da-newsletter (1 título
  // por edição, normalmente o destaque #1). 1c compara contra TODOS os artigos
  // cobertos na edição (highlights + runners_up + buckets). Pega o caso "fonte
  // diferente, mesma history" que vazaria pelos outros passes.
  //
  // Jaccard em vez de Levenshtein: mais permissivo pra PT-BR vs EN — sobreposição
  // de entidades/produtos domina. Threshold default 0.6.
  //
  // Só roda quando pastArticleTitles foi fornecido (backward-compat).
  const afterPass1c: Article[] = [];
  if (pastArticleTitles.length > 0) {
    // Pré-tokenizar past titles uma vez — caro recomputar pra cada artigo.
    const pastTokens = pastArticleTitles.map((t) => ({
      title: t,
      tokens: tokenizeForJaccard(t),
    }));
    for (const art of afterPass1b) {
      // #10641: idem Pass-1b — placeholder compara pelo substituto.
      const { title: cmpTitle, source: cmpSource } = dedupComparisonTitle(art, pastTitleByKey); // #14305: chave dedupUrlKey
      if (!cmpTitle) {
        afterPass1c.push(art);
        continue;
      }
      const candidateTokens = tokenizeForJaccard(cmpTitle);
      // Títulos sem tokens significativos (curtos/vazios) não disparam
      // — Jaccard contra qualquer set vazio = 0.
      if (candidateTokens.size === 0) {
        afterPass1c.push(art);
        continue;
      }
      let isDupVsPastSubject = false;
      let bestMatch: { title: string; sim: number; entitiesShared: string[]; effectiveThreshold: number } | null = null;
      const selfTitles = selfPastTitles(art); // #12193
      for (const pt of pastTokens) {
        if (selfTitles.has(normTitle(pt.title))) continue;
        const sim = jaccardSimilarity(candidateTokens, pt.tokens);
        // #1331: lower threshold (default 0.55) quando candidato e past
        // compartilham entidades nomeadas. Sem entity overlap, mantém 0.6.
        const { threshold: effThreshold, sharedEntities } = thresholdForPair(
          cmpTitle,
          pt.title,
          subjectVsPastThreshold,
          subjectVsPastThresholdLowered,
        );
        if (sim >= effThreshold && (bestMatch === null || sim > bestMatch.sim)) {
          bestMatch = {
            title: pt.title,
            sim,
            entitiesShared: sharedEntities,
            effectiveThreshold: effThreshold,
          };
        }
      }
      if (bestMatch !== null) {
        const entitiesNote = bestMatch.entitiesShared.length > 0
          ? ` [entidade compartilhada: ${bestMatch.entitiesShared.join(", ")}]`
          : "";
        pushRemoved(
          removed,
          art,
          `subject similar (${(bestMatch.sim * 100).toFixed(0)}% Jaccard, threshold ${bestMatch.effectiveThreshold}) a artigo de edição anterior "${bestMatch.title}"${entitiesNote}${proxyNote(cmpSource)}`,
        );
        isDupVsPastSubject = true;
      }
      if (!isDupVsPastSubject) afterPass1c.push(art);
    }
    if (afterPass1b.length > afterPass1c.length) {
      console.error(
        `dedup Pass-1c (#897): ${afterPass1b.length - afterPass1c.length} artigo(s) removido(s) por subject-Jaccard >= ${subjectVsPastThreshold} contra título de artigo em edição anterior`,
      );
    }
  } else {
    afterPass1c.push(...afterPass1b);
  }

  // ---- Pass 1d: theme-entity match vs past edition themes (#1475) ---------
  // Bloqueia artigos cujo título/summary contém entidade-chave de um highlight
  // recente, mesmo se URL e Jaccard divergem. Caso real 260525: "SoberanIA"
  // era destaque na 260522 com URL diferente e Jaccard baixo (~0.14).
  //
  // #4192: artigo `flag: "editor_submitted"` NUNCA é descartado por esse
  // match — no máximo marcado. O editor já exerceu curadoria ao enviar o
  // link; repetição de tema é decisão dele, não do filtro (mesmo precedente
  // do bypass de score mínimo em finalize-stage1.ts). Incidente real
  // 260728: artigo ZDNet (summary vazio) foi descartado porque a entidade
  // "reddit" — citada de passagem no corpo — casou com o destaque "Reddit e
  // jornais cogitam banir o Google" de outra edição, assuntos sem relação.
  //
  // #9646: com `pastThemeFacts`, só a entidade não basta — precisa aparecer
  // como palavra inteira E dividir ≥1 termo com o fato da edição que a gerou.
  // Desdobramento novo da mesma saga (Guardian "Senate inquiry" citando
  // Amodei, 260928) passa; repetição do mesmo fato (Gemini 4 Argon) segue
  // barrada.
  const afterPass1d: Article[] = [];
  let pass1dEditorSubmittedSpared = 0;
  const useThemeFacts = pastThemeFacts.size > 0;
  if (useThemeFacts || pastThemeEntities.size > 0) {
    for (const art of afterPass1c) {
      let matchedEntity: string | null;
      let factNote = "";
      if (useThemeFacts) {
        const m = matchesRecentThemeFact(
          art.title ?? "",
          String(art.summary ?? ""),
          pastThemeFacts,
        );
        matchedEntity = m?.entity ?? null;
        if (m) factNote = ` + fato em comum [${m.sharedTerms.slice(0, 5).join(", ")}] (#9646)`;
      } else {
        matchedEntity = matchesRecentTheme(
          art.title ?? "",
          String(art.summary ?? ""),
          pastThemeEntities,
        );
      }
      if (matchedEntity) {
        if (art.flag === "editor_submitted") {
          afterPass1d.push({ ...art, theme_entity_flagged: matchedEntity });
          pass1dEditorSubmittedSpared++;
          continue;
        }
        pushRemoved(
          removed,
          art,
          `theme-entity match: "${matchedEntity}" apareceu em highlight de edição recente (#1475)${factNote}`,
        );
      } else {
        afterPass1d.push(art);
      }
    }
    if (afterPass1c.length > afterPass1d.length) {
      console.error(
        `dedup Pass-1d (#1475): ${afterPass1c.length - afterPass1d.length} artigo(s) removido(s) por theme-entity match contra edição anterior`,
      );
    }
    if (pass1dEditorSubmittedSpared > 0) {
      console.error(
        `dedup Pass-1d (#4192): ${pass1dEditorSubmittedSpared} submissão(ões) do editor poupada(s) do theme-entity match (marcada(s) com theme_entity_flagged, não removida(s))`,
      );
    }
  } else {
    afterPass1d.push(...afterPass1c);
  }

  // ---- Pass 1e: entity-based dedup vs past highlights (#1492) -------------
  // Catches same-event coverage across different URLs and titles by
  // extracting named entities (companies, models) and numeric entities
  // (percentages, monetary values) from both the candidate and past
  // highlights. Flags when an article shares at least 1 named + 1 numeric
  // entity with a highlight from a recent edition.
  const afterPass1e: Article[] = [];
  if (pastHighlights.length > 0) {
    const entityMatches = detectEntityDuplicates(afterPass1d, pastHighlights);
    const matchedUrls = new Set(entityMatches.map((m) => m.url));
    for (const art of afterPass1d) {
      if (matchedUrls.has(art.url)) {
        const match = entityMatches.find((m) => m.url === art.url)!;
        pushRemoved(
          removed,
          art,
          `entity_duplicate: compartilha entidades [${match.sharedEntities.join(", ")}] com highlight "${match.matchedHighlight}" de edição anterior (#1492)`,
        );
      } else {
        afterPass1e.push(art);
      }
    }
    if (afterPass1d.length > afterPass1e.length) {
      console.error(
        `dedup Pass-1e (#1492): ${afterPass1d.length - afterPass1e.length} artigo(s) removido(s) por entity-duplicate contra highlight de edição anterior`,
      );
    }
  } else {
    afterPass1e.push(...afterPass1d);
  }

  // ---- Pass 1f: same-EVENT vs past editions (#9249) -----------------------
  // URL/Levenshtein/Jaccard deixavam passar matéria diferente sobre fato já
  // publicado quando o vocabulário diverge (PT×EN, ângulo distinto). Casos
  // reais 261001: "OpenAI launches Dots..." (Dots = D2 de 260930) e "OpenAI
  // Pauses Training..." (coberto em 260929). Sinais e limiar conservadores
  // documentados em lib/event-dedup.ts. Submissão do editor nunca é removida
  // (#4192), só marcada com `event_dedup_flagged`. #8666: títulos a ≤2 dias
  // úteis (#9565) da edição corrente (`pastEventDistanceDays`) habilitam o sinal (C).
  // #11511/#11576: produto+versão em comum com item publicado só REMOVE com
  // segundo sinal (tópico em comum ou os dois títulos são anúncio), o mesmo
  // critério do (b2) intra-edição; sem ele o item fica no pool marcado com
  // `event_dedup_flagged`, para o editor decidir no gate.
  const afterPass1f: Article[] = [];
  const pastEventTitles = [...new Set([...pastTitles, ...pastArticleTitles])];
  const versionedPast = pastItemTitles
    .map((title) => ({ title, products: extractVersionedProducts(title) }))
    .filter((past) => past.products.size > 0);
  if (pastEventTitles.length > 0 || versionedPast.length > 0) {
    let strongConceptRemoved = 0; // #8666: remoções pelo sinal (C), contadas à parte
    const pastEventEntries = pastEventTitles.map((t) => ({ title: t, distanceDays: pastEventDistanceDays.get(t) }));
    for (const art of afterPass1e) {
      let weakProductNote: string | null = null;
      const selfTitles = selfPastTitles(art); // #12193
      const products = art.title ? extractVersionedProducts(art.title) : new Set<string>();
      if (products.size > 0) {
        let strong: { title: string; detail: string } | null = null;
        for (const past of versionedPast) {
          if (selfTitles.has(normTitle(past.title))) continue;
          if (![...products].some((p) => past.products.has(p))) continue;
          const m = matchProductVersionStory(art.title!, past.title);
          if (!m) continue; // variantes nomeadas diferentes ("Flash" × "Pro")
          if (hasStorySecondSignal(m)) {
            strong = { title: past.title, detail: m.topics.length > 0 ? `tópico: ${m.topics.join(", ")}` : "os dois são anúncio" };
            break;
          }
          weakProductNote ??= `same-product-version sem segundo sinal (#11576: ${m.products.join(", ")}) com artigo de edição anterior "${past.title}" — mantido para o editor decidir`;
        }
        if (strong) {
          const note = `same-product-version (#11511, ${strong.detail}) com artigo de edição anterior "${strong.title}"`;
          if (art.flag === "editor_submitted") afterPass1f.push({ ...art, event_dedup_flagged: note });
          else pushRemoved(removed, art, note);
          continue;
        }
      }
      const eventEntries = selfTitles.size > 0
        ? pastEventEntries.filter((e) => !selfTitles.has(normTitle(e.title)))
        : pastEventEntries;
      let hit: { title: string; match: { signal: string; shared: string[]; removable: boolean } } | null =
        art.title ? findSameEvent(art.title, eventEntries) : null;
      // #16030: título não casou (ou só casou fraco): mesmo valor monetário +
      // ≥2 entidades no título+resumo de um item publicado.
      if ((!hit || !hit.match.removable) && art.title && typeof art.summary === "string" && art.summary.trim() && pastArticleSummaries.size > 0) {
        // #16054: só REMOVE dentro da janela curta do sinal (C); mais antigo
        // (ou de distância desconhecida) só sinaliza. Desdobramento semanas
        // depois repete o valor do acordo ("recebeu US$ 13 bi da Microsoft").
        const factText = `${art.title}. ${art.summary}`;
        const withText = (list: typeof eventEntries) =>
          list.map((e) => {
            const s = pastArticleSummaries.get(e.title);
            return { title: e.title, text: s ? `${e.title}. ${s}` : undefined };
          });
        const isNear = (e: { distanceDays?: number }) =>
          typeof e.distanceDays === "number" && Number.isFinite(e.distanceDays) &&
          e.distanceDays >= 0 && e.distanceDays <= STRONG_CONCEPT_MAX_DISTANCE_DAYS;
        const near = findSameFact(factText, withText(eventEntries.filter(isNear)));
        const fact = near ?? (hit ? null : findSameFact(factText, withText(eventEntries)));
        if (fact) {
          hit = {
            title: fact.title,
            match: { signal: "entity_value", shared: [...fact.match.entities, ...fact.match.values], removable: near !== null },
          };
        }
      }
      if (!hit) {
        afterPass1f.push(weakProductNote ? { ...art, event_dedup_flagged: weakProductNote } : art);
        continue;
      }
      const note = hit.match.signal === "entity_value"
        ? `same-fact (#16030, entidade+valor: ${hit.match.shared.join(", ")}${hit.match.removable ? "" : "; fora de ≤" + STRONG_CONCEPT_MAX_DISTANCE_DAYS + " dias úteis, só sinaliza #16054"}) com artigo de edição anterior "${hit.title}"`
        : `same-event (#9249, ${hit.match.signal}: ${hit.match.shared.join(", ")}) com artigo de edição anterior "${hit.title}"`;
      // #9293: sinal fraco (A2) só marca — remoção apenas em A1/B/C.
      if (art.flag === "editor_submitted" || !hit.match.removable) {
        afterPass1f.push({ ...art, event_dedup_flagged: note });
        continue;
      }
      if (hit.match.signal === "strong_concept") strongConceptRemoved++;
      pushRemoved(removed, art, note);
    }
    if (afterPass1e.length > afterPass1f.length) {
      console.error(
        `dedup Pass-1f (#9249): ${afterPass1e.length - afterPass1f.length} artigo(s) removido(s) por same-event contra edição anterior (${strongConceptRemoved} pelo sinal C strong_concept #8666)`,
      );
    }
  } else {
    afterPass1f.push(...afterPass1e);
  }

  // ---- Pass 1g: cobertura de imprensa de lançamento oficial já publicado (#15260)
  // O Pass-1f só olha `DEFAULT_PAST_WINDOW` edições; o lançamento publicado
  // pelo link oficial há 2 semanas voltava pela imprensa ("Claude Ship", 261211
  // × 261125). Sinal estreito (par "empresa + nome do produto") sobre todo o
  // past-editions.md — ver lib/launch-coverage-dedup.ts. Remove só cobertura
  // do anúncio recente; fato novo sobre o produto fica marcado para o editor,
  // inclusive funcionalidade nova de linha de produto existente (#15302).
  const afterPass1g: Article[] = [];
  if (pastOfficialLaunches.length > 0) {
    let launchCoverageRemoved = 0;
    for (const art of afterPass1f) {
      const hit = findLaunchCoverage(art, pastOfficialLaunches, currentAammdd);
      if (!hit) {
        afterPass1g.push(art);
        continue;
      }
      const note = `launch-coverage (#15260, ${hit.shared.join(", ")}) de lançamento oficial publicado na edição ${hit.launch.aammdd}: "${hit.launch.title}" (${hit.launch.url})`;
      if (art.flag === "editor_submitted" || !hit.removable) {
        afterPass1g.push({ ...art, event_dedup_flagged: art.event_dedup_flagged ?? note });
        continue;
      }
      launchCoverageRemoved++;
      pushRemoved(removed, art, note);
    }
    if (launchCoverageRemoved > 0) {
      console.error(
        `dedup Pass-1g (#15260): ${launchCoverageRemoved} artigo(s) removido(s) por cobertura de lançamento oficial já publicado`,
      );
    }
  } else {
    afterPass1g.push(...afterPass1f);
  }

  // ---- Pass 2: dedup within the current list -----------------------------
  // Sub-pass 2a: group by canonical URL, keep best per group
  const byUrl = new Map<string, Article[]>();
  for (const art of afterPass1g) {
    const canon = dedupUrlKey(art.url); // #12592: variantes de idioma caem no mesmo grupo
    const group = byUrl.get(canon) ?? [];
    group.push(art);
    byUrl.set(canon, group);
  }

  const afterUrlDedup: Article[] = [];
  for (const [, group] of byUrl) {
    if (group.length === 1) {
      afterUrlDedup.push(group[0]);
      continue;
    }
    // Keep the best: prefer registered source (no discovered_source flag) + longest title
    // #13348: vencedor (critério antigo) herda summary de cópia irmã quando vazio
    // (RSS sem summary + Brave com summary) — senão verify-summary-integrity aborta.
    const sorted = [...group].sort((a, b) => {
      const aDisc = a.discovered_source ? 1 : 0;
      const bDisc = b.discovered_source ? 1 : 0;
      if (aDisc !== bDisc) return aDisc - bDisc; // non-discovered first
      return (b.title?.length ?? 0) - (a.title?.length ?? 0);
    });
    const winner = sorted[0];
    if (!String(winner.summary ?? "").trim()) {
      const withSummary = sorted.find((a) => String(a.summary ?? "").trim());
      if (withSummary) winner.summary = withSummary.summary;
    }
    // #4193: mesma URL canônica capturada 2x (ex: editor mandou um link que o
    // crawler também achou) — se o vencedor escolhido por completude não é a
    // cópia editor_submitted mas outro membro do grupo é, o vencedor herda a
    // proveniência do editor em vez de perdê-la silenciosamente.
    if (winner.flag !== "editor_submitted") {
      const editorCopy = sorted.find((a) => a.flag === "editor_submitted");
      if (editorCopy) {
        winner.flag = "editor_submitted";
        winner.editor_submitted_url = editorCopy.url;
      }
    }
    // #13478: a reserva de destaque (`reserve-destaque.ts`, #13331) entra com
    // a URL canonicalizada e o pool da pesquisa pode trazer a mesma matéria
    // crua (utm_*, barra final). O match exato do 1h falha, o grupo se
    // forma aqui e o vencedor costuma ser o item do researcher. Sem herdar o
    // pedido de posição e o `reserved_from`, o aviso `editor-destaque-request`
    // do gate 4 nunca dispara. Pedido já presente no vencedor vence.
    // #13510: os dois campos vêm do MESMO doador (o par é uma unidade) e só
    // quando o vencedor não tem nenhum dos dois — senão o pedido de um
    // doador se misturaria com o `reserved_from` de outro.
    if (!winner.editor_destaque_request && !winner.reserved_from) {
      const donor = sorted.find((a) => a.editor_destaque_request || a.reserved_from);
      if (donor) {
        if (donor.editor_destaque_request) winner.editor_destaque_request = donor.editor_destaque_request;
        if (donor.reserved_from) winner.reserved_from = donor.reserved_from;
      }
    }
    // #9365: a mesma URL canônica chega crua da pesquisa e canonicalizada da
    // captura de newsletter (e/ou do forward do editor) — as menções em
    // newsletter de todos os membros vão pro vencedor, senão o bônus de
    // score some justo quando o item foi achado por mais de um caminho.
    const mentions = unionNewsletterMentions(
      ...sorted.map((a) => (a as { newsletter_mentions?: unknown }).newsletter_mentions),
    );
    if (mentions.length > 0) {
      (winner as { newsletter_mentions?: string[] }).newsletter_mentions = mentions;
    }
    afterUrlDedup.push(winner);
    for (let i = 1; i < sorted.length; i++) {
      pushRemoved(removed, sorted[i], `url-duplicado na lista (mantido: ${winner.url})`);
    }
  }

  // Sub-pass 2b (#3920): cluster same-story articles por similaridade de título.
  // Antes: os "perdedores" title-similares eram DESCARTADOS (removed[]) e só o
  // vencedor sobrevivia. Agora: cada cluster de ≥2 vira UM artigo canônico (o
  // MAIS COMPLETO — ver pickCanonical/compareCompleteness) com os demais
  // preservados em `cluster_sources[]`. Isso alimenta o bloco "Aprofunde:", o
  // bônus de cobertura e o dedup de edições futuras.
  //
  // Clustering greedy single-linkage: um artigo entra num cluster existente se
  // for title-similar (>= titleThreshold) a QUALQUER membro. Cobre o mesmo
  // universo de pares que o dedup pairwise antigo, sem perda de artigos (só
  // dobra em vez de deletar). Títulos placeholder "(inbox)" nunca clusterizam
  // por título (#482) — dedup real deles já foi por URL na sub-pass 2a.
  //
  // #4102 (revisado, finding 3 do self-review): título ainda PLACEHOLDER
  // (`(inbox)`, `(newsletter:{sender})`, etc — ver
  // `isPlaceholderHighlightTitle`) nunca clusteriza por título — mesmo motivo
  // estrutural do "(inbox)" original, mas agora a checagem é por CONTEÚDO do
  // título atual, não pela flag `newsletter_extracted`. `enrich-inbox-
  // articles.ts` roda ANTES do dedup e resolve title/summary reais quando o
  // fetch de og:title funciona, mas nunca remove a flag do artigo — checar só
  // a flag excluía do clustering PERMANENTEMENTE todo item newsletter_
  // extracted, mesmo já enriquecido com título real, perdendo pra sempre o
  // bônus de cobertura e o bloco "Aprofunde:" cruzado (não só no caso de falha
  // de enrichment, que é o cenário real do incidente 260727 — item do Y
  // Combinator ganhou cluster_sources apontando pra Fallout da Bethesda,
  // livros na Amazon, um tweet pessoal, porque o título sintético idêntico
  // `(newsletter:{sender})` dava titleSimilarity = 1.0 entre links sem relação
  // alguma, só a mesma origem/e-mail). Com a checagem por conteúdo: título
  // ainda placeholder (enrichment falhou ou não rodou) → isolado, igual antes;
  // título já enriquecido (real) → participa do clustering normalmente. A
  // checagem é bidirecional (também no membro do cluster já formado) para
  // nunca aceitar um título placeholder como âncora de outro artigo.
  const clusters: Article[][] = [];
  for (const art of afterUrlDedup) {
    const artTitle = art.title;
    // `!artTitle ||` é redundante em runtime (isPlaceholderHighlightTitle já
    // trata undefined/vazio como placeholder) mas necessário pro TS estreitar
    // artTitle pra `string` no restante do loop (a função não é um type guard).
    // #10929: stub ambíguo ("Found") também fica fora — ver `isNonDescriptiveTitle`.
    if (!artTitle || isNonDescriptiveTitle(artTitle)) {
      clusters.push([art]);
      continue;
    }
    let placed = false;
    for (const cluster of clusters) {
      for (const member of cluster) {
        const memberTitle = member.title;
        if (!memberTitle || isNonDescriptiveTitle(memberTitle)) continue;
        if (titleSimilarity(copyComparisonTitle(artTitle, art.source, art.url), copyComparisonTitle(memberTitle, member.source, member.url)) >= titleThreshold || sameContentCopy(art, member)) {
          cluster.push(art);
          placed = true;
          break;
        }
      }
      if (placed) break;
    }
    if (!placed) clusters.push([art]);
  }

  let foldedClusters = 0;
  for (const cluster of clusters) {
    if (cluster.length === 1) {
      kept.push(cluster[0]);
      continue;
    }
    const { canonical, others } = foldCluster(cluster as ClusterArticle[]);
    kept.push(canonical as Article);
    foldedClusters++;
    for (const loser of others) {
      pushRemoved(
        removed,
        loser as Article,
        `cluster same-story (#3920): dobrado em "${canonical.title ?? ""}" ` +
          `(${canonical.url}) como cluster_source`,
      );
    }
  }
  if (foldedClusters > 0) {
    console.error(
      `dedup Pass-2b (#3920): ${foldedClusters} cluster(s) same-story dobrado(s) — ` +
        `perdedores preservados como cluster_sources[] no vencedor mais completo`,
    );
  }

  // ---- Pass 3: same-story survivor inheritance p/ remoções órfãs (#4193) --
  // Pass 2a (URL idêntica) e Pass 2b (title-similarity >= titleThreshold, via
  // foldCluster) acima já cobrem inheritance quando o dedup detecta a
  // duplicata pelos próprios mecanismos. Mas no incidente real (260728) as
  // duas cópias da MESMA história (ZDNet do editor + VentureBeat do crawler)
  // não colidiram em NENHUM desses passes — seguiram caminhos separados (a do
  // editor foi removida pelo Pass-1d antes do #4192; a do VentureBeat
  // sobreviveu sem qualquer interação com ela). Este pass roda por último,
  // sobre o resultado final de `kept`/`removed`, e tenta "resgatar" a
  // proveniência do editor pra qualquer sobrevivente que pareça cobrir a
  // MESMA história de uma submissão removida.
  //
  // Heurística deliberadamente mais permissiva que o subject-dedup padrão
  // (Pass 1c usa Jaccard >= 0.55-0.6 contra past editions): títulos da MESMA
  // história em veículos diferentes podem ter overlap lexical baixo (o par
  // real ZDNet×VentureBeat tem Jaccard ~0.31). Pra conter falso-positivo,
  // exige tanto um piso de Jaccard quanto uma contagem MÍNIMA ABSOLUTA de
  // tokens compartilhados — títulos de eventos genuinamente diferentes
  // raramente compartilham 3+ palavras não-triviais. Ainda é heurística: o
  // resultado nunca é silencioso — `editor_submitted_url` fica no artigo pra
  // o editor conferir/reverter no gate se o match for espúrio.
  const SAME_STORY_JACCARD_THRESHOLD = 0.28;
  const SAME_STORY_MIN_SHARED_TOKENS = 3;
  let sameStoryRescued = 0;
  const editorRemovedForRescue = removed.filter(
    (r) =>
      r.editor_submitted &&
      !r.dedup_note.startsWith("cluster same-story") &&
      !r.dedup_note.startsWith("url-duplicado na lista"),
  );
  for (const removedEntry of editorRemovedForRescue) {
    const removedArticle = articles.find((a) => a.url === removedEntry.url);
    if (!removedArticle?.title) continue;
    const removedTokens = tokenizeForJaccard(removedArticle.title);
    if (removedTokens.size === 0) continue;
    let best: { article: Article; sim: number } | null = null;
    for (const survivor of kept) {
      if (survivor.flag === "editor_submitted") continue; // já tem proveniência
      if (!survivor.title) continue;
      const survivorTokens = tokenizeForJaccard(survivor.title);
      if (survivorTokens.size === 0) continue;
      let shared = 0;
      for (const t of removedTokens) if (survivorTokens.has(t)) shared++;
      if (shared < SAME_STORY_MIN_SHARED_TOKENS) continue;
      const sim = jaccardSimilarity(removedTokens, survivorTokens);
      if (sim < SAME_STORY_JACCARD_THRESHOLD) continue;
      if (!best || sim > best.sim) best = { article: survivor, sim };
    }
    if (best) {
      best.article.flag = "editor_submitted";
      best.article.editor_submitted_url = removedArticle.url;
      sameStoryRescued++;
    }
  }
  if (sameStoryRescued > 0) {
    console.error(
      `dedup Pass-3 (#4193): ${sameStoryRescued} sobrevivente(s) herdaram editor_submitted de submissão removida em pass separado (same-story cross-pass)`,
    );
  }

  // #4192: o que precisa aparecer no gate — submissão do editor removida por
  // QUALQUER pass e que NENHUM sobrevivente resgatou (Pass 2a/2b acima ou o
  // Pass 3 logo acima). Consumido pelo orchestrator no gate da Etapa 1.
  const rescuedUrls = new Set(
    kept
      .filter((a) => typeof a.editor_submitted_url === "string")
      .map((a) => a.editor_submitted_url as string),
  );
  const editorSubmittedLost = removed.filter(
    (r) => r.editor_submitted && !rescuedUrls.has(r.url),
  );
  if (editorSubmittedLost.length > 0) {
    console.error(
      `dedup: ${editorSubmittedLost.length} submissão(ões) do editor removida(s) sem sobrevivente same-story — aparece no gate (#4192)`,
    );
  }

  return { kept, removed, editorSubmittedLost };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

async function main() {
  // #926: usar parser compartilhado em vez de reinventar.
  const args = parseCliArgs(process.argv.slice(2)).values;

  const articlesPath = args["articles"];
  // #1887: `--past-editions` explícito ausente = wiring error (fail loud);
  // default ausente = bootstrap (histórico vazio).
  const pastEditionsExplicit = args["past-editions"] !== undefined;
  const pastEditionsPath = args["past-editions"] ?? "data/past-editions.md";
  const window = parseInt(args["window"] ?? String(DEFAULT_PAST_WINDOW), 10);
  // #9955: janela (dias) do bloqueio de URL repetida.
  const urlWindowDays = parseInt(args["url-window-days"] ?? String(DEDUP_URL_WINDOW_DAYS), 10);
  if (!Number.isInteger(urlWindowDays) || urlWindowDays < 1) {
    console.error(`dedup: --url-window-days inválido: "${args["url-window-days"]}" (esperado inteiro >= 1)`);
    process.exit(1);
  }
  const titleThreshold = parseFloat(args["title-threshold"] ?? String(CONFIG.dedup.titleThreshold));
  const outPath = args["out"];
  // #3311: override SÓ pra isolamento de teste — repassado ao logEvent de
  // auditoria abaixo. Sem essa flag, logEvent cai no default process.cwd()
  // — inofensivo em produção (roda da raiz do repo), mas testes que spawnam
  // este CLI via subprocess sem isolar cwd (test/dedup-input-shape.test.ts)
  // gravavam entries fabricadas direto em data/run-log.jsonl REAL do
  // worktree a cada test run. Mesmo padrão de --log-root-dir em
  // resolve-edition-url.ts (#3310).
  const logRootDir = args["log-root-dir"];

  if (!articlesPath) {
    console.error("Uso: dedup.ts --articles <articles.json> [--past-editions <path>] [--editions-dir data/editions] [--current-edition AAMMDD (obrigatório se --out/--articles não estiverem em editions/AAMMDD/)] [--window 3] [--url-window-days 30] [--title-threshold 0.85] [--title-vs-past-threshold 0.70] [--subject-vs-past-threshold 0.60] [--out <out.json>]");
    process.exit(1);
  }

  // #1856: exclui a edição corrente do subject-dedup pra não deduplicar contra o
  // próprio 01-approved.json (self-match quebrava idempotência: re-run/resume
  // removia os próprios destaques). Deriva do --out/--articles quando o caller
  // não passa --current-edition explícito.
  // #8666: `--current-edition` inválido falha alto — com ele errado o sinal (C)
  // do event-dedup sairia desligado (ou com distâncias erradas) em silêncio.
  if (args["current-edition"] !== undefined && !isValidEditionDir(args["current-edition"])) {
    console.error(`dedup: --current-edition inválido: "${args["current-edition"]}" (esperado AAMMDD de data real)`);
    process.exit(1);
  }
  const currentAammdd =
    args["current-edition"] ?? deriveCurrentEdition(outPath, articlesPath);
  // #13546: sem edição corrente (flag ausente e nenhum path em
  // `editions/{AAMMDD}/`), a janela de URLs cai em "seção mais recente + 1 dia"
  // e inclui a própria edição quando ela já está em past-editions.md — todo
  // item do pool sai como repetido. Recusar em vez de devolver o falso positivo.
  // Roda antes do pre-pass de títulos (#485), que faz fetch de rede.
  if (!currentAammdd) {
    console.error(
      "dedup: edição corrente desconhecida (#13546) — passe --current-edition AAMMDD " +
      "(ou --out/--articles dentro de data/editions/{AAMMDD}/). Sem ela, a própria " +
      "edição entra no histórico e todo item sai como repetido.",
    );
    process.exit(1);
  }
  if (!args["current-edition"]) {
    console.error(`[dedup] edição corrente derivada do path: ${currentAammdd} (excluída do subject-dedup #1856)`);
  }

  // #1268: aceitar array raw OU objeto wrapped `{articles, expanded?, warnings?}`
  // (output do expand-inbox-aggregators.ts e propagado por enrich-inbox-articles.ts).
  // Sem este guard, dedup crashava com "articles.filter is not a function" — erro
  // confuso quando o caller passa output direto de expand-inbox sem unwrap.
  const parsedInput = JSON.parse(readFileSync(articlesPath, "utf8"));
  const articles: Article[] = Array.isArray(parsedInput)
    ? parsedInput
    : Array.isArray(parsedInput?.articles)
      ? parsedInput.articles
      : (() => {
          console.error(
            `dedup: input ${articlesPath} não é array nem tem campo 'articles[]' — ` +
            `shape inesperado. Keys: ${Object.keys(parsedInput || {}).join(',') || '<none>'}`,
          );
          process.exit(1);
        })();

  // Pre-pass (#485): resolve placeholder titles for inbox articles before dedup
  // so "(inbox)" doesn't cause false-positive title similarity matches.
  const inboxCount = articles.filter((a) => needsTitleResolution(a.title)).length;
  if (inboxCount > 0) {
    console.error(`dedup pre-pass: ${inboxCount} artigo(s) com título placeholder — resolvendo títulos reais...`);
    const { resolved, failed } = await resolveInboxTitles(articles);
    console.error(`dedup pre-pass: ${resolved} título(s) resolvido(s), ${failed} falha(s) (mantidos com placeholder)`);
  }

  // #1847: past-editions.md mora em data/ (gitignored, regenerado no Stage 0) —
  // pode estar AUSENTE num clone fresco / CI antes do primeiro refresh-dedup.
  // Tratar ausência como histórico vazio (mesma semântica do guard #672 abaixo),
  // não crashar com ENOENT. finalize-stage1.ts já fazia esse existsSync-guard.
  const pastMd = readPastEditionsMd(pastEditionsPath, { required: pastEditionsExplicit });
  // #9955: bloqueio de URL repetida é por DIAS (DEDUP_URL_WINDOW_DAYS, ~30)
  // antes da edição corrente, não pelas `window` edições — os sinais fuzzy
  // abaixo (título, tema, entidade) seguem em `window`.
  const pastUrls = extractPastUrlsWithinDays(pastMd, urlWindowDays, currentAammdd);
  const pastTitles = extractPastTitles(pastMd, window); // #231 defense-in-depth

  // #672/#1847: guard contra past-editions.md vazio OU ausente (ex: Beehiiv
  // offline em Stage 0d, ou clone fresco sem o arquivo gerado ainda).
  if (pastUrls.size === 0 && pastTitles.length === 0) {
    console.error(
      `WARN [dedup]: past-editions.md sem seções YYYY-MM-DD — histórico vazio. ` +
      `Dedup contra edições anteriores não funcionou. Verificar se scripts/refresh-dedup.ts completou.`,
    );
  }

  const titleVsPastThreshold = parseFloat(args["title-vs-past-threshold"] ?? String(CONFIG.dedup.titleVsPastThreshold));

  // #897: também extrair títulos individuais de artigos de edições passadas
  // pra subject-level dedup. Default: data/editions/ + window edições recentes.
  const editionsDir = args["editions-dir"] ?? "data/editions";
  const subjectVsPastThreshold = parseFloat(
    args["subject-vs-past-threshold"] ?? "0.6",
  );
  // #1331: threshold mais permissivo quando candidato e past compartilham
  // entidades nomeadas. Default 0.55 — entre 0.5 (muito agressivo, false
  // positives em vocabulário coincidente) e 0.6 (baseline).
  const subjectVsPastThresholdLowered = parseFloat(
    args["subject-vs-past-threshold-lowered"] ?? "0.55",
  );
  // #13846: só títulos de itens efetivamente publicados — candidato aprovado e
  // não publicado (01-approved.json) não pode barrar a história. #13866: o
  // filtro é POR EDIÇÃO — edição ausente do past-editions.md mantém o approved
  // inteiro (com o conjunto global, ela perdia todos os títulos).
  const publishedUrls = extractPastUrlsByEdition(pastMd);
  const pastArticleTitles = extractPastEditionArticleTitles(
    editionsDir,
    window,
    currentAammdd,
    publishedUrls,
  );
  if (pastArticleTitles.length > 0) {
    console.error(
      `dedup: ${pastArticleTitles.length} título(s) de artigos de edições anteriores carregado(s) (#897 subject-dedup)`,
    );
  }

  // #10641: título real por URL nos pools recentes — substituto de comparação
  // pra artigo que chegou com título placeholder (enrichment falhou).
  const pastArticleTitleByUrl = extractPastEditionArticleTitleByUrl(editionsDir, window, currentAammdd);
  // #16030: resumo dos mesmos itens publicados, para o sinal entidade + valor.
  const pastArticleSummaries = extractPastEditionArticleSummaries(editionsDir, window, currentAammdd, publishedUrls);

  // #1068: extrair URLs que foram destaques (highlights) em edições passadas.
  // Dedup usa pra permitir promoção secondary→destaque (URL em past mas não
  // como destaque → permite na edição corrente como destaque).
  // #9955: mesma janela em dias do bloqueio de URL (com a edição corrente
  // conhecida; sem ela, cai nas `window` edições mais recentes).
  const pastDestaqueUrls = extractPastDestaqueUrls(
    editionsDir,
    window,
    currentAammdd,
    urlWindowDays,
  );
  if (pastDestaqueUrls.size > 0) {
    console.error(
      `dedup: ${pastDestaqueUrls.size} URL(s) de destaques passados carregados (#1068)`,
    );
  }

  // #12193: URLs da janela publicadas só em seção não-destaque (prova pelas
  // pastas locais de cada edição) — podem voltar como destaque.
  const destaqueUpgradeEligible = extractDestaqueUpgradeEligibleUrls(
    pastMd,
    editionsDir,
    urlWindowDays,
    currentAammdd,
  );
  if (destaqueUpgradeEligible.size > 0) {
    console.error(
      `dedup: ${destaqueUpgradeEligible.size} URL(s) da janela publicada(s) só fora dos destaques — promovíveis a destaque (#12193)`,
    );
  }

  // #15183: URLs publicadas antes da janela de URL, em todo o histórico
  // (past-editions.md é truncado em 35 edições; as pastas locais vão além).
  const publishedBeforeWindow = extractPublishedUrlsBeforeWindow(
    pastMd,
    editionsDir,
    urlWindowDays,
    currentAammdd,
  );
  // #15183 (decisão do editor, 261210c: "todo o histórico publicado"): as
  // edições anteriores às pastas locais (2025 até 260416) só existem no
  // arquivo Beehiiv. Ver lib/beehiiv-archive-urls.ts — só o dedup do Stage 1
  // consome (candidato a notícia nunca casa com link de rodapé arquivado).
  const beehiivPostsDir =
    args["beehiiv-posts-dir"] ?? resolve(editionsDir, "..", "beehiiv-cache", "posts");
  const archiveUrls = extractBeehiivArchiveUrlsBeforeWindow(beehiivPostsDir, urlWindowDays, currentAammdd);
  let archiveOnly = 0;
  for (const [url, aammdd] of archiveUrls) {
    if (publishedBeforeWindow.has(url)) continue;
    publishedBeforeWindow.set(url, aammdd);
    archiveOnly++;
  }
  console.error(
    `dedup: ${publishedBeforeWindow.size} URL(s) publicada(s) antes da janela de ${urlWindowDays} dias carregada(s) (#15183; ${archiveOnly} só do arquivo Beehiiv em ${beehiivPostsDir})`,
  );

  // #15260: lançamentos publicados pelo link oficial, em todo o past-editions.md.
  const pastOfficialLaunches = extractPastOfficialLaunches(pastMd, currentAammdd);
  console.error(
    `dedup: ${pastOfficialLaunches.length} lançamento(s) oficial(is) publicado(s) carregado(s) para o Pass-1g (#15260)`,
  );

  // #1475: extrair entidades dos "Temas cobertos:" das edições recentes.
  const pastThemes = extractPastThemeEntities(pastMd, window);
  if (pastThemes.size > 0) {
    console.error(
      `dedup: ${pastThemes.size} entidade(s) de tema carregadas (#1475 theme-dedup)`,
    );
  }
  // #9646: fato (manchete + D1) de cada entidade — Pass-1d exige termo em comum.
  // Janela de destaques folgada (2x) pra cobrir edição sem pasta local na
  // contagem de `recentEditionDirs`; sem D1 local, o fato é só a manchete.
  const pastThemeFacts = extractPastThemeFacts(
    pastMd,
    window,
    extractPastDestaqueTitles(editionsDir, window * 2, currentAammdd),
  );

  // #1492: extrair highlights (título + URL) das edições recentes para
  // entity-based dedup. Detecta cobertura duplicada do mesmo evento quando
  // URLs e títulos diferem mas entidades (empresa+número) coincidem.
  const pastHighlightsData = extractPastHighlights(pastMd, window);
  if (pastHighlightsData.length > 0) {
    console.error(
      `dedup: ${pastHighlightsData.length} highlight(s) de edições anteriores carregados (#1492 entity-dedup)`,
    );
  }

  // #9360: itens cortados pelo editor no Stage 4 da mesma janela de edições.
  const editorRejected = extractEditorRejectedItems(editionsDir, window, currentAammdd);
  if (editorRejected.length > 0) {
    console.error(
      `dedup: ${editorRejected.length} item(ns) cortado(s) pelo editor em edições recentes carregado(s) (#9360)`,
    );
  }

  // #8666: distância (dias úteis seg–sex, #9565) de cada título passado até a
  // edição corrente — habilita o sinal (C) do Pass-1f (invasão/vazamento nas
  // 2 edições anteriores; sexta → segunda conta 1).
  const pastEventDistanceDays = minDistanceByTitle(
    [
      ...extractPastTitlesWithEdition(pastMd, window),
      ...extractPastEditionArticleTitlesWithEdition(editionsDir, window, currentAammdd, publishedUrls),
    ],
    currentAammdd,
  );
  // #8666: observabilidade do sinal (C) — desligado em silêncio era o risco.
  // (Edição corrente desconhecida já recusou acima, #13546.)
  if (pastEventDistanceDays.size === 0 && (pastTitles.length > 0 || pastArticleTitles.length > 0)) {
    console.error(
      `dedup: #8666 mapa de distâncias vazio apesar de ${pastTitles.length + pastArticleTitles.length} título(s) passado(s) — sinal (C) sem efeito (edição corrente ${currentAammdd})`,
    );
  } else {
    const near = [...pastEventDistanceDays.values()].filter((d) => d <= STRONG_CONCEPT_MAX_DISTANCE_DAYS).length;
    console.error(`dedup: #8666 ${near} título(s) passado(s) a ≤${STRONG_CONCEPT_MAX_DISTANCE_DAYS} dias úteis habilitam o sinal (C)`);
  }

  const result = dedup(
    articles,
    pastUrls,
    titleThreshold,
    pastTitles,
    titleVsPastThreshold,
    pastArticleTitles,
    subjectVsPastThreshold,
    pastDestaqueUrls,
    subjectVsPastThresholdLowered,
    pastThemes,
    pastHighlightsData,
    editorRejected,
    pastEventDistanceDays,
    pastThemeFacts,
    pastArticleTitleByUrl,
    extractPastItemTitles(pastMd, window, currentAammdd),
    destaqueUpgradeEligible,
    publishedBeforeWindow,
    pastOfficialLaunches,
    currentAammdd,
    pastArticleSummaries,
  );

  // #13883: o candidato a upgrade (#12193) leva onde já saiu — edição e
  // seção — para o gate 1, o writer-destaque e o invariante do gate 4.
  const marked = result.kept.filter((a) => typeof a[DESTAQUE_ONLY_FIELD] === "string");
  if (marked.length > 0) {
    const origins = extractPastPublicationsWithinDays(
      marked.map((a) => a.url),
      pastMd,
      editionsDir,
      urlWindowDays,
      currentAammdd,
      dedupUrlKey,
    );
    const n = attachDestaqueOnlyOrigins(marked, origins, dedupUrlKey);
    console.error(`dedup (#13883): ${n}/${marked.length} candidata(s) a upgrade com edição/seção de origem gravada(s)`);
  }

  console.error(
    `dedup: ${articles.length} input → ${result.kept.length} kept, ${result.removed.length} removed (window=${window} edições, url-window=${urlWindowDays} dias, threshold=${titleThreshold}, title-vs-past=${titleVsPastThreshold}, subject-vs-past=${subjectVsPastThreshold}, subject-vs-past-lowered=${subjectVsPastThresholdLowered})`
  );

  const removed = result.removed.length;
  const kept = result.kept.length;
  logEvent({
    edition: null,
    stage: 1,
    agent: "dedup.ts",
    level: "info",
    message: `dedup: ${removed} artigos removidos por similaridade, ${kept} mantidos`,
    details: { removed, kept },
  }, logRootDir);

  // #4192: submissão do editor removida por qualquer regra de dedup, sem
  // sobrevivente same-story que tenha herdado a proveniência (#4193) —
  // precisa aparecer no gate da Etapa 1. `result.editorSubmittedLost` já vai
  // no JSON de saída (`--out`); aqui só emitimos o aviso no formato que o
  // orchestrator repassa ao editor + registramos em run-log pra auditoria.
  if (result.editorSubmittedLost.length > 0) {
    const n = result.editorSubmittedLost.length;
    for (const entry of result.editorSubmittedLost) {
      console.error(
        `⚠️ ${n} submissão(ões) sua(s) removida(s) pelo dedup: ${entry.title ?? entry.url} — motivo: ${entry.dedup_note}`,
      );
    }
    logEvent({
      edition: null,
      stage: 1,
      agent: "dedup.ts",
      level: "warn",
      message: `dedup: ${result.editorSubmittedLost.length} submissão(ões) do editor removida(s) sem resgate same-story (#4192)`,
      details: { editorSubmittedLost: result.editorSubmittedLost },
    }, logRootDir);
  }

  const json = JSON.stringify(result, null, 2);
  if (outPath) {
    writeFileSync(outPath, json, "utf8");
    console.error(`Wrote to ${outPath}`);
  } else {
    process.stdout.write(json);
  }
}

if (isMainModule(import.meta.url)) {
  runMain(main);
}

