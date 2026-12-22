/**
 * apply-stage2-caps.ts (#358, #907, #1240, #1629)
 *
 * Helper puro pra aplicar os caps editoriais de Stage 2 no `01-approved.json`
 * antes de passar pro writer agent. Caps atualizados pra refletir buckets
 * pós-#1629 (radar substituiu pesquisa + noticias):
 *
 *   | Bucket          | Cap                                              |
 *   |-----------------|--------------------------------------------------|
 *   | Destaques       | sem corte (sempre 3 após gate Stage 1)           |
 *   | Lançamentos     | ≤ 5                                              |
 *   | Radar           | max(5, 12 − destaques − lançamentos_final)       |
 *
 * Antes (#358 original): lancamento ≤5 + pesquisa ≤3 + outras notícias
 * max(2, 12-d-l-p). Após #1629 a soma efetiva é mantida: lancamento ≤5 +
 * radar ≤ 5 = ~10 + 3 destaques = 13 worst case, batendo o alvo de ~12.
 *
 * O orchestrator-stage-2.md documentava os caps como spec, mas nem
 * orchestrator nem writer tinham enforcement. Editor (Pixel) detectou em
 * 260507: writer publicou 9 itens de Outras Notícias quando cap esperado
 * era 4. Esse helper agora é chamado antes do dispatch do writer + lint
 * pós-writer valida que o output respeitou.
 *
 * #1240 (2026-05-14): além de aplicar caps, agora REMOVE URLs de
 * `highlights[]` dos buckets antes de truncar. Sem isso, um artigo
 * promovido a destaque (ex: Claude for Small Business como D2) também
 * aparecia em LANÇAMENTOS — o leitor via o mesmo artigo 2× na edição.
 * Slot liberado é preenchido pelo próximo de score mais alto no bucket.
 */

import { curatePool, isEditorPinned } from "./pool-quality.ts";
import type { PublishedDestaque } from "./same-fact-demotion.ts";
import { canonicalize } from "./url-utils.ts";
import { isPaywall } from "./paywalls.ts"; // #12537
import { isPaidHighlightArticle } from "./diaria/paywall-section-policy.ts"; // #12537
import { dropMirrorClusterSources, type ClusterSource } from "./cluster-sources.ts";
import { selectDomainExcess, editorialDomain, DEFAULT_MAX_PER_DOMAIN, type DomainLimitCandidate } from "./domain-diversity.ts";
import { selectUseMelhorSplit, rootDomain, classifyAudienceClass } from "./use-melhor-curation.ts";

export interface StageArticle {
  url?: string;
  title?: string;
  score?: number;
  [key: string]: unknown;
}

/**
 * Highlight no Stage 2 (#1445) — pode vir em 2 shapes:
 *
 * 1. **Nested** (produção, output do scorer):
 *    `{ rank, score, bucket, reason, article: { url, title, ... } }`
 *
 * 2. **Flat** (testes legacy, fixtures pre-scorer e edge cases):
 *    `{ url, title, score, ... }` opcionalmente com `{ rank, reason, bucket }`.
 *
 * O helper `highlightUrl()` abstrai a leitura. Antes do #1445, o código fazia
 * cast `as { url?: unknown; article?: { url?: unknown } }` pra evitar mismatch
 * — agora o tipo declara ambos os formatos como possíveis e o helper é
 * type-safe.
 */
export interface ScoredHighlight {
  rank?: number;
  score?: number;
  bucket?: string;
  reason?: string;
  /** Nested shape (scorer output): article carrega url e metadata. */
  article?: StageArticle;
  /** Flat shape (legacy/tests): url no topo. */
  url?: string;
  title?: string;
  [key: string]: unknown;
}

/**
 * Runner-up no Stage 2 (#1445). Schema similar a ScoredHighlight mas sem
 * `rank` obrigatório (runners-up são scored mas não ranqueados oficialmente).
 */
export interface ScoredRunnerUp {
  score?: number;
  reason?: string;
  bucket?: string;
  article?: StageArticle;
  url?: string;
  title?: string;
  [key: string]: unknown;
}

/**
 * Pure (#1445): lê a URL de um highlight ou runner-up, abstraindo o shape.
 * Prefere `article.url` (nested, formato canônico do scorer); fallback pra
 * `url` no topo (flat, formato legado).
 */
export function highlightUrl(h: ScoredHighlight | ScoredRunnerUp): string | undefined {
  if (h.article && typeof h.article.url === "string") return h.article.url;
  if (typeof h.url === "string") return h.url;
  return undefined;
}

export interface ApprovedJson {
  highlights?: ScoredHighlight[];
  runners_up?: ScoredRunnerUp[];
  lancamento?: StageArticle[];
  // #1629: buckets renomeados (pesquisa+noticias→radar, tutorial→use_melhor)
  radar?: StageArticle[];
  use_melhor?: StageArticle[];
  video?: StageArticle[];
  coverage?: unknown;
  [key: string]: unknown;
}

/**
 * Caps fixos definidos em #358 / #1629. Radar é função.
 */
export const STAGE_2_CAP_LANCAMENTOS = 5;
export const STAGE_2_TARGET_TOTAL = 12;
export const STAGE_2_MIN_RADAR = 5;
/**
 * VÍDEOS: máximo 2 por edição (#1693, editorial-rules.md:100). Cap fixo e
 * independente do alvo de 12 (VÍDEOS é seção opcional fora da soma
 * destaques+lançamentos+radar).
 */
export const STAGE_2_CAP_VIDEO = 2;

