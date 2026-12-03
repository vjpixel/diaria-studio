/**
 * validate-domains.ts (#701)
 *
 * Cross-check de URLs do MD final contra listas de:
 * - Paywalls hard (`scripts/lib/paywalls.ts`)
 * - Agregadores/roundups (`scripts/lib/aggregators.ts`)
 *
 * #12537: paywall só em Destaques com evidência completa e marcação. Antes, só
 * self-validation do writer LLM e revisão visual do editor pegavam — sem
 * rede de segurança automática. `verify-accessibility.ts` checa HTTP
 * status, não domínio.
 *
 * Uso:
 *   npx tsx scripts/validate-domains.ts <md-path>
 *
 * Exit codes:
 *   0  Nenhuma violação da política por seção ou agregador encontrado
 *   1  ≥1 URL bloqueada — newsletter NÃO pode publicar como está
 *   2  Erro de leitura
 *
 * Output JSON em stdout: { ok, paywall_violations[], aggregator_violations[] }
 */

import { readFileSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { isPaywall } from "./lib/paywalls.ts";
import { isAggregator } from "./lib/aggregators.ts";
import { parseDestaques } from "./lib/destaques-parse.ts";
import { hashContent } from "./lib/fact-check-staleness.ts";
import type { FactCheckResult, ManifestEntry } from "./run-fact-checker.ts";
import { isMainModule } from "./lib/cli-args.ts";

const URL_RE = /https?:\/\/[^\s)\]>]+/g;

export interface DomainViolation {
  url: string;
  line: number;
  reason: "paywall" | "aggregator";
}

export interface DomainReport {
  ok: boolean;
  paywall_violations: DomainViolation[];
  aggregator_violations: DomainViolation[];
}

/**
 * Extrai todas URLs do MD com número de linha. Dedup por URL canônica
 * (preserva primeira ocorrência) — markdown link `[url](url)` produz 2
 * matches da mesma URL e devem contar como 1.
 */
export function extractUrlsWithLines(md: string): Array<{ url: string; line: number }> {
  const lines = md.split("\n");
  const out: Array<{ url: string; line: number }> = [];
  const seen = new Set<string>();
  for (let i = 0; i < lines.length; i++) {
    const matches = lines[i].matchAll(URL_RE);
    for (const m of matches) {
      const url = m[0].replace(/[).,;]+$/, "");
      if (seen.has(url)) continue;
      seen.add(url);
      out.push({ url, line: i + 1 });
    }
  }
  return out;
}

export interface PaywallEvidence {
  /** CLI fails closed for URLs without an accessibility verdict. */
  requireVerification?: boolean;
  manifest?: ManifestEntry[];
  factCheck?: FactCheckResult;
  verified?: Array<{ url: string; finalUrl?: string; verdict: string }>;
}

