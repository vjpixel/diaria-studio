/**
 * paywall-section-policy.ts (#12537, Etapa 2 — fatia do validador)
 *
 * Regra de paywall POR SEÇÃO, decidida pelo editor em 02/12/2026 (comentário
 * na #12537): link atrás de paywall (`scripts/lib/paywalls.ts`) continua
 * proibido em USE MELHOR, RADAR, LANÇAMENTOS, VÍDEOS e fora de seção; em
 * DESTAQUE passa a ser permitido, desde que:
 *
 *   1. o link venha marcado para o leitor com a linha literal
 *      `PAID_LINK_MARKER` ("Link pago.") dentro do bloco do destaque
 *      (sem markdown e sem seta, restrições do corpo da issue); e
 *   2. o prefetch do fact-check (`prefetchHighlightSources`,
 *      `_internal/fact-check-sources/manifest.json`) tenha baixado o artigo
 *      INTEIRO dessa mesma URL para esse mesmo destaque: entrada `status: "ok"`
 *      com `completeness: "full"`. Prévia de paywall (`"preview"`), entrada
 *      sem `completeness` (manifest anterior ao detector do #12648/#12817),
 *      URL diferente ou manifest ausente não liberam (fail-closed).
 *
 * Resíduo (PR do `develop/fix-12537`): o Stage 1 mantém o artigo pago como
 * candidato a destaque (`highlight_only`) e o tira do pool; o stitch garante a
 * marcação (`ensurePaidLinkMarker`); a condição 1 ganhou a confirmação do
 * fact-checker (`evaluateFactCheckConfirmation`) e a condição 2, a melhor
 * fonte (`findBetterSources`), ambas cobradas no invariante
 * `paywall-destaque-conditions` do Stage 4.
 *
 * Puro (sem I/O): `scripts/validate-domains.ts` e o invariante lêem os
 * arquivos e chamam daqui.
 */

import { ALL_SECTION_NAMES_PATTERN, SECTIONS, sectionHeaderRegex } from "../section-naming.ts";
import { isInlineLinkLine } from "../inline-link.ts";

/** Linha que marca, para o leitor, que o link do destaque é pago (#12537). */
export const PAID_LINK_MARKER = "Link pago.";

/** true se a linha (sem espaços nas pontas) é a marcação `Link pago.`. */
export function isPaidLinkMarkerLine(line: string): boolean {
  return line.trim() === PAID_LINK_MARKER;
}

/**
 * (#12537, resíduo) O artigo de um destaque é pago? Fontes do sinal, qualquer
 * uma basta: domínio de paywall hard (`isPaywallUrl`, injetado para a lib não
 * depender de `paywalls.ts`), veredito `paywall` do `verify-accessibility`
 * gravado no artigo (`verify_verdict`), a marca `highlight_only` que o Stage 1
 * põe nesses artigos, ou o veredito da URL em `link-verify-all.json`
 * (`verdictOf`). Aceita o artigo cru ou o item de highlight (`{ article }`).
 */
export function isPaidHighlightArticle(
  item: unknown,
  deps: { isPaywallUrl: (url: string) => boolean; verdictOf?: (url: string) => string | undefined },
): boolean {
  if (!item || typeof item !== "object") return false;
  const wrapped = (item as { article?: unknown }).article;
  const a = (wrapped && typeof wrapped === "object" ? wrapped : item) as {
    url?: unknown;
    verify_verdict?: unknown;
    highlight_only?: unknown;
  };
  if (a.verify_verdict === "paywall" || a.highlight_only === true) return true;
  const url = typeof a.url === "string" ? a.url : typeof (item as { url?: unknown }).url === "string" ? (item as { url: string }).url : "";
  if (!url) return false;
  return deps.isPaywallUrl(url) || deps.verdictOf?.(url) === "paywall";
}

/**
 * (#12537, resíduo) Garante a linha `Link pago.` no draft de UM destaque,
 * logo depois do bloco de títulos (`[Título](URL)`, 1 ou 3 opções) e antes do
 * 1º parágrafo do corpo, separada por linha em branco (template #245).
 * Idempotente: draft que já traz a linha em qualquer posição volta igual.
 * Draft sem header de destaque ou sem título em link volta igual (o stitch não
 * inventa estrutura; o invariante do Stage 4 pega a falta da marcação).
 */
export function ensurePaidLinkMarker(draft: string): string {
  const lines = draft.split("\n");
  if (lines.some(isPaidLinkMarkerLine)) return draft;
  const headerIdx = lines.findIndex((l) => DESTAQUE_HEADER_RE.test(l.trim()));
  if (headerIdx === -1) return draft;
  let lastTitle = -1;
  for (let i = headerIdx + 1; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t === "") continue;
    if (isInlineLinkLine(t)) {
      lastTitle = i;
      continue;
    }
    break;
  }
  if (lastTitle === -1) return draft;
  const out = [...lines.slice(0, lastTitle + 1), "", PAID_LINK_MARKER, ...lines.slice(lastTitle + 1)];
  // Mantém exatamente 1 linha em branco entre a marcação e o corpo.
  const afterIdx = lastTitle + 3;
  if (afterIdx < out.length && out[afterIdx].trim() !== "") out.splice(afterIdx, 0, "");
  return out.join("\n");
}