/**
 * USE MELHOR: mínimo 2 itens RENDERIZADOS por edição (#1855). Decisão editorial
 * 260605 — a seção é recorrente e some quando o bucket fica curto. Se após a
 * seleção o `use_melhor` tiver < 2, promovemos runners-up JÁ categorizados como
 * `use_melhor` (tutoriais de verdade — nunca padding com notícia/análise, ver
 * editorial-rules.md:146). Se o pool genuinamente não tiver 2, `shortfall > 0`
 * sinaliza warn loud no gate (não inventar item).
 */
export const STAGE_2_MIN_USE_MELHOR = 2;

/**
 * USE MELHOR: máximo 4 itens renderizados por edição (#2313). Sem cap, todos
 * os candidatos passam para o writer — 260616 saiu com 7 itens, 0 casual.
 * Editorial-rules §Use melhor #1798: padrão é ~4 itens (2 casual + 2 dev-beginner).
 */
export const STAGE_2_MAX_USE_MELHOR = 4;

/**
 * Teto GLOBAL de conteúdos da edição (#9785, decisão do editor no briefing
 * overnight 261007): o rascunho que chega ao Gate 4 tem no máximo 13
 * conteúdos — destaques + USE MELHOR + LANÇAMENTOS + RADAR (+ VÍDEOS, que
 * também é item editorial com link e já entra em `countSelectedItems`/
 * `outrosCount`). Boxes, É IA?, erro intencional, sorteio e rodapé não contam.
 *
 * Corte por SCORE, SEM cota por seção: destaques nunca saem (2–3, #3369, e o
 * destaque de impacto negativo #3916 mora neles); o resto disputa as vagas
 * restantes só pelo score. Os pisos por seção (RADAR ≥5, USE MELHOR ≥2) seguem
 * valendo como PREENCHIMENTO antes do corte, mas não protegem item do corte
 * global — "sem cota por seção" foi a escolha explícita. Cortar só remove, então
 * domínio ≤2 (#5735) e LANÇAMENTOS só oficial (#160) continuam satisfeitos.
 *
 * Itens pinados pelo editor (`flag: "editor_submitted"`, `flag`/`source`
 * começando com "editor") nunca são cortados — contam no teto, mas o editor os
 * pediu explicitamente. Se só eles já estouram, o teto fica excedido e o
 * invariante `max-content-items` (Stage 4) acusa antes do gate.
 */
export const MAX_EDITION_CONTENT_ITEMS = 13;

/**
 * Cap pra Radar dado contagem dos outros buckets já capados (#1629).
 *
 *   max(5, 12 - destaques - lançamentos)
 *
 * Antes da fusão (#1629), Pesquisas tinha cap 3 e Outras Notícias tinha
 * max(2, 12-d-l-p). Soma equivalente após fusão dá 5 mínimo.
 *
 * Exemplos:
 *   - dest=3, lanç=5 → max(5, 4) = 5
 *   - dest=3, lanç=2 → max(5, 7) = 7
 *   - dest=3, lanç=0 → max(5, 9) = 9
 */
export function capRadar(
  destaques: number,
  lancamentos: number,
): number {
  return Math.max(
    STAGE_2_MIN_RADAR,
    STAGE_2_TARGET_TOTAL - destaques - lancamentos,
  );
}

export interface DomainLimitRemoval {
  bucket: "lancamento" | "radar" | "use_melhor" | "video";
  url: string;
  title?: string;
  score?: number;
  domain: string;
  reason: string;
}

export interface GlobalCapRemoval {
  bucket: DomainLimitRemoval["bucket"];
  url: string;
  title?: string;
  score?: number;
}

export interface GlobalCapReport {
  /** Teto aplicado (MAX_EDITION_CONTENT_ITEMS). */
  max: number;
  /** Total de conteúdos (destaques + seções) antes do corte global. */
  before: number;
  /** Total depois do corte. > max só quando itens pinados pelo editor estouram sozinhos. */
  after: number;
  /** Itens cortados pelo teto, em ordem de score crescente de corte. */
  removed: GlobalCapRemoval[];
  /** Quantos itens pinados pelo editor foram preservados apesar do teto. */
  editor_pinned: number;
}

/**
 * #14916: motivo de cada item do pool aprovado no gate 1 que o Stage 2 tirou
 * da edição. Vai pro sidecar `_internal/02-caps-removed.json` (CLI), que a
 * auditoria do intake lê como `removals` — sem isso o item saía do relatório
 * como "removido antes do pool; motivo não registrado".
 *
 *   radar-cap / lancamento-cap — corte do cap por seção (por score, #14916)
 *   use-melhor-cap             — cota 2+2 / máximo de USE MELHOR (#2339/#2313)
 *   domain-limit               — limite de URLs por domínio (#8593)
 *   global-cap                 — teto global de conteúdos (#9785)
 *   model-card / social-post / listicle / same-fact / same-story
 *                              — reserva da curadoria do pool (`pool_reserve`, #10794/#11116)
 */
export type CapRemovalReason =
  | "radar-cap"
  | "lancamento-cap"
  | "use-melhor-cap"
  | "domain-limit"
  | "global-cap"
  | string;

/** #14916: nome do sidecar gravado ao lado do `01-approved-capped.json`. */
export const CAPS_REMOVED_FILE = "02-caps-removed.json";

export interface CapRemoval {
  bucket: string;
  url: string;
  title?: string;
  score?: number;
  reason: CapRemovalReason;
  /** Detalhe legível (ex.: regra do domínio, URL que casou o mesmo fato). */
  detail?: string;
}

/**
 * #14916: escolhe os `n` itens de MAIOR score de `items` (estável: empate
 * mantém a ordem de entrada) e devolve-os na ORDEM ORIGINAL do bucket — mesma
 * convenção do teto global (#9785). Item sem `score` numérico conta como 0.
 * Pinado pelo editor sempre entra (ocupa vaga, nunca sai).
 *
 * Substitui o `slice(0, n)` posicional: o score do bônus de newsletter é
 * somado depois do ranking do gate e a lista não é reordenada (caso 261207,
 * Jensen Huang com score 116 na posição 19 e cap 5).
 */
