/**
 * validate-domain-diversity.ts (#5735, gate GATE-BLOCKING desde #5813)
 *
 * Regra editorial: uma edição tem no máximo 2 URLs do mesmo domínio
 * registrável (eTLD+1), contando TODOS os links EDITORIAIS da edição
 * somados — destaques (D1/D2/D3) + RADAR + USE MELHOR + LANÇAMENTOS + vídeo,
 * não por seção. Ver `context/editorial-rules.md` (seção de links) para o
 * texto completo da regra e o racional.
 *
 * Mesmo contrato de `scripts/validate-lancamentos.ts`/`validate-domains.ts`:
 * lê um MD, extrai URLs com número de linha, agrupa por domínio registrável
 * (`scripts/lib/registrable-domain.ts` — `blog.openai.com` e `openai.com`
 * contam como o mesmo domínio, sem allowlist de exceção pra plataformas).
 *
 * #5813: hosts NÃO-editoriais (`scripts/lib/ctr-utils.ts` →
 * `isNonEditorialHost`/`NON_EDITORIAL_HOST_FAMILIES` — rodapé, crédito de
 * imagem, link de casa) são excluídos ANTES do agrupamento. Sem isso, o
 * rodapé fixo da própria diar.ia.br (Cursos/Livros/Arquivo/É IA?/posts
 * relacionados — 6-8 links pra subdomínios *.diar.ia.br em toda edição)
 * acusava violação em 100% das edições, o que tornaria este check
 * GATE-BLOCKING inviável (bloquearia o Stage 4 sempre). Reusa o mesmo
 * conceito já usado pra excluir ruído não-editorial do cálculo de CTR
 * (#4839) — mesma definição de "link de casa/rodapé", propósito adjacente
 * (diversidade de domínio EDITORIAL, não contagem de todo link do arquivo).
 *
 * Uso:
 *   npx tsx scripts/validate-domain-diversity.ts <md-path>
 *   npx tsx scripts/validate-domain-diversity.ts <md-path> --max 3   # override (default 2)
 *
 * Exit codes:
 *   0  Nenhum domínio excede o limite
 *   1  ≥1 domínio com mais URLs que o limite — newsletter NÃO pode publicar como está
 *   2  Erro de leitura/uso
 *
 * Output JSON em stdout: { ok, max_per_domain, violations[] }
 *
 * Integração: chamado como script separado GATE-BLOCKING em
 * `.claude/agents/orchestrator-stage-4.md` §4c.2, mesmo padrão de
 * `validate-lancamentos.ts` (fora do agregador `lint-newsletter-md.ts`).
 */

import { readFileSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { extractUrlsWithLines } from "./validate-domains.ts";
import { editorialDomain, DEFAULT_MAX_PER_DOMAIN } from "./lib/domain-diversity.ts";
import { parseArgs as parseCliArgs, isMainModule } from "./lib/cli-args.ts";

export { DEFAULT_MAX_PER_DOMAIN };

export interface DomainDiversityViolation {
  domain: string;
  urls: Array<{ url: string; line: number }>;
}

export interface DomainDiversityReport {
  ok: boolean;
  max_per_domain: number;
  violations: DomainDiversityViolation[];
}

/**
 * Agrupa URLs (já extraídas com linha) por domínio registrável e reporta
 * qualquer grupo que exceda `maxPerDomain`. URLs que não parseiam (host
 * inválido) são ignoradas — mesma postura fail-soft de `validate-domains.ts`
 * pro que não é uma URL http(s) reconhecível. Hosts não-editoriais (#5813 —
 * `isNonEditorialHost`: rodapé/link de casa/crédito de imagem, ex:
 * *.diar.ia.br, linkedin.com, apoia.se) são excluídos ANTES do agrupamento —
 * o cap mede diversidade de FONTE editorial, não todo link do arquivo.
 * @pure
 */
export function validateDomainDiversity(
  md: string,
  maxPerDomain: number = DEFAULT_MAX_PER_DOMAIN,
): DomainDiversityReport {
  return groupDomainViolations(extractUrlsWithLines(md), maxPerDomain);
}

/** Agrupamento de `validateDomainDiversity` sobre entradas já extraídas. @pure */
function groupDomainViolations(
  urls: Array<{ url: string; line: number }>,
  maxPerDomain: number,
): DomainDiversityReport {
  const byDomain = new Map<string, Array<{ url: string; line: number }>>();

  for (const entry of urls) {
    const domain = editorialDomain(entry.url); // não-editorial (#5813) ou inválida → null
    if (!domain) continue;
    const list = byDomain.get(domain) ?? [];
    list.push(entry);
    byDomain.set(domain, list);
  }

  const violations: DomainDiversityViolation[] = [];
  for (const [domain, entries] of byDomain) {
    if (entries.length > maxPerDomain) {
      violations.push({ domain, urls: entries });
    }
  }
  // Ordem determinística no report (o Map preserva ordem de inserção, que já
  // é a ordem de aparição no texto — mas ordenar por domínio deixa o output
  // estável entre rodadas com a mesma composição em ordem diferente).
  violations.sort((a, b) => a.domain.localeCompare(b.domain));

  return { ok: violations.length === 0, max_per_domain: maxPerDomain, violations };
}

export interface DestaqueChangeDiversityInput {
  /** `02-reviewed.md` como fica DEPOIS da troca (o que o gate do Stage 4 vai ler). */
  md: string;
  edition: string;
  position: 1 | 2 | 3;
  /** URL que a troca pôs no destaque. */
  newUrl: string;
  /** Outras fontes da mesma história (`cluster_sources`, `extras.json`) — candidatas a link alternativo. */
  alternatives?: string[];
  /** Caminho do MD, só para o comando de conferência. */
  mdPath: string;
  maxPerDomain?: number;
  /**
   * #14824: URLs que ainda vão entrar no MD (o destaque rebaixado, que o swap
   * manda incluir na seção de pool depois). Contam na diversidade como se já
   * estivessem lá; sem isso o estouro só aparece no Stage 4, depois do `sim`.
   */
  pendingUrls?: string[];
  /**
   * #14824: link pago (`isPaidUrl` de `paywall-section-policy.ts`). Fonte
   * alternativa paga nunca é sugerida: seguir a sugestão dispararia o
   * `paywall-destaque-conditions` no Stage 4.
   */
  isPaidUrl?: (url: string) => boolean;
}

/** Linha das URLs projetadas (`pendingUrls`), que ainda não estão no MD. */
const PENDING_LINE = 0;

function urlCompareKey(url: string): string {
  return url.trim().replace(/#.*$/, "").replace(/\/+$/, "").toLowerCase();
}

/**
 * #16431: URL como argumento literal no comando sugerido. Aspas simples valem
 * igual em bash e PowerShell; o único caractere que as fecharia (`'`, e no
 * PowerShell também as aspas curvas) vai percent-encoded, o que mantém a URL.
 * @pure
 */
export function quoteUrlArg(url: string): string {
  return `'${url.replace(/['\u2018\u2019\u201A\u201B]/g, (c) => (c === "'" ? "%27" : encodeURIComponent(c)))}'`;
}

/**
 * #14727: passos gate-blocking de diversidade de domínio (#5735) a anunciar
 * logo depois de promover/trocar um destaque (`swap-destaque.ts`,
 * `swap-destaque-link.ts`), em vez de o editor só descobrir no
 * `stage4-post-edit-checks.ts`, já depois do `sim`. Vazio quando o MD passa.
 *
 * Para o domínio da URL nova, sugere a 1ª fonte alternativa da mesma história
 * (`alternatives`) cujo domínio não estoura o limite com a troca, com o
 * comando `swap-destaque-link.ts` pronto.
 * @pure
 */
export function domainDiversityStepsAfterDestaqueChange(input: DestaqueChangeDiversityInput): string[] {
  const max = input.maxPerDomain ?? DEFAULT_MAX_PER_DOMAIN;
  const entries = extractUrlsWithLines(input.md);
  const inMd = new Set(entries.map((e) => urlCompareKey(e.url)));
  for (const url of input.pendingUrls ?? []) {
    const key = urlCompareKey(url);
    if (inMd.has(key)) continue; // já está no MD: não conta 2×
    inMd.add(key);
    entries.push({ url, line: PENDING_LINE });
  }
  const report = groupDomainViolations(entries, max);
  if (report.ok) return [];

  const counts = new Map<string, number>();
  for (const { url } of entries) {
    const d = editorialDomain(url);
    if (d) counts.set(d, (counts.get(d) ?? 0) + 1);
  }
  const where = (u: { url: string; line: number }): string =>
    u.line === PENDING_LINE ? `${u.url} (rebaixado, ainda a incluir no pool)` : String(u.line);
  const newDomain = editorialDomain(input.newUrl);
  const newKey = urlCompareKey(input.newUrl);
  const check = `Conferir depois: npx tsx scripts/validate-domain-diversity.ts ${input.mdPath}`;

  return report.violations.map((v) => {
    const head =
      `Diversidade de domínio (#5735, gate-blocking no Stage 4): ${v.domain} aparece ${v.urls.length}× na edição ` +
      `(limite ${max}) — linhas ${v.urls.map(where).join(", ")}.`;
    if (v.domain !== newDomain) {
      return `${head} Substituir um dos excedentes por link de outro domínio. ${check}`;
    }
    const seen = new Set<string>([newKey]);
    const viable: string[] = [];
    for (const alt of input.alternatives ?? []) {
      const key = urlCompareKey(alt);
      if (seen.has(key)) continue;
      seen.add(key);
      const d = editorialDomain(alt);
      if (!d || d === v.domain) continue;
      if ((counts.get(d) ?? 0) + 1 > max) continue;
      if (input.isPaidUrl?.(alt)) continue; // #14824: fonte paga nunca é sugerida
      viable.push(alt);
    }
    if (viable.length === 0) {
      return (
        `${head} A troca do D${input.position} (${input.newUrl}) pôs a edição acima do limite e não há fonte da mesma ` +
        `história em outro domínio no cluster/extras (aberta) — trocar o link do D${input.position} por outra fonte ` +
        `(swap-destaque-link.ts) ou substituir outro item de ${v.domain}. ${check}`
      );
    }
    const others = viable.slice(1, 3);
    return (
      `${head} A troca do D${input.position} (${input.newUrl}) pôs a edição acima do limite. Fonte da mesma história ` +
      `em outro domínio: ${viable[0]} — npx tsx scripts/swap-destaque-link.ts --edition ${input.edition} ` +
      `--destaque d${input.position} --url ${quoteUrlArg(viable[0])}` +
      (others.length > 0 ? ` (outras: ${others.join(", ")})` : "") +
      `. ${check}`
    );
  });
}

/** CLI exportada para os runners (#14599, `scripts/lib/cli-in-process.ts`); `argv` default = `process.argv.slice(2)`. */
export function main(argv: string[] = process.argv.slice(2)): void {
  const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const { values, positional } = parseCliArgs(argv);
  const mdArg = values["md"] ?? positional[0];
  if (!mdArg) {
    console.error("Uso: validate-domain-diversity.ts <md-path> [--max N]");
    process.exit(2);
  }
  const mdPath = resolve(ROOT, mdArg);
  if (!existsSync(mdPath)) {
    console.error(`Arquivo não existe: ${mdPath}`);
    process.exit(2);
  }
  const maxPerDomain = values["max"] ? Number(values["max"]) : DEFAULT_MAX_PER_DOMAIN;
  if (!Number.isFinite(maxPerDomain) || maxPerDomain < 1) {
    console.error(`--max inválido: ${values["max"]}`);
    process.exit(2);
  }

  const md = readFileSync(mdPath, "utf8");
  const report = validateDomainDiversity(md, maxPerDomain);
  console.log(JSON.stringify(report, null, 2));

  if (!report.ok) {
    console.error(`\n❌ ${report.violations.length} domínio(s) excedem o limite de ${maxPerDomain} URL(s) por edição:`);
    for (const v of report.violations) {
      console.error(`  ${v.domain} (${v.urls.length} URLs):`);
      for (const u of v.urls) {
        console.error(`    linha ${u.line}: ${u.url}`);
      }
    }
    console.error(
      `\nSubstituir os excedentes por link de outro domínio (ver editorial-rules.md → "no máximo ${maxPerDomain} URLs do mesmo domínio").`,
    );
    process.exit(1);
  }
}

if (isMainModule(import.meta.url)) {
  main();
}
