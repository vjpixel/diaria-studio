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
 * Link pago = `isPaidUrl` (domínio de `paywalls.ts` ou veredito `paywall` do
 * Stage 1 em `link-verify-all.json`) ou `isPaidHighlightArticle` do artigo do
 * `01-approved.json` (`verify_verdict: "paywall"`/`highlight_only`): o mesmo
 * predicado do Stage 1, Etapa 2 e stitch.
 *
 * Arquivo presente e ilegível nunca é engolido: vira warning explícito, e o
 * `01-approved.json` ausente/ilegível com destaque pago reprova a condição 2
 * (`cluster_sources` não verificável).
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
import { loadVerdictLookup } from "../../diaria/paywall-verdicts.ts";
import {
  destaqueTitleUrls,
  evaluateFactCheckConfirmation,
  extractUrlsWithSections,
  findBetterSources,
  hasFullTextEvidence,
  isPaidHighlightArticle,
  isPaidUrl,
  normalizeUrlForMatch,
  paidLinkMarkedDestaques,
  PAID_LINK_MARKER,
  type FactCheckClaimLike,
  type PrefetchManifestEntry,
} from "../../diaria/paywall-section-policy.ts";

const RULE = "paywall-destaque-conditions";
const SOURCE_ISSUE = "#12537";

