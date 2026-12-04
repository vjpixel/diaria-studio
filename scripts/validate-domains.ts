/**
 * validate-domains.ts (#701)
 *
 * Cross-check de URLs do MD final contra listas de:
 * - Paywalls hard (`scripts/lib/paywalls.ts`)
 * - Agregadores/roundups (`scripts/lib/aggregators.ts`)
 *
 * `editorial-rules.md:11-12` proíbe ambos. Antes deste script, só
 * self-validation do writer LLM e revisão visual do editor pegavam — sem
 * rede de segurança automática. `verify-accessibility.ts` checa HTTP
 * status, não domínio.
 *
 * Paywall por seção (#12537, decisão do editor de 02/12/2026): fora de
 * DESTAQUE segue proibido; em DESTAQUE é aceito só com a linha "Link pago." no
 * bloco e o texto completo da mesma URL no prefetch do fact-check
 * (`scripts/lib/diaria/paywall-section-policy.ts`). Sem manifest = violação,
 * como antes.
 *
 * Uso:
 *   npx tsx scripts/validate-domains.ts <md-path> [--manifest <manifest.json>] [--pre-fact-check]
 *
 * `--pre-fact-check` (#12537): no Stage 2, destaque pago passa só com a linha
 * "Link pago."; texto completo e fact-check são cobrados no Stage 4. Link pago
 * = domínio de `paywalls.ts` ou veredito `paywall` em
 * `{dir do md}/_internal/link-verify-all.json`.
 *
 * `--manifest` default: `{dir do md}/_internal/fact-check-sources/manifest.json`
 * quando existir.
 *
 * Exit codes:
 *   0  Nenhum paywall ou agregador encontrado
 *   1  ≥1 URL bloqueada — newsletter NÃO pode publicar como está
 *   2  Erro de leitura
 *
 * Output JSON em stdout: { ok, paywall_violations[], aggregator_violations[] }
 */

import { readFileSync, existsSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isPaywall } from "./lib/paywalls.ts";
import { isAggregator } from "./lib/aggregators.ts";
import { isMainModule } from "./lib/cli-args.ts";
import {
  evaluatePaywallPlacement,
  extractUrlsWithSections,
  normalizeUrlForMatch,
  paidLinkMarkedDestaques,
  type NewsletterSectionKind,
  type PrefetchManifestEntry,
} from "./lib/diaria/paywall-section-policy.ts";

const URL_RE = /https?:\/\/[^\s)\]>]+/g;

export interface DomainViolation {
  url: string;
  line: number;
  reason: "paywall" | "aggregator";
  /** (#12537) Seção onde a URL apareceu. */
  section?: NewsletterSectionKind;
  /** (#12537) O que faltou para o paywall ser aceito (só em `reason: "paywall"`). */
  detail?: string;
}