export function selectTopByScore(items: StageArticle[], n: number): { kept: StageArticle[]; dropped: StageArticle[] } {
  if (items.length <= n) return { kept: [...items], dropped: [] };
  const scoreOf = (a: StageArticle) =>
    typeof a.score === "number" && Number.isFinite(a.score) ? a.score : 0;
  const ranked = items
    .map((item, idx) => ({ item, idx, pinned: isEditorPinned(item) }))
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || scoreOf(b.item) - scoreOf(a.item) || a.idx - b.idx);
  const keep = new Set<StageArticle>(ranked.slice(0, Math.max(0, n)).map((e) => e.item));
  for (const e of ranked) if (e.pinned) keep.add(e.item);
  return {
    kept: items.filter((a) => keep.has(a)),
    dropped: items.filter((a) => !keep.has(a)),
  };
}

export interface CapReport {
  /** #14916: todo item que saiu da edição no Stage 2, com o motivo. */
  removed_items: CapRemoval[];
  /** #9785: teto global de 13 conteúdos por score, sem cota por seção. */
  global_cap: GlobalCapReport;
  /** #8593: itens removidos das seções secundárias por excederem 2 URLs/domínio. */
  domain_limit: { max: number; removed: DomainLimitRemoval[]; warnings: string[] };
  before: { lancamento: number; radar: number };
  after: { lancamento: number; radar: number };
  caps: { lancamento: number; radar: number };
  truncated: { lancamento: number; radar: number };
  /** #1240: artigos removidos de cada bucket por já estarem em highlights[]. */
  removed_overlap: { lancamento: number; radar: number };
  /**
   * #1855: enforcement do mínimo de USE MELHOR.
   * #2313: enforcement do máximo de USE MELHOR.
   *   before          — quantos itens o bucket tinha antes (pré-dedup/promoção)
   *   removed_overlap  — itens removidos por já estarem em highlights[] (#1240)
   *   promoted         — runners-up `use_melhor` promovidos pra bater o mínimo
   *   after            — total final (após min promotion + max cap)
   *   truncated        — itens descartados pelo cap máximo (#2313)
   *   shortfall        — quantos AINDA faltam pro mínimo → warn loud no gate.
   *                      NOTE: shortfall > 0 has two distinct causes:
   *                        (a) truly empty pool — no runners-up with bucket=use_melhor exist
   *                        (b) domain-cap-limited — runners-up exist but are all from the same
   *                            rootDomain already represented in kept (seenDomains guard, #2353).
   *                      Both are correct behavior (the domain cap should hold), but the log
   *                      in promoteUseMelhorToMinimum distinguishes them for observability.
   *   composition      — contagem por classe na saída final (#2353 observability)
   *                      NOTE: the guard for 0-casual/0-beginner with ≥4 items lives in
   *                      review-use-melhor.ts (which sees the output at gate time). This field
   *                      surfaces the counts so the orchestrator log is not blind to composition.
   */
  use_melhor: {
    before: number;
    removed_overlap: number;
    promoted: number;
    after: number;
    truncated: number;
    shortfall: number;
    composition: { casual: number; dev_iniciante: number; dev_avancado: number };
  };
}

/**
 * Pure (#1855): garante o mínimo de itens em USE MELHOR promovendo runners-up
 * já categorizados como `use_melhor`. Não muta os inputs.
 *
 * Só promove items cujo `bucket === "use_melhor"` (tutoriais de verdade, já
 * validados pelo categorizer) — nunca completa a cota com item de outro bucket
 * (editorial-rules.md:146: "nunca completar a cota com newsletter/análise/
 * notícia só pra bater"). Dedup por URL canônica contra os itens já presentes
 * E contra highlights[] (evita render duplicado de um tutorial promovido a
 * destaque). Promove por score desc.
 *
 * Retorna `shortfall > 0` quando nem com os runners-up dá pra bater o mínimo —
 * o caller surfa warn no gate em vez de inventar item.
 *
 * NOTE: shortfall distinguishes two causes internally (see CapReport.use_melhor.shortfall).
 * When shortfall is caused by the rootDomain cap (all runners-up share the domain of an
 * existing kept item), the function logs a distinct message so the orchestrator can tell
 * "domain-cap-limited" from a true pool shortage.
 */