export function validateDomains(md: string, evidence: PaywallEvidence = {}): DomainReport {
  const highlights = parseDestaques(md);
  const lines = md.split("\n");
  const markedUrls = lines.flatMap((text, i) => {
    const next = lines.slice(i + 1).find(line => line.trim());
    return next?.trim() === "Link pago." ? extractUrlsWithLines(text).map(e => e.url) : [];
  });
  const paidUrls = new Set([
    ...markedUrls,
    ...(evidence.manifest ?? []).filter(e => e.paywall_signals?.length).map(e => e.url),
    ...(evidence.verified ?? []).filter(e => e.verdict === "paywall").flatMap(e => [e.url, e.finalUrl ?? e.url]),
  ]);
  // Resolve section boundaries once; every URL occurrence uses its own line.
  let slot: number | undefined;
  const slots = lines.map(text => {
    const header = text.match(/^(?:\*\*)?DESTAQUE\s+([123])\s*\|/);
    if (header) slot = Number(header[1]);
    else if (/^---\s*$/.test(text) || /^\s*#{1,6}\s/.test(text)
      || /^\s*(?:\*\*)?(?:[^\p{L}\n]*)(?:RADAR|USE MELHOR|LANÇAMENTOS?|PESQUISAS?|OUTRAS NOTÍCIAS|VÍDEOS|É IA\?)(?:\b|(?=\s|\*|$))/u.test(text)) slot = undefined;
    return slot;
  });
  const permitted = (url: string, line: number): boolean => {
    const slot = slots[line - 1];
    const highlight = highlights.find(d => d.n === slot && d.url === url);
    if (!highlight || !/^Link pago\.(?:\r?\n|$)/.test(highlight.body)) return false;
    const source = evidence.manifest?.find(e => e.destaque === slot && e.url === url);
    if (source?.status !== "ok" || source.completeness !== "full") return false;
    const check = evidence.factCheck;
    // Edits after fact-check (including gate edits) require a fresh check.
    if (check?.content_hash?.newsletter !== hashContent(md)) return false;
    const claims = check.claims.filter(c => c.destaque === slot && c.sources.includes("newsletter"));
    return claims.length > 0 && claims.every(c => c.verdict === "SUSTAINED" && c.source_url === url && !c.primary_status)
      && claims.some(c => c.claim_type === "headline" && c.paywall_full_text_read === true
        && c.paywall_best_source === true && typeof c.paywall_source_reason === "string" && c.paywall_source_reason.trim().length > 0);
  };
  // No cross-section dedup: a valid highlight cannot hide a forbidden Radar occurrence.
  const urls = lines.flatMap((text, i) => extractUrlsWithLines(text).map(e => ({ ...e, line: i + 1 })));
  const paywall_violations: DomainViolation[] = [];
  const aggregator_violations: DomainViolation[] = [];

  for (const { url, line } of urls) {
    if (((isPaywall(url) || paidUrls.has(url)) && !permitted(url, line))
      || (evidence.requireVerification && !evidence.verified?.some(v => v.url === url || v.finalUrl === url) && !permitted(url, line))) {
      paywall_violations.push({ url, line, reason: "paywall" });
    } else if (isAggregator(url)) {
      // else-if: paywall tem precedência se ambos casarem (não acontece hoje
      // mas evita double-count se algum dia entrar overlap).
      aggregator_violations.push({ url, line, reason: "aggregator" });
    }
  }

  return {
    ok: paywall_violations.length === 0 && aggregator_violations.length === 0,
    paywall_violations,
    aggregator_violations,
  };
}

function main(): void {
  const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const mdArg = process.argv[2];
  if (!mdArg) {
    console.error("Uso: validate-domains.ts <md-path>");
    process.exit(2);
  }
  const mdPath = resolve(ROOT, mdArg);
  if (!existsSync(mdPath)) {
    console.error(`Arquivo não existe: ${mdPath}`);
    process.exit(2);
  }
  const md = readFileSync(mdPath, "utf8");
  const internal = resolve(dirname(mdPath), "_internal");
  const load = (file: string) => {
    const path = resolve(internal, file);
    return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
  };
  const report = validateDomains(md, {
    requireVerification: true,
    manifest: load("fact-check-sources/manifest.json"),
    factCheck: load("fact-check.json"),
    verified: load("link-verify-all.json"),
  });
  console.log(JSON.stringify(report, null, 2));

  if (!report.ok) {
    if (report.paywall_violations.length > 0) {
      console.error(`\n❌ ${report.paywall_violations.length} URL(s) atrás de paywall hard:`);
      for (const v of report.paywall_violations) {
        console.error(`  linha ${v.line}: ${v.url}`);
      }
    }
    if (report.aggregator_violations.length > 0) {
      console.error(`\n❌ ${report.aggregator_violations.length} URL(s) de agregador:`);
      for (const v of report.aggregator_violations) {
        console.error(`  linha ${v.line}: ${v.url}`);
      }
    }
    console.error(
      `\nSubstituir por fonte primária equivalente (ver editorial-rules.md §1).`,
    );
    process.exit(1);
  }
}

if (isMainModule(import.meta.url)) {
  main();
}