/** `value` undefined + `error` null = arquivo ausente; `error` = presente e ilegível. */
function readJson(path: string): { value: unknown; error: string | null } {
  if (!existsSync(path)) return { value: undefined, error: null };
  try {
    return { value: JSON.parse(readFileSync(path, "utf8")) as unknown, error: null };
  } catch (e) {
    return { value: undefined, error: `${path} ilegível (${(e as Error).message})` };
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

/** Recalcula o carimbo `unit_hashes` do conteúdo atual (injetável em teste, #14823). */
export type ComputeCurrentUnits = (md: string, social: string | null, internal: string) => Record<string, string>;

const defaultComputeCurrentUnits: ComputeCurrentUnits = (md, social, internal) =>
  computeUnitHashes(md, social, readUnitSourceInputs(internal)).units;

/** Leitura do disco + avaliação. Exportado para teste com diretório fixture. */
export function checkPaywallDestaqueConditions(
  editionDir: string,
  deps: { computeCurrentUnits?: ComputeCurrentUnits } = {},
): InvariantViolation[] {
  const computeCurrentUnits = deps.computeCurrentUnits ?? defaultComputeCurrentUnits;
  const reviewedPath = join(editionDir, "02-reviewed.md");
  if (!existsSync(reviewedPath)) return [];
  const md = readFileSync(reviewedPath, "utf8");
  const internal = join(editionDir, "_internal");
  const violations: InvariantViolation[] = [];
  const unreadable = (detail: string) =>
    violations.push({
      rule: RULE,
      severity: "warning",
      source_issue: SOURCE_ISSUE,
      file: "_internal",
      message: `${detail}: a checagem de link pago rodou sem esse arquivo (conferir o link pago à mão ou regenerar o arquivo).`,
    });

  // Vereditos do Stage 1 (url e finalUrl).
  const verdicts = loadVerdictLookup(join(internal, "link-verify-all.json"));
  if (verdicts.error) unreadable(verdicts.error);
  const verdictOf = verdicts.lookup;
  const paidDeps = { isPaywallUrl: isPaywall, verdictOf };

  const approvedRead = readJson(join(internal, "01-approved.json"));
  if (approvedRead.error) unreadable(approvedRead.error);
  const approved = approvedRead.value as { highlights?: ApprovedHighlight[] } | undefined;
  const approvedOk = Array.isArray(approved?.highlights);
  const highlights = approvedOk ? approved!.highlights! : [];
  const highlightByUrl = new Map<string, ApprovedHighlight>();
  for (const h of highlights) {
    const u = highlightUrl(h);
    if (u) highlightByUrl.set(normalizeUrlForMatch(u), h);
  }

  const isPaidEntryUrl = (url: string): boolean => {
    const h = highlightByUrl.get(normalizeUrlForMatch(url));
    return (h !== undefined && isPaidHighlightArticle(h, paidDeps)) || isPaidUrl(url, paidDeps);
  };

  const entries = extractUrlsWithSections(md);
  const marked = paidLinkMarkedDestaques(md);

  // Evidências do Stage 4, lidas só se houver destaque pago.
  let manifest: PrefetchManifestEntry[] | null | undefined;
  let factCheck: { claims?: FactCheckClaimLike[]; unit_hashes?: unknown } | null | undefined;
  let currentUnits: Record<string, string> | undefined;
  // #14823: falha ao recalcular o carimbo atual não é "fact-check defasado";
  // a mensagem real vai na violação para o editor não re-rodar o fact-check à toa.
  let currentUnitsError: string | null = null;
  const loadEvidence = () => {
    if (manifest !== undefined) return;
    const m = readJson(join(internal, "fact-check-sources", "manifest.json"));
    if (m.error) unreadable(m.error);
    manifest = Array.isArray(m.value) ? (m.value as PrefetchManifestEntry[]) : null;
    const fc = readJson(join(internal, "fact-check.json"));
    if (fc.error) unreadable(fc.error);
    factCheck = fc.value && typeof fc.value === "object" ? (fc.value as { claims?: FactCheckClaimLike[]; unit_hashes?: unknown }) : null;
    try {
      const socialPath = join(editionDir, "03-social.md");
      const social = existsSync(socialPath) ? readFileSync(socialPath, "utf8") : null;
      currentUnits = computeCurrentUnits(md, social, internal);
    } catch (err) {
      currentUnits = undefined;
      currentUnitsError = err instanceof Error ? err.message : String(err);
    }
  };

  const reportedPool = new Set<string>();
  // Chave n+URL: cada link pago distinto do destaque é avaliado (as 3 opções
  // de título repetem a mesma URL e contam 1 vez); um 2º link pago no corpo
  // passa pelas mesmas condições.
  const evaluated = new Set<string>();
  const paidDestaques = new Set<number>();
  for (const e of entries) {
    if (!isPaidEntryUrl(e.url)) continue;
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
    const evalKey = `${n}\u0000${normalizeUrlForMatch(e.url)}`;
    if (evaluated.has(evalKey)) continue;
    evaluated.add(evalKey);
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
      if (!currentUnits && currentUnitsError !== null) {
        missing.push(
          `condição 1: não deu para recalcular o carimbo do conteúdo atual de d${n} (${currentUnitsError}); a falha é de leitura dos insumos, não do fact-check (re-rodar o fact-check não resolve)`,
        );
      } else if (!stamped || !currentUnits || stamped.units[key] === undefined || stamped.units[key] !== currentUnits[key]) {
        missing.push(`condição 1: fact-check.json defasado para d${n} (texto ou fonte mudou depois da checagem); re-rodar o fact-check`);
      }
    }
    if (!approvedOk) {
      missing.push(
        `condição 2: sem 01-approved.json legível (${approvedRead.error ?? "ausente ou sem highlights"}), não dá para conferir as outras fontes da mesma história`,
      );
    } else {
      const h = highlightByUrl.get(normalizeUrlForMatch(e.url)) ?? highlights[n - 1];
      const cluster = [...(h?.article?.cluster_sources ?? []), ...(h?.cluster_sources ?? [])]
        .map((c) => c?.url)
        .filter((u): u is string => typeof u === "string" && normalizeUrlForMatch(u) !== normalizeUrlForMatch(e.url));
      const { better, unverifiedOfficial } = findBetterSources(cluster, {
        isPaywallUrl: isPaywall,
        isOfficialUrl: isOfficialLancamentoUrl,
        verdictOf,
      });
      if (better.length > 0) {
        missing.push(
          `condição 2: a mesma história tem fonte ${better.map((b) => `${b.kind} ${b.url}`).join(", ")}, que vence a paga (trocar o link do destaque)`,
        );
      }
      if (unverifiedOfficial.length > 0) {
        violations.push({
          rule: RULE,
          severity: "warning",
          source_issue: SOURCE_ISSUE,
          file: "02-reviewed.md",
          line: e.line,
          message: `D${n} com link pago (${e.url}): a mesma história tem fonte oficial sem acessibilidade confirmada pelo Stage 1 (${unverifiedOfficial.map((u) => `${u}: ${verdictOf(u) ?? "sem veredito"}`).join(", ")}). Se ela abrir sem paywall, vence a paga (condição 2).`,
        });
      }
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

  const titleUrls = destaqueTitleUrls(md);
  for (const n of marked) {
    if (paidDestaques.has(n)) continue;
    // Mesmo critério do stitch (`withPaidMarker`, #14823): manda a URL do
    // TÍTULO; o artigo do approved só conta quando é a MESMA URL ou quando o
    // título não tem link. Editor que trocou o link pago por um aberto deixa a
    // linha "Link pago." enganosa, e ela tem que aparecer.
    const titleUrl = titleUrls.get(n) ?? null;
    const articleUrl = highlightUrl(highlights[n - 1]);
    const sameUrl = titleUrl === null || (articleUrl !== "" && normalizeUrlForMatch(articleUrl) === normalizeUrlForMatch(titleUrl));
    if (sameUrl && isPaidHighlightArticle(highlights[n - 1], paidDeps)) continue;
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