/** Claim do `fact-check.json` no recorte que a condição 1 lê. */
export interface FactCheckClaimLike {
  destaque: number | string;
  verdict: string;
  sources?: readonly string[];
  source_url?: string;
  primary_status?: string;
}

/**
 * (#12537, condição 1) O fact-checker confirmou os fatos do destaque `n`
 * contra o texto completo da URL paga? Exige ao menos 1 claim da newsletter
 * desse destaque e TODOS `SUSTAINED`, com `source_url` = a própria URL paga
 * (claim sustentado só por fonte adicional não conta: o leitor clica na paga)
 * e sem ressalva `primary_status`. Conservador por desenho: INFERRED,
 * DIVERGENT, NOT_FOUND e SOURCE_UNREACHABLE reprovam.
 */
export function evaluateFactCheckConfirmation(
  claims: readonly FactCheckClaimLike[] | null | undefined,
  destaque: number,
  url: string,
): PaywallPlacement {
  if (!claims) return { allowed: false, detail: "sem fact-check.json da edição" };
  const target = normalizeUrlForMatch(url);
  const own = claims.filter(
    (c) =>
      c != null &&
      Number(c.destaque) === destaque &&
      (!Array.isArray(c.sources) || c.sources.length === 0 || c.sources.includes("newsletter")),
  );
  if (own.length === 0) return { allowed: false, detail: `fact-check sem claim do destaque ${destaque}` };
  const bad = own.filter(
    (c) =>
      c.verdict !== "SUSTAINED" ||
      typeof c.source_url !== "string" ||
      normalizeUrlForMatch(c.source_url) !== target ||
      (c.primary_status !== undefined && c.primary_status !== null),
  );
  if (bad.length > 0) {
    const verdicts = [...new Set(bad.map((c) => c.verdict))].join(", ");
    return {
      allowed: false,
      detail: `${bad.length} de ${own.length} claim(s) do destaque ${destaque} sem confirmação contra o texto completo da URL paga (${verdicts})`,
    };
  }
  return { allowed: true };
}

/** Fonte alternativa da mesma história (cluster) que vence a paga. */
export interface BetterSource {
  url: string;
  kind: "oficial" | "gratuita";
}

/**
 * (#12537, condição 2) Fontes da MESMA história (`cluster_sources` do
 * destaque) que vencem a paga: oficial (#10162) que não esteja marcada como
 * paga nem bloqueada, ou cobertura gratuita com veredito `accessible`. Lista
 * vazia = a paga é a melhor fonte disponível. Conservador: o cluster já é
 * "mesma história" (`cluster-sources.ts`), então qualquer gratuita acessível
 * conta como equivalente; o editor decide no gate se não for.
 */
export function findBetterSources(
  clusterUrls: readonly string[],
  deps: {
    isPaywallUrl: (url: string) => boolean;
    isOfficialUrl: (url: string) => boolean;
    verdictOf: (url: string) => string | undefined;
  },
): BetterSource[] {
  const out: BetterSource[] = [];
  const seen = new Set<string>();
  for (const url of clusterUrls) {
    if (typeof url !== "string" || !/^https?:\/\//.test(url)) continue;
    const key = normalizeUrlForMatch(url);
    if (seen.has(key)) continue;
    seen.add(key);
    if (deps.isPaywallUrl(url)) continue;
    const verdict = deps.verdictOf(url);
    if (verdict === "paywall") continue;
    if (deps.isOfficialUrl(url) && verdict !== "blocked" && verdict !== "error") {
      out.push({ url, kind: "oficial" });
    } else if (verdict === "accessible") {
      out.push({ url, kind: "gratuita" });
    }
  }
  return out;
}

export type NewsletterSectionKind =
  | "destaque"
  | "use_melhor"
  | "radar"
  | "lancamento"
  | "video"
  | "other";

export interface SectionedUrl {
  url: string;
  /** Linha 1-indexed da PRIMEIRA ocorrência da URL dentro do bloco. */
  line: number;
  section: NewsletterSectionKind;
  /** Número do destaque (1-3) quando `section === "destaque"`; senão null. */
  destaque: number | null;
}

/** Entrada mínima do `fact-check-sources/manifest.json` que a regra lê. */
export interface PrefetchManifestEntry {
  destaque: number;
  url: string;
  status: string;
  completeness?: string;
}

const URL_RE = /https?:\/\/[^\s)\]>]+/g;
const DESTAQUE_HEADER_RE = /^\s*(?:\*\*)?DESTAQUE\s+(\d+)(?:\s*\||\s*(?:\*\*)?\s*$)/i;
const SECTION_HEADER_RE = sectionHeaderRegex(ALL_SECTION_NAMES_PATTERN, { capture: "name", flags: "u" });
const SECTION_RULE_RE = /^---\s*$/;