export function promoteUseMelhorToMinimum(
  current: StageArticle[] | undefined,
  runnersUp: ScoredRunnerUp[] | undefined,
  highlightUrlsCanon: Set<string>,
  min: number,
): { kept: StageArticle[]; promoted: number; shortfall: number } {
  const kept: StageArticle[] = [...(current ?? [])];
  const seen = new Set<string>();
  // #2353: also track rootDomains of current items so promotion respects the
  // same per-domain cap (=1) that finalize-stage1's dedupeUseMelhorBucket enforces.
  // Without this, a runner-up from amazon.com could be promoted even though the
  // bucket already has an amazon.com item that finalize-stage1 capped to 1.
  const seenDomains = new Set<string>();
  for (const a of kept) {
    const u = typeof a.url === "string" ? a.url : "";
    if (u) {
      seen.add(canonicalize(u));
      const rd = rootDomain(u);
      // Only track real multi-part domains (contains a dot); bare TLDs / single-segment
      // fixture hostnames (e.g. "ru", "h") are ignored to avoid false positives.
      if (rd && rd.includes(".")) seenDomains.add(rd);
    }
  }

  let promoted = 0;
  // #2353: track whether any candidates were skipped solely due to the rootDomain cap
  // so we can emit a distinguishing log if shortfall > 0 (domain-cap-limited vs truly empty pool).
  let skippedByDomainCap = 0;
  if (kept.length < min && runnersUp) {
    const candidates = runnersUp
      .filter((r) => r.bucket === "use_melhor")
      .sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
    for (const r of candidates) {
      if (kept.length >= min) break;
      const url = highlightUrl(r);
      if (!url) continue;
      const canon = canonicalize(url);
      if (seen.has(canon) || highlightUrlsCanon.has(canon)) continue;
      // #12537: link pago só entra em DESTAQUE (regra por seção); runner-up
      // pago nunca é promovido para USE MELHOR.
      if (isPaidHighlightArticle(r, { isPaywallUrl: isPaywall })) continue;
      // #2353: skip runner-up whose rootDomain is already represented in kept.
      // Mirrors the cap=1 in dedupeUseMelhorBucket so promotion doesn't re-add
      // a same-domain item that the bucket-level dedup just removed.
      // Guard: only apply the cap for real multi-part domains (contains a dot).
      // Single-segment "domains" (e.g. bare TLDs, fixture hostnames) are left uncapped
      // to avoid breaking test fixtures with fake URLs like https://ru/a.
      const rd = rootDomain(url);
      if (rd && rd.includes(".") && seenDomains.has(rd)) {
        skippedByDomainCap++;
        continue;
      }
      // Materializa o runner-up como StageArticle (nested article preferido,
      // fallback pro shape flat). No flat, espalha o runner-up inteiro pra
      // preservar summary/summary_lang — sem isso o item promovido renderiza
      // sem descrição (e sem [TRADUZIR]).
      const art: StageArticle = r.article ?? { ...r };
      kept.push(art);
      seen.add(canon);
      if (rd && rd.includes(".")) seenDomains.add(rd);
      promoted++;
    }
  }

  const shortfall = Math.max(0, min - kept.length);
  if (shortfall > 0 && skippedByDomainCap > 0) {
    // #2353: shortfall is due (at least in part) to the rootDomain cap — runners-up existed
    // but were all from the same domain as an existing kept item.  This is NOT a pool shortage;
    // it's a diversity enforcement. Distinguish from truly-empty-pool for the gate warn.
    console.warn(
      `[promoteUseMelhorToMinimum] shortfall=${shortfall} (domain-cap-limited: ` +
        `${skippedByDomainCap} runner(s) skipped because rootDomain already in kept, #2353) — ` +
        `not a true pool shortage; the cap is enforced correctly`,
    );
  } else if (shortfall > 0) {
    // #2366: truly empty pool — pool + runners_up exhausted without reaching min.
    // Warn here so lib-direct callers also see the shortfall (applyStage2Caps propagates
    // shortfall to CapReport for the gate, but lib-direct callers don't get that guard).
    console.warn(
      `[promoteUseMelhorToMinimum] shortfall=${shortfall}: pool genuinamente insuficiente — ` +
        `nem com runners_up dá pra atingir mínimo ${min} (kept=${kept.length}, promoted=${promoted})`,
    );
  }
  return { kept, promoted, shortfall };
}

/**
 * #1240: remove de `bucket` todos artigos cuja URL canonicalizada bate
 * com alguma URL em `highlightUrlsCanon`. Retorna { kept, removed }.
 */
function dedupAgainstHighlights(
  bucket: StageArticle[] | undefined,
  highlightUrlsCanon: Set<string>,
): { kept: StageArticle[]; removed: number } {
  if (!bucket || bucket.length === 0) return { kept: [], removed: 0 };
  if (highlightUrlsCanon.size === 0) return { kept: [...bucket], removed: 0 };
  const kept: StageArticle[] = [];
  let removed = 0;
  for (const a of bucket) {
    const url = typeof a.url === "string" ? a.url : "";
    if (url && highlightUrlsCanon.has(canonicalize(url))) {
      removed++;
      continue;
    }
    kept.push(a);
  }
  return { kept, removed };
}

/**
 * Aplica caps de Stage 2 no JSON approved. **Não muta** o input — devolve
 * cópia com buckets truncados.
 *
 * Estratégia de truncate (#14916): mantém os `cap` itens de MAIOR score do
 * bucket (`selectTopByScore`, estável) e preserva a ordem original entre eles.
 * Antes era `slice(0, cap)`, assumindo a lista ordenada por score — falso
 * depois do bônus de newsletter, que muda o score sem reordenar.
 *
 * Highlights, runners_up, tutorial, video, coverage: preservados intactos.
 */
