/**
 * Invariante do Stage 4 — link pago por seção (#12537, decisão do editor de
 * 02/12/2026).
 *
 * Regra (corpo da #12537 + comentário de 02/12): USE MELHOR e RADAR nunca
 * aceitam paywall; LANÇAMENTOS sem mudança (e VÍDEOS, por conservadorismo,
 * também não); DESTAQUE aceita com as 3 condições:
 *
 *   1. Lido inteiro: o prefetch do fact-check baixou o texto COMPLETO da
 *      mesma URL (`fact-check-sources/manifest.json`, `completeness: "full"`)
 *      e o `fact-check.json` ATUAL (carimbo `unit_hashes.d{N}` igual ao
 *      conteúdo de hoje) confirmou todos os claims do destaque contra ela.
 *   2. Melhor fonte: nenhuma fonte da mesma história (`cluster_sources` do
 *      destaque) é oficial ou gratuita acessível — se houver, ela vence.
 *   3. Link marcado: linha `Link pago.` no bloco do destaque.
 *
 * Link pago = domínio de `paywalls.ts`, veredito `paywall` do Stage 1
 * (`link-verify-all.json`) ou artigo marcado `verify_verdict: "paywall"`/
 * `highlight_only` no `01-approved.json`.
 *
 * Severidade `error`: pausa o gate (mesma mecânica de `source-not-read`); o
 * editor troca o link, tira o item ou completa a condição que falta. A
 * marcação `Link pago.` num destaque cujo link não é pago sai como warning
 * (texto enganoso para o leitor, sem risco de link inacessível).
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { InvariantViolation } from "../types.ts";
import { isPaywall } from "../../paywalls.ts";
import { isOfficialLancamentoUrl } from "../../launch-heuristics.ts";
import { computeUnitHashes, parseUnitHashes, readUnitSourceInputs } from "../../fact-check-units.ts";
import {
  evaluateFactCheckConfirmation,
  extractUrlsWithSections,
  findBetterSources,
  hasFullTextEvidence,
  isPaidHighlightArticle,
  normalizeUrlForMatch,
  paidLinkMarkedDestaques,
  PAID_LINK_MARKER,
  type FactCheckClaimLike,
  type PrefetchManifestEntry,
} from "../../diaria/paywall-section-policy.ts";

const RULE = "paywall-destaque-conditions";
const SOURCE_ISSUE = "#12537";

function readJson(path: string): unknown {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch {
    return undefined;
  }
}

interface ApprovedHighlight {
  url?: string;
  article?: { url?: string; verify_verdict?: string; highlight_only?: boolean; cluster_sources?: Array<{ url?: string }> };
  cluster_sources?: Array<{ url?: string }>;
}

function highlightUrl(h: ApprovedHighlight): string {
  return (h?.article?.url ?? h?.url ?? "") as string;
}

/** Leitura do disco + avaliação. Exportado para teste com diretório fixture. */
export function checkPaywallDestaqueConditions(editionDir: string): InvariantViolation[] {
  const reviewedPath = join(editionDir, "02-reviewed.md");
  if (!existsSync(reviewedPath)) return [];
  const md = readFileSync(reviewedPath, "utf8");
  const internal = join(editionDir, "_internal");

  // Vereditos do Stage 1 (url e finalUrl).
  const verdicts = new Map<string, string>();
  const verifyRaw = readJson(join(internal, "link-verify-all.json"));
  if (Array.isArray(verifyRaw)) {
    for (const v of verifyRaw as Array<{ url?: unknown; finalUrl?: unknown; verdict?: unknown }>) {
      if (!v || typeof v.verdict !== "string") continue;
      for (const u of [v.url, v.finalUrl]) if (typeof u === "string") verdicts.set(normalizeUrlForMatch(u), v.verdict);
    }
  }
  const verdictOf = (url: string) => verdicts.get(normalizeUrlForMatch(url));

  const approved = readJson(join(internal, "01-approved.json")) as { highlights?: ApprovedHighlight[] } | undefined;
  const highlights = Array.isArray(approved?.highlights) ? approved!.highlights! : [];
  const highlightByUrl = new Map<string, ApprovedHighlight>();
  for (const h of highlights) {
    const u = highlightUrl(h);
    if (u) highlightByUrl.set(normalizeUrlForMatch(u), h);
  }

  const isPaidUrl = (url: string): boolean => {
    const h = highlightByUrl.get(normalizeUrlForMatch(url));
    if (h && isPaidHighlightArticle(h, { isPaywallUrl: isPaywall, verdictOf })) return true;
    return isPaywall(url) || verdictOf(url) === "paywall";
  };

  const entries = extractUrlsWithSections(md);
  const marked = paidLinkMarkedDestaques(md);
  const violations: InvariantViolation[] = [];

  // Evidências do Stage 4, lidas só se houver destaque pago.
  let manifest: PrefetchManifestEntry[] | null | undefined;
  let factCheck: { claims?: FactCheckClaimLike[]; unit_hashes?: unknown } | null | undefined;
  let currentUnits: Record<string, string> | undefined;
  const loadEvidence = () => {
    if (manifest !== undefined) return;
    const m = readJson(join(internal, "fact-check-sources", "manifest.json"));
    manifest = Array.isArray(m) ? (m as PrefetchManifestEntry[]) : null;
    const fc = readJson(join(internal, "fact-check.json"));
    factCheck = fc && typeof fc === "object" ? (fc as { claims?: FactCheckClaimLike[]; unit_hashes?: unknown }) : null;
    try {
      const socialPath = join(editionDir, "03-social.md");
      const social = existsSync(socialPath) ? readFileSync(socialPath, "utf8") : null;
      currentUnits = computeUnitHashes(md, social, readUnitSourceInputs(internal)).units;
    } catch {
      currentUnits = undefined;
    }
  };

  const reportedPool = new Set<string>();
  const paidDestaques = new Set<number>();
  for (const e of entries) {
    if (!isPaidUrl(e.url)) continue;
    if (e.section !== "destaque" || e.destaque === null) {
      const key = `${e.section}\u0000${normalizeUrlForMatch(e.url)}`;
      if (reportedPool.has(key)) continue;
      reportedPool.add(key);
      violations.push({
        rule: RULE,
        severity: "error",
        source_issue: SOURCE_ISSUE,
        file: "02-reviewed.md",
        line: e.line,
        message: `link pago na seção ${e.section} (${e.url}): paywall só entra em DESTAQUE (USE MELHOR e RADAR nunca, LANÇAMENTOS sem mudança). Trocar por fonte gratuita equivalente ou tirar o item.`,
      });
      continue;
    }
    const n = e.destaque;
    if (paidDestaques.has(n)) continue; // 1 avaliação por destaque (3 opções de título repetem a URL)
    paidDestaques.add(n);
    loadEvidence();
    const missing: string[] = [];
    if (!marked.has(n)) missing.push(`condição 3: falta a linha "${PAID_LINK_MARKER}" logo após o título`);
    if (!hasFullTextEvidence(manifest, n, e.url)) {
      missing.push("condição 1: o prefetch do fact-check não baixou o texto completo desta URL (manifest sem status ok + completeness full)");
    }
    const confirm = evaluateFactCheckConfirmation(factCheck?.claims ?? null, n, e.url);
    if (!confirm.allowed) missing.push(`condição 1: ${confirm.detail}`);
    else {
      const stamped = parseUnitHashes(factCheck?.unit_hashes);
      const key = `d${n}`;
      if (!stamped || !currentUnits || stamped.units[key] === undefined || stamped.units[key] !== currentUnits[key]) {
        missing.push(`condição 1: fact-check.json defasado para d${n} (texto ou fonte mudou depois da checagem); re-rodar o fact-check`);
      }
    }
    const h = highlightByUrl.get(normalizeUrlForMatch(e.url)) ?? highlights[n - 1];
    const cluster = [...(h?.article?.cluster_sources ?? []), ...(h?.cluster_sources ?? [])]
      .map((c) => c?.url)
      .filter((u): u is string => typeof u === "string" && normalizeUrlForMatch(u) !== normalizeUrlForMatch(e.url));
    const better = findBetterSources(cluster, { isPaywallUrl: isPaywall, isOfficialUrl: isOfficialLancamentoUrl, verdictOf });
    if (better.length > 0) {
      missing.push(
        `condição 2: a mesma história tem fonte ${better.map((b) => `${b.kind} ${b.url}`).join(", ")}, que vence a paga (trocar o link do destaque)`,
      );
    }
    if (missing.length > 0) {
      violations.push({
        rule: RULE,
        severity: "error",
        source_issue: SOURCE_ISSUE,
        file: "02-reviewed.md",
        line: e.line,
        message: `D${n} com link pago (${e.url}) sem as condições da regra por seção: ${missing.join("; ")}. Trocar por fonte gratuita/oficial ou completar a condição.`,
      });
    }
  }

  for (const n of marked) {
    if (paidDestaques.has(n)) continue;
    violations.push({
      rule: RULE,
      severity: "warning",
      source_issue: SOURCE_ISSUE,
      file: "02-reviewed.md",
      message: `D${n} traz a linha "${PAID_LINK_MARKER}" mas o link do destaque não é pago: tirar a linha (o leitor lê o aviso sem motivo).`,
    });
  }
  return violations;
}
