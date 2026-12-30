/**
 * coverage-bonus.ts (#3920)
 *
 * Bônus de score determinístico por cobertura ampla: quando várias fontes
 * cobrem a MESMA história (cluster same-story do dedup ou do topic-cluster, ver
 * `scripts/lib/cluster-sources.ts`), cada fonte ALÉM da primeira soma pontos
 * ao score do conteúdo. Cobertura ampla = sinal de relevância.
 *
 * Aplicado mecanicamente em TS (nunca pelo rubrico do scorer LLM), no
 * `merge-scored-chunks.ts` (antes da seleção de destaques, pra empurrar
 * histórias muito cobertas pra seleção) e registrado como campo auditável
 * `score_bonus_coverage` separado do score base.
 *
 * #17896: fonte extra é outro DOMÍNIO registrável, e espelho de mesmo título
 * não conta. `cluster_sources[]` segue com todos os links; só a nota muda.
 *
 * Decisão do editor (260722, issue #3920): **+5 por fonte extra, SEM TETO**.
 * O parâmetro `cap` existe pra facilitar reintroduzir um teto no futuro sem
 * mudar call sites — default `Infinity` (sem teto).
 */

import { mirrorTitleKey } from "./cluster-sources.ts";
import { isNonDescriptiveTitle } from "./placeholder-title-guard.ts";
import { registrableDomain } from "./registrable-domain.ts";

/** Pontos somados por cada fonte ALÉM da primeira num cluster same-story. */
export const COVERAGE_BONUS_PER_SOURCE = 5;

/**
 * Bônus de cobertura para um cluster com `extraSourceCount` fontes além da
 * primeira (ver `coverageSourceCount`).
 *
 * @param extraSourceCount número de fontes extras (`coverageSourceCount`).
 *   Valores negativos/NaN/fracionários são tratados como 0 (defensivo).
 * @param cap teto opcional do bônus. Default `Infinity` (sem teto — decisão
 *   do editor #3920).
 */
export function coverageBonus(
  extraSourceCount: number,
  cap: number = Infinity,
): number {
  if (!Number.isFinite(extraSourceCount) || extraSourceCount <= 0) return 0;
  const extras = Math.floor(extraSourceCount);
  const raw = extras * COVERAGE_BONUS_PER_SOURCE;
  return Math.min(raw, cap);
}

/**
 * #17896: quantas entradas de `cluster_sources[]` contam para o bônus. Uma por
 * domínio registrável, sem o domínio do próprio artigo, e sem o espelho de
 * mesmo título (a mesma página em outro domínio). Título placeholder
 * (`(inbox)`, `(newsletter:…)`) não prova espelho.
 *
 * @pure
 */
export function coverageSourceCount(article: object): number {
  const { url, title, cluster_sources } = article as {
    url?: string;
    title?: string;
    cluster_sources?: Array<{ url?: string; title?: string }>;
  };
  if (!Array.isArray(cluster_sources)) return 0;
  const outlet = (u: string): string => registrableDomain(u) ?? u;
  const titleKey = (t: string | undefined): string =>
    !t || isNonDescriptiveTitle(t) || /^\s*(\[inbox\]|\(inbox)/i.test(t) ? "" : mirrorTitleKey(t);
  const outlets = new Set(url ? [outlet(url)] : []);
  const titles = new Set([titleKey(title)]);
  let count = 0;
  for (const source of cluster_sources) {
    if (!source?.url) continue;
    const key = titleKey(source.title);
    if (key && titles.has(key)) continue;
    titles.add(key);
    const domain = outlet(source.url);
    if (outlets.has(domain)) continue;
    outlets.add(domain);
    count++;
  }
  return count;
}