export function applyStage2Caps(
  approved: ApprovedJson,
  past: PublishedDestaque[] = [],
): { approved: ApprovedJson; report: CapReport } {
  const reserveBefore = Array.isArray(approved.pool_reserve) ? approved.pool_reserve.length : 0;
  approved = curatePool(approved, past);
  const dest = approved.highlights?.length ?? 0;
  const lOriginal = approved.lancamento?.length ?? 0;
  const rOriginal = approved.radar?.length ?? 0;

  // #1240: build set de URLs já em highlights (canonicalizadas) pra
  // remover overlap dos buckets ANTES de truncar.
  const highlightUrlsCanon = new Set<string>();
  for (const h of approved.highlights ?? []) {
    const url = highlightUrl(h);
    if (url) highlightUrlsCanon.add(canonicalize(url));
  }

  if ((approved.highlights?.length ?? 0) > 0 && highlightUrlsCanon.size === 0) {
    console.warn(
      "[apply-stage2-caps] WARN: highlights presentes mas nenhuma URL extraída — " +
        "shape mudou? Esperado `article.url` (nested) ou `url` (flat).",
    );
  }
  const lDeduped = dedupAgainstHighlights(approved.lancamento, highlightUrlsCanon);
  const rDeduped = dedupAgainstHighlights(approved.radar, highlightUrlsCanon);
  const umBefore = approved.use_melhor?.length ?? 0;
  const umDeduped = dedupAgainstHighlights(approved.use_melhor, highlightUrlsCanon);

  // #8593: limite de 2 URLs por domínio registrável ANTES dos caps/promoção —
  // o pool `kept` de cada bucket já sai sem o excedente, então os caps (lançamento
  // 5, radar dinâmico, use_melhor 2..4) preenchem os slots com quem sobrou em vez
  // de deixar a seção abaixo do piso. Destaques nunca saem e ocupam vaga.
  const pool: Record<DomainLimitRemoval["bucket"], StageArticle[]> = {
    lancamento: lDeduped.kept,
    radar: rDeduped.kept,
    use_melhor: umDeduped.kept,
    video: [...(approved.video ?? [])],
  };
  const domainOverflowWarnings: string[] = [];
  const domainRemoved = enforceDomainLimit(approved.highlights ?? [], pool, domainOverflowWarnings);
  lDeduped.kept = pool.lancamento;
  rDeduped.kept = pool.radar;
  umDeduped.kept = pool.use_melhor;
  // Runners-up só podem ser promovidos a USE MELHOR se o domínio ainda tiver vaga.
  const runnersUpEligible = filterRunnersUpByDomainRoom(
    approved.runners_up,
    approved.highlights ?? [],
    pool,
  );

  const lCap = STAGE_2_CAP_LANCAMENTOS;
  const lFinal = Math.min(lDeduped.kept.length, lCap);
  const rCap = capRadar(dest, lFinal);
  const rFinal = Math.min(rDeduped.kept.length, rCap);

  // #1855: USE MELHOR tem mínimo (2). #2313: tem máximo (4). Antes de promover,
  // dedup vs highlights[] (#1240 — igual lançamento/radar): um tutorial promovido
  // a destaque NÃO pode render 2× (no destaque + na seção). Sem esse dedup o
  // bucket escapava o #1240 e duplicava o item.
  const um = promoteUseMelhorToMinimum(
    umDeduped.kept,
    runnersUpEligible,
    highlightUrlsCanon,
    STAGE_2_MIN_USE_MELHOR,
  );

  // #2339: aplicar split 2 casual + 2 dev-iniciante ANTES do cap máximo.
  // Sem isso, a seleção seria um blind slice por score, preservando todos os
  // dev-avancado quando o scorer os rankeou mais alto (caso 260616: 7 itens, 0 casual).
  // selectUseMelhorSplit respeita STAGE_2_MAX_USE_MELHOR como target e também aplica o cap.
  const umSplit = selectUseMelhorSplit(um.kept, STAGE_2_MAX_USE_MELHOR);
  // Slice is a safety net in case selectUseMelhorSplit returns more than target
  // (shouldn't happen but guards against future API changes).
  const umFinal = umSplit.slice(0, STAGE_2_MAX_USE_MELHOR);
  const umTruncated = um.kept.length - umFinal.length;
  if (umTruncated > 0) {
    // #2353: distinguish why items were dropped.
    // The split quota (2+2) and the numeric cap can both reduce the count, but for
    // different reasons: quota rebalances composition, cap enforces the hard ceiling.
    // Items dropped by the split-quota (re-composition) vs numeric cap (ceiling):
    //   - If um.kept.length > STAGE_2_MAX_USE_MELHOR: both quota and cap may apply.
    //   - If um.kept.length <= STAGE_2_MAX_USE_MELHOR: only the 2+2 split caused the drop.
    // #2366 NOTE: droppedByCap is an approximation — it counts how many items exceeded
    // the cap BEFORE the split (um.kept.length - cap), not how many the split/cap
    // actually cut from umFinal. selectUseMelhorSplit applies both the quota and the
    // cap internally; the split between the two here is indicative, not exact.
    const droppedByCap = um.kept.length > STAGE_2_MAX_USE_MELHOR
      ? um.kept.length - STAGE_2_MAX_USE_MELHOR
      : 0;
    const droppedBySplit = umTruncated - droppedByCap;
    if (droppedByCap > 0 && droppedBySplit > 0) {
      console.warn(
        `[apply-stage2-caps] USE MELHOR: ${um.kept.length} → ${umFinal.length} ` +
          `(${droppedBySplit} pela cota 2+2 (#2339), ${droppedByCap} pelo cap máximo ${STAGE_2_MAX_USE_MELHOR} (#2313))`,
      );
    } else if (droppedByCap > 0) {
      console.warn(
        `[apply-stage2-caps] USE MELHOR: ${um.kept.length} → ${umFinal.length} (cap máximo ${STAGE_2_MAX_USE_MELHOR} aplicado, #2313)`,
      );
    } else {
      console.warn(
        `[apply-stage2-caps] USE MELHOR: ${um.kept.length} → ${umFinal.length} (cota 2+2 aplicada, #2339)`,
      );
    }
  }

  // #14916: o cap por seção corta por SCORE (estável), não por posição — o
  // bônus de newsletter muda o score depois do ranking do gate sem reordenar a
  // lista, e o `slice(0, n)` derrubava o item de maior score do dia.
  const lCut = selectTopByScore(lDeduped.kept, lFinal);
  const rCut = selectTopByScore(rDeduped.kept, rFinal);

  // #9785: teto global de conteúdos, por score, sem cota por seção — roda por
  // último, depois de todos os caps/pisos por seção, sobre o que sobrou.
  const globalCut = applyGlobalContentCap(dest, {
    lancamento: lCut.kept,
    use_melhor: umFinal,
    video: pool.video,
    radar: rCut.kept,
  });

  // #14916: motivo de cada saída, na ordem do funil do Stage 2.
  const removedItems: CapRemoval[] = [];
  const pushRemoval = (bucket: string, a: StageArticle, reason: string, detail?: string) => {
    if (typeof a.url !== "string" || !a.url) return;
    removedItems.push({
      bucket,
      url: a.url,
      ...(a.title !== undefined ? { title: a.title } : {}),
      ...(typeof a.score === "number" ? { score: a.score } : {}),
      reason,
      ...(detail ? { detail } : {}),
    });
  };
  const reserveAdded = (Array.isArray(approved.pool_reserve) ? approved.pool_reserve : []).slice(reserveBefore) as Array<{
    bucket?: string; article?: StageArticle; reason?: string; matched_url?: string;
  }>;
  for (const r of reserveAdded) {
    if (!r?.article) continue;
    pushRemoval(String(r.bucket ?? "?"), r.article, String(r.reason ?? "pool-reserve"),
      r.matched_url ? `mesmo fato/história de ${r.matched_url}` : undefined);
  }
  for (const r of domainRemoved) {
    pushRemoval(r.bucket, { url: r.url, title: r.title, score: r.score }, "domain-limit", r.reason);
  }
  for (const a of lCut.dropped) pushRemoval("lancamento", a, "lancamento-cap", `cap ${lCap}`);
  for (const a of rCut.dropped) pushRemoval("radar", a, "radar-cap", `cap ${rCap}`);
  const umFinalSet = new Set<StageArticle>(umFinal);
  for (const a of um.kept) {
    if (!umFinalSet.has(a)) pushRemoval("use_melhor", a, "use-melhor-cap", `máx ${STAGE_2_MAX_USE_MELHOR}, cota 2+2`);
  }
  for (const r of globalCut.report.removed) {
    pushRemoval(r.bucket, { url: r.url, title: r.title, score: r.score }, "global-cap", `teto ${globalCut.report.max}`);
  }

  // #2353: compute composition (casual/dev-iniciante/dev-avancado counts) for observability.
  // review-use-melhor.ts has the gate-level guard for 0-casual/0-beginner — this is additive logging.
  const umComposition = { casual: 0, dev_iniciante: 0, dev_avancado: 0 };
  for (const item of globalCut.buckets.use_melhor) {
    const cls = classifyAudienceClass(item as Parameters<typeof classifyAudienceClass>[0]);
    if (cls === "casual") umComposition.casual++;
    else if (cls === "dev-iniciante") umComposition.dev_iniciante++;
    else umComposition.dev_avancado++;
  }

  // #9384: o `writer-destaque` lê o capped e emite "Aprofunde:" sempre que
  // `cluster_sources` não está vazio — tirar espelhos do mesmo anúncio
  // (mesmo título, outro domínio do mesmo dono) antes. Sem mutar o input.
  const highlightsOut = approved.highlights?.map((h) => {
    const cs = h.article?.cluster_sources;
    if (!h.article || !Array.isArray(cs) || cs.length === 0) return h;
    const article = { ...h.article } as StageArticle & {
      title?: string;
      cluster_sources?: ClusterSource[];
    };
    const removed = dropMirrorClusterSources(article);
    if (removed.length === 0) return h;
    console.warn(
      `[apply-stage2-caps] Aprofunde (#9384): ${removed.length} fonte(s) espelho removida(s) de ` +
        `cluster_sources do destaque ${String(h.article.url ?? "?")}`,
    );
    return { ...h, article };
  });

  const out: ApprovedJson = {
    ...approved,
    ...(highlightsOut !== undefined ? { highlights: highlightsOut } : {}),
    lancamento: globalCut.buckets.lancamento,
    radar: globalCut.buckets.radar,
    use_melhor: globalCut.buckets.use_melhor,
    ...(approved.video !== undefined ? { video: globalCut.buckets.video } : {}),
  };

  // #8593: avisa quando o limite de domínio deixou RADAR/USE MELHOR abaixo do piso.
  const domainWarnings: string[] = [...domainOverflowWarnings];
  if (domainRemoved.length > 0) {
    if (rFinal < STAGE_2_MIN_RADAR) {
      domainWarnings.push(
        `RADAR abaixo do piso após limite de domínio (#8593): ${rFinal}/${STAGE_2_MIN_RADAR}`,
      );
    }
    if (umFinal.length < STAGE_2_MIN_USE_MELHOR) {
      domainWarnings.push(
        `USE MELHOR abaixo do piso após limite de domínio (#8593): ${umFinal.length}/${STAGE_2_MIN_USE_MELHOR}`,
      );
    }
  }

  return {
    approved: out,
    report: {
      removed_items: removedItems,
      global_cap: globalCut.report,
      domain_limit: { max: DEFAULT_MAX_PER_DOMAIN, removed: domainRemoved, warnings: domainWarnings },
      before: {
        lancamento: lOriginal,
        radar: rOriginal,
      },
      // #9785: `after` é o estado FINAL (pós teto global); `truncated` segue
      // contando só o corte do cap por seção — o corte global vai em `global_cap`.
      after: {
        lancamento: globalCut.buckets.lancamento.length,
        radar: globalCut.buckets.radar.length,
      },
      caps: { lancamento: lCap, radar: rCap },
      truncated: {
        lancamento: lDeduped.kept.length - lFinal,
        radar: rDeduped.kept.length - rFinal,
      },
      removed_overlap: {
        lancamento: lDeduped.removed,
        radar: rDeduped.removed,
      },
      use_melhor: {
        before: umBefore,
        removed_overlap: umDeduped.removed,
        promoted: um.promoted,
        after: globalCut.buckets.use_melhor.length,
        truncated: umTruncated,
        shortfall: um.shortfall,
        composition: umComposition,
      },
    },
  };
}