function bucketForSectionName(name: string): NewsletterSectionKind {
  for (const s of SECTIONS) {
    if (new RegExp(`^(?:${s.pattern})$`, "u").test(name)) return s.bucket;
  }
  return "other";
}

/** Normaliza a URL para comparar a do MD com a do manifest (barra final, www, caixa do host). */
export function normalizeUrlForMatch(url: string): string {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\./, "").toLowerCase();
    const path = u.pathname.replace(/\/+$/, "");
    return `${host}${path}${u.search}`;
  } catch {
    return url.trim();
  }
}

/**
 * Varre o MD linha a linha e devolve cada URL com a seção em que aparece.
 * `---` encerra o bloco corrente (o que vem depois, sem header, é "other").
 * Dedup por (URL, bloco): as 3 opções de título de um destaque repetem a URL e
 * contam como 1; a mesma URL num destaque e no RADAR conta nas duas seções.
 */
export function extractUrlsWithSections(md: string): SectionedUrl[] {
  const lines = md.split("\n");
  const out: SectionedUrl[] = [];
  const seen = new Set<string>();
  let section: NewsletterSectionKind = "other";
  let destaque: number | null = null;
  let block = 0;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const t = raw.trim();
    if (SECTION_RULE_RE.test(t)) {
      section = "other";
      destaque = null;
      block++;
      continue;
    }
    const dm = DESTAQUE_HEADER_RE.exec(t);
    if (dm) {
      section = "destaque";
      destaque = Number(dm[1]);
      block++;
    } else {
      const sm = SECTION_HEADER_RE.exec(t);
      if (sm) {
        section = bucketForSectionName(sm[1]);
        destaque = null;
        block++;
      }
    }
    for (const m of raw.matchAll(URL_RE)) {
      const url = m[0].replace(/[).,;]+$/, "");
      const key = `${block}\u0000${url}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ url, line: i + 1, section, destaque });
    }
  }
  return out;
}

/** Destaques (números) cujo bloco traz a linha `PAID_LINK_MARKER`. */
export function paidLinkMarkedDestaques(md: string): Set<number> {
  const marked = new Set<number>();
  let destaque: number | null = null;
  for (const raw of md.split("\n")) {
    const t = raw.trim();
    if (SECTION_RULE_RE.test(t)) {
      destaque = null;
      continue;
    }
    const dm = DESTAQUE_HEADER_RE.exec(t);
    if (dm) {
      destaque = Number(dm[1]);
      continue;
    }
    if (SECTION_HEADER_RE.test(t)) {
      destaque = null;
      continue;
    }
    if (destaque !== null && t === PAID_LINK_MARKER) marked.add(destaque);
  }
  return marked;
}

/**
 * true só se o manifest do prefetch tem o artigo INTEIRO desta URL para este
 * destaque (`status: "ok"` + `completeness: "full"`).
 */
export function hasFullTextEvidence(
  manifest: readonly PrefetchManifestEntry[] | null | undefined,
  destaque: number,
  url: string,
): boolean {
  const target = normalizeUrlForMatch(url);
  return (manifest ?? []).some(
    (e) =>
      e != null &&
      e.destaque === destaque &&
      e.status === "ok" &&
      e.completeness === "full" &&
      typeof e.url === "string" &&
      normalizeUrlForMatch(e.url) === target,
  );
}

export type PaywallPlacement =
  | { allowed: true }
  | { allowed: false; detail: string };

/**
 * Decide se uma URL JÁ RECONHECIDA como paywall pode ficar onde está.
 * Fora de destaque: nunca. Em destaque: marcação + texto completo no prefetch.
 */
export function evaluatePaywallPlacement(
  entry: SectionedUrl,
  ctx: {
    markedDestaques: ReadonlySet<number>;
    manifest?: readonly PrefetchManifestEntry[] | null;
    /** false = só a marcação (Stage 2, antes do fact-check). Default true. */
    requireFullText?: boolean;
  },
): PaywallPlacement {
  if (entry.section !== "destaque" || entry.destaque === null) {
    return { allowed: false, detail: `paywall proibido na seção ${entry.section} (#12537)` };
  }
  const missing: string[] = [];
  if (!ctx.markedDestaques.has(entry.destaque)) missing.push(`linha "${PAID_LINK_MARKER}" no destaque`);
  if (ctx.requireFullText !== false && !hasFullTextEvidence(ctx.manifest, entry.destaque, entry.url)) {
    missing.push("texto completo da mesma URL no prefetch do fact-check");
  }
  if (missing.length === 0) return { allowed: true };
  return { allowed: false, detail: `destaque ${entry.destaque} com paywall sem ${missing.join(" e sem ")} (#12537)` };
}