export interface ValidateDomainsOptions {
  /** (#12537) `fact-check-sources/manifest.json` do prefetch dos destaques. */
  manifest?: readonly PrefetchManifestEntry[] | null;
  /**
   * (#12537, resíduo) Veredito do Stage 1 por URL (`link-verify-all.json`):
   * `paywall` conta como link pago mesmo fora de `paywalls.ts` (paywall
   * detectado por marcador na página, ex. wired.com).
   */
  verdictOf?: (url: string) => string | undefined;
  /**
   * (#12537, resíduo) Antes do fact-check (Stage 2): destaque pago passa só
   * com a linha `Link pago.`; o texto completo e a confirmação dos fatos são
   * cobrados no Stage 4 (invariante `paywall-destaque-conditions`). Fora de
   * destaque segue violação.
   */
  preFactCheck?: boolean;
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

export function validateDomains(md: string, opts: ValidateDomainsOptions = {}): DomainReport {
  // (#12537) Por ocorrência em cada bloco: a mesma URL num destaque e no RADAR
  // é avaliada nas duas seções — liberar no destaque não libera no RADAR.
  const urls = extractUrlsWithSections(md);
  const markedDestaques = paidLinkMarkedDestaques(md);
  const paywall_violations: DomainViolation[] = [];
  const aggregator_violations: DomainViolation[] = [];
  const aggregatorSeen = new Set<string>();

  for (const entry of urls) {
    const { url, line, section } = entry;
    if (isPaywall(url) || opts.verdictOf?.(url) === "paywall") {
      const placement = evaluatePaywallPlacement(entry, {
        markedDestaques,
        manifest: opts.manifest,
        requireFullText: !opts.preFactCheck,
      });
      if (!placement.allowed) {
        paywall_violations.push({ url, line, reason: "paywall", section, detail: placement.detail });
      }
    } else if (isAggregator(url)) {
      // else-if: paywall tem precedência se ambos casarem (não acontece hoje
      // mas evita double-count se algum dia entrar overlap). Agregador é
      // proibido em qualquer seção: conta 1 vez por URL, como antes do #12537.
      if (aggregatorSeen.has(url)) continue;
      aggregatorSeen.add(url);
      aggregator_violations.push({ url, line, reason: "aggregator", section });
    }
  }

  return {
    ok: paywall_violations.length === 0 && aggregator_violations.length === 0,
    paywall_violations,
    aggregator_violations,
  };
}

/**
 * (#12537) Lê o manifest do prefetch. Ausente → null (destaque com paywall
 * fica sem evidência e vira violação). Ilegível ou fora do formato → lança:
 * o chamador decide se é erro (path explícito) ou ausência (default).
 */
export function readPrefetchManifest(path: string): PrefetchManifestEntry[] | null {
  if (!existsSync(path)) return null;
  const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
  if (!Array.isArray(parsed)) throw new Error(`manifest não é um array: ${path}`);
  return parsed as PrefetchManifestEntry[];
}

/**
 * (#12537) Veredito por URL do `link-verify-all.json` (url e finalUrl).
 * Ausente/ilegível = sem veredito (o domínio de `paywalls.ts` segue valendo).
 */
export function readVerdictLookup(path: string): (url: string) => string | undefined {
  const map = new Map<string, string>();
  try {
    if (existsSync(path)) {
      const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
      if (Array.isArray(raw)) {
        for (const v of raw as Array<{ url?: unknown; finalUrl?: unknown; verdict?: unknown }>) {
          if (!v || typeof v.verdict !== "string") continue;
          for (const u of [v.url, v.finalUrl]) if (typeof u === "string") map.set(normalizeUrlForMatch(u), v.verdict);
        }
      }
    }
  } catch {
    // sem veredito
  }
  return (url: string) => map.get(normalizeUrlForMatch(url));
}

function main(): void {
  const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const args = process.argv.slice(2);
  const manifestFlag = args.indexOf("--manifest");
  const manifestArg = manifestFlag >= 0 ? args[manifestFlag + 1] : undefined;
  if (manifestFlag >= 0 && !manifestArg) {
    console.error("Uso: validate-domains.ts <md-path> [--manifest <manifest.json>]");
    process.exit(2);
  }
  const mdArg = args.find((a, i) => !a.startsWith("--") && (manifestFlag < 0 || i !== manifestFlag + 1));
  // --pre-fact-check (#12537): Stage 2, antes do prefetch/fact-check do Stage 4.
  if (!mdArg) {
    console.error("Uso: validate-domains.ts <md-path> [--manifest <manifest.json>]");
    process.exit(2);
  }
  const mdPath = resolve(ROOT, mdArg);
  if (!existsSync(mdPath)) {
    console.error(`Arquivo não existe: ${mdPath}`);
    process.exit(2);
  }
  const md = readFileSync(mdPath, "utf8");

  let manifest: PrefetchManifestEntry[] | null = null;
  if (manifestArg) {
    const manifestPath = resolve(ROOT, manifestArg);
    if (!existsSync(manifestPath)) {
      console.error(`Manifest não existe: ${manifestPath}`);
      process.exit(2);
    }
    try {
      manifest = readPrefetchManifest(manifestPath);
    } catch (e) {
      console.error(`Manifest ilegível: ${(e as Error).message}`);
      process.exit(2);
    }
  } else {
    const defaultPath = join(dirname(mdPath), "_internal", "fact-check-sources", "manifest.json");
    try {
      manifest = readPrefetchManifest(defaultPath);
    } catch (e) {
      // Default ilegível = sem evidência: destaque com paywall segue violação.
      console.error(`⚠️  ${defaultPath} ilegível, ignorado (${(e as Error).message})`);
    }
  }

  const report = validateDomains(md, {
    manifest,
    verdictOf: readVerdictLookup(join(dirname(mdPath), "_internal", "link-verify-all.json")),
    preFactCheck: args.includes("--pre-fact-check"),
  });
  console.log(JSON.stringify(report, null, 2));

  if (!report.ok) {
    if (report.paywall_violations.length > 0) {
      console.error(`\n❌ ${report.paywall_violations.length} URL(s) atrás de paywall hard:`);
      for (const v of report.paywall_violations) {
        console.error(`  linha ${v.line}: ${v.url}${v.detail ? ` — ${v.detail}` : ""}`);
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