/**
 * Prioridade entre buckets quando o MESMO domínio estoura o limite (#8593):
 * LANÇAMENTOS (link oficial) > USE MELHOR > VÍDEO > RADAR. Só depois, dentro do
 * bucket de menor prioridade, vale o score — score de buckets diferentes não é
 * comparável, então nunca corta LANÇAMENTO a favor de RADAR do mesmo domínio.
 */
const BUCKET_PRIORITY: Record<DomainLimitRemoval["bucket"], number> = {
  lancamento: 0,
  use_melhor: 1,
  video: 2,
  radar: 3,
};
const POOL_BUCKETS = ["lancamento", "use_melhor", "video", "radar"] as const;

/**
 * #8593: aplica o limite por domínio nos pools dos buckets, substituindo os
 * arrays de `pool`. Devolve o que foi removido pra o caller logar (nunca em silêncio).
 */
function enforceDomainLimit(
  highlights: ScoredHighlight[],
  pool: Record<DomainLimitRemoval["bucket"], StageArticle[]>,
  overflowWarnings: string[] = [],
): DomainLimitRemoval[] {
  const candidates: DomainLimitCandidate[] = [];
  const where: Array<{ bucket: DomainLimitRemoval["bucket"]; item: StageArticle } | null> = [];
  for (const h of highlights) {
    candidates.push({ url: highlightUrl(h), score: h.score, protected: true, priority: -1, order: candidates.length });
    where.push(null);
  }
  for (const bucket of POOL_BUCKETS) {
    for (const item of pool[bucket]) {
      candidates.push({
        url: item.url,
        score: item.score,
        // #16105: item pinado pelo editor nunca é cortado pelo domínio; ocupa vaga como destaque.
        protected: isEditorPinned(item),
        priority: BUCKET_PRIORITY[bucket],
        order: candidates.length,
      });
      where.push({ bucket, item });
    }
  }
  const removed: DomainLimitRemoval[] = [];
  const drop = new Set<StageArticle>();
  // #16105: só protegidos (destaques + pinados) já passam do limite: nada a cortar, mas avisa.
  const protectedByDomain = new Map<string, number>();
  for (const c of candidates) {
    const d = c.protected && c.url ? editorialDomain(c.url) : null;
    if (d && d.includes(".")) protectedByDomain.set(d, (protectedByDomain.get(d) ?? 0) + 1);
  }
  for (const [d, n] of protectedByDomain) {
    if (n > DEFAULT_MAX_PER_DOMAIN) {
      overflowWarnings.push(
        `${d} excede ${DEFAULT_MAX_PER_DOMAIN} URLs/edição só com destaques e itens pinados pelo editor (${n}); mantidos (#16105)`,
      );
    }
  }
  for (const e of selectDomainExcess(candidates, DEFAULT_MAX_PER_DOMAIN)) {
    const w = where[e.order];
    if (!w) continue;
    drop.add(w.item);
    removed.push({
      bucket: w.bucket,
      url: w.item.url ?? "",
      title: w.item.title,
      score: w.item.score,
      domain: e.domain,
      reason: e.reason,
    });
  }
  for (const bucket of POOL_BUCKETS) pool[bucket] = pool[bucket].filter((x) => !drop.has(x));
  return removed;
}

/** #8593: descarta runners-up cujo domínio já está no limite após o enforce. */
function filterRunnersUpByDomainRoom(
  runnersUp: ScoredRunnerUp[] | undefined,
  highlights: ScoredHighlight[],
  pool: Record<DomainLimitRemoval["bucket"], StageArticle[]>,
): ScoredRunnerUp[] | undefined {
  if (!runnersUp) return runnersUp;
  const counts = new Map<string, number>();
  const bump = (u: string | undefined) => {
    const d = u ? editorialDomain(u) : null;
    if (d) counts.set(d, (counts.get(d) ?? 0) + 1);
  };
  for (const h of highlights) bump(highlightUrl(h));
  for (const b of POOL_BUCKETS) for (const a of pool[b]) bump(a.url);
  return runnersUp.filter((r) => {
    const u = highlightUrl(r);
    const d = u ? editorialDomain(u) : null;
    return !d || !d.includes(".") || (counts.get(d) ?? 0) < DEFAULT_MAX_PER_DOMAIN;
  });
}

// #9785/#10987: `isEditorPinned` mora em `pool-quality.ts` (a curadoria do
// pool também precisa dele; importar daqui criaria ciclo). Re-exportado pra
// manter a API pública deste módulo.
export { isEditorPinned };

type ContentBuckets = Record<DomainLimitRemoval["bucket"], StageArticle[]>;

/**
 * Desempate entre buckets com o MESMO score (#9785): mesma ordem do limite de
 * domínio (#8593) — LANÇAMENTOS > USE MELHOR > VÍDEO > RADAR. Só desempata;
 * quem decide é o score.
 */
const GLOBAL_CAP_TIEBREAK = ["lancamento", "use_melhor", "video", "radar"] as const;

/**
 * Pure (#9785): corta as seções secundárias até `destaques + seções ≤ max`,
 * mantendo os de MAIOR score (sem cota por seção). Item sem `score` numérico
 * conta como 0 (perde pra qualquer item pontuado). Itens pinados pelo editor
 * nunca saem. Não muta os inputs; preserva a ordem original dentro de cada
 * bucket.
 */
export function applyGlobalContentCap(
  destaques: number,
  buckets: ContentBuckets,
  max: number = MAX_EDITION_CONTENT_ITEMS,
): { buckets: ContentBuckets; report: GlobalCapReport } {
  const all: Array<{ bucket: DomainLimitRemoval["bucket"]; item: StageArticle; idx: number; tie: number }> = [];
  GLOBAL_CAP_TIEBREAK.forEach((bucket, tie) => {
    buckets[bucket].forEach((item, idx) => all.push({ bucket, item, idx, tie }));
  });
  const before = destaques + all.length;
  const pinned = all.filter((e) => isEditorPinned(e.item));
  const copy = (): ContentBuckets => ({
    lancamento: [...buckets.lancamento],
    use_melhor: [...buckets.use_melhor],
    video: [...buckets.video],
    radar: [...buckets.radar],
  });
  if (before <= max) {
    return {
      buckets: copy(),
      report: { max, before, after: before, removed: [], editor_pinned: pinned.length },
    };
  }

  const scoreOf = (a: StageArticle) =>
    typeof a.score === "number" && Number.isFinite(a.score) ? a.score : 0;
  const ranked = all
    .filter((e) => !isEditorPinned(e.item))
    .sort((a, b) => scoreOf(b.item) - scoreOf(a.item) || a.tie - b.tie || a.idx - b.idx);
  const room = Math.max(0, max - destaques - pinned.length);
  const keep = new Set<StageArticle>([...pinned.map((e) => e.item), ...ranked.slice(0, room).map((e) => e.item)]);
  const dropped = ranked.slice(room);

  const out: ContentBuckets = {
    lancamento: buckets.lancamento.filter((a) => keep.has(a)),
    use_melhor: buckets.use_melhor.filter((a) => keep.has(a)),
    video: buckets.video.filter((a) => keep.has(a)),
    radar: buckets.radar.filter((a) => keep.has(a)),
  };
  const after = destaques + keep.size;
  return {
    buckets: out,
    report: {
      max,
      before,
      after,
      removed: dropped.map((e) => ({
        bucket: e.bucket,
        url: e.item.url ?? "",
        title: e.item.title,
        score: e.item.score,
      })),
      editor_pinned: pinned.length,
    },
  };
}

/**
 * Pure: dado um approved JSON, retorna se algum bucket está acima do cap.
 * Útil pra validators pós-writer (lint section-counts).
 */
export function checkStage2Caps(
  approved: ApprovedJson,
): {
  ok: boolean;
  violations: string[];
  expectedCaps: { lancamento: number; radar: number; video: number; use_melhor: number };
} {
  const dest = approved.highlights?.length ?? 0;
  const lCap = STAGE_2_CAP_LANCAMENTOS;
  const lCount = approved.lancamento?.length ?? 0;
  const rCap = capRadar(dest, Math.min(lCount, lCap));
  const rCount = approved.radar?.length ?? 0;
  // #1693: VÍDEOS ≤ 2 (cap documentado). #2313: USE MELHOR ≤ 4.
  const vCap = STAGE_2_CAP_VIDEO;
  const vCount = approved.video?.length ?? 0;
  const umCap = STAGE_2_MAX_USE_MELHOR;
  const umCount = approved.use_melhor?.length ?? 0;

  const violations: string[] = [];
  if (lCount > lCap) violations.push(`LANÇAMENTOS: ${lCount} > cap ${lCap}`);
  if (rCount > rCap) violations.push(`RADAR: ${rCount} > cap ${rCap}`);
  if (vCount > vCap) violations.push(`VÍDEOS: ${vCount} > cap ${vCap}`);
  if (umCount > umCap) violations.push(`USE MELHOR: ${umCount} > cap ${umCap}`);
  return {
    ok: violations.length === 0,
    violations,
    expectedCaps: { lancamento: lCap, radar: rCap, video: vCap, use_melhor: umCap },
  };
}

/**
 * Pure (#14539): avisos de contagem do `01-approved-capped.json` PROJETADO por
 * um swap de destaque (`swap-destaque.ts`/`swap-destaques.ts`; nunca o
 * `01-approved.json`, que é o pool antes dos caps). Usa os mesmos
 * tetos do resto do pipeline, em vez do 13-no-RADAR que o #14503 inventou:
 *
 *   - cap por seção de `checkStage2Caps` (RADAR = `capRadar`, #1629) — é o
 *     que o `section-counts` do painel de revisão do Studio checa;
 *   - total da edição (destaques + LANÇAMENTOS + RADAR + USE MELHOR + VÍDEOS)
 *     contra `MAX_EDITION_CONTENT_ITEMS` (#9785) — é o que o invariante
 *     `max-content-items` do Stage 4 acusa.
 *
 * Só avisa: o swap não descarta nada (#14503, "tudo que passa no dedup fica
 * na edição"); o corte, se houver, é do editor no gate.
 */
export function swapProjectedCapWarnings(approved: ApprovedJson): string[] {
  const len = (v: unknown) => (Array.isArray(v) ? v.length : 0);
  const arr = <T>(v: T[] | undefined): T[] => (Array.isArray(v) ? v : []);
  const warnings: string[] = [];
  // Bucket não-array (string, objeto) conta 0: `.length` de string contaria caracteres.
  const { violations } = checkStage2Caps({
    highlights: arr(approved.highlights),
    lancamento: arr(approved.lancamento),
    radar: arr(approved.radar),
    use_melhor: arr(approved.use_melhor),
    video: arr(approved.video),
  });
  for (const v of violations) {
    warnings.push(`${v} depois do swap (caps do Stage 2, #1629); nenhum item foi descartado automaticamente.`);
  }
  const counts = {
    destaques: len(approved.highlights),
    lancamento: len(approved.lancamento),
    radar: len(approved.radar),
    use_melhor: len(approved.use_melhor),
    video: len(approved.video),
  };
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  if (total > MAX_EDITION_CONTENT_ITEMS) {
    warnings.push(
      `edição com ${total} conteúdos depois do swap, teto é ${MAX_EDITION_CONTENT_ITEMS} (#9785) — ` +
        `destaques=${counts.destaques}, lançamentos=${counts.lancamento}, radar=${counts.radar}, ` +
        `use_melhor=${counts.use_melhor}, vídeos=${counts.video}; nenhum item foi descartado automaticamente.`,
    );
  }
  return warnings;
}
