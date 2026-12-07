/**
 * paywall-section-policy.ts (#12537, Etapa 2 — fatia do validador)
 *
 * Regra de paywall POR SEÇÃO, decidida pelo editor em 02/12/2026 (comentário
 * na #12537): link atrás de paywall (`scripts/lib/paywalls.ts`) continua
 * proibido em USE MELHOR, RADAR, LANÇAMENTOS, VÍDEOS e fora de seção; em
 * DESTAQUE passa a ser permitido, desde que cumpra as 3 condições (mesma
 * numeração do invariante `paywall-destaque-conditions` do Stage 4):
 *
 *   1. Lido inteiro: o prefetch do fact-check (`prefetchHighlightSources`,
 *      `_internal/fact-check-sources/manifest.json`) baixou o artigo INTEIRO
 *      dessa mesma URL para esse mesmo destaque (`status: "ok"` +
 *      `completeness: "full"`, `hasFullTextEvidence`) e o fact-checker
 *      confirmou os fatos contra ele (`evaluateFactCheckConfirmation`).
 *      Prévia de paywall (`"preview"`), entrada sem `completeness` (manifest
 *      anterior ao detector do #12648/#12817), URL diferente ou manifest
 *      ausente não liberam (fail-closed).
 *   2. Melhor fonte: nenhuma fonte da mesma história é oficial ou gratuita
 *      com veredito `accessible` (`findBetterSources`).
 *   3. Link marcado: a linha literal `PAID_LINK_MARKER` ("Link pago.") dentro
 *      do bloco do destaque (sem markdown e sem seta, restrições do corpo da
 *      issue).
 *
 * "Pago" tem uma definição só: `isPaidUrl` (URL) e `isPaidHighlightArticle`
 * (artigo/highlight), usados pelo Stage 1, Etapa 2, stitch, validate-domains
 * e o invariante do Stage 4. O Stage 1 mantém o artigo pago como candidato a
 * destaque (`highlight_only`) e o tira do pool; o stitch garante a marcação
 * (`ensurePaidLinkMarker`).
 *
 * Puro (sem I/O): `scripts/validate-domains.ts` e o invariante lêem os
 * arquivos e chamam daqui.
 */

import { ALL_SECTION_NAMES_PATTERN, SECTIONS, sectionHeaderRegex } from "../section-naming.ts";
import { isInlineLinkLine, parseInlineLink } from "../inline-link.ts";
import { PAID_LINK_MARKER, isPaidLinkMarkerLine } from "../shared/paid-link-marker.ts";

export { PAID_LINK_MARKER, isPaidLinkMarkerLine };

/** Sinais externos de "pago" por URL (injetados: a lib não lê arquivo). */
export interface PaidLinkDeps {
  /** Domínio de paywall hard (`paywalls.ts`: `isPaywall`). */
  isPaywallUrl: (url: string) => boolean;
  /** Veredito do Stage 1 por URL (`link-verify-all.json`). */
  verdictOf?: (url: string) => string | undefined;
}

/**
 * (#12537) A URL é paga? Domínio de `paywalls.ts` ou veredito `paywall` do
 * Stage 1. Predicado único por URL: Stage 1, validate-domains, stitch e o
 * invariante do Stage 4 chamam daqui.
 */
export function isPaidUrl(url: string, deps: PaidLinkDeps): boolean {
  if (typeof url !== "string" || url === "") return false;
  return deps.isPaywallUrl(url) || deps.verdictOf?.(url) === "paywall";
}

/**
 * (#12537) O artigo é pago? A marca `highlight_only` do Stage 1, o veredito
 * `paywall` gravado no artigo (`verify_verdict`) ou `isPaidUrl` da URL dele.
 * Aceita o artigo cru, o item de highlight ou o runner-up (`{ article }`, com
 * fallback para o `url` de fora).
 */
export function isPaidHighlightArticle(item: unknown, deps: PaidLinkDeps): boolean {
  if (!item || typeof item !== "object") return false;
  const wrapped = (item as { article?: unknown }).article;
  const a = (wrapped && typeof wrapped === "object" ? wrapped : item) as {
    url?: unknown;
    verify_verdict?: unknown;
    highlight_only?: unknown;
  };
  if (a.verify_verdict === "paywall" || a.highlight_only === true) return true;
  const url = typeof a.url === "string" ? a.url : typeof (item as { url?: unknown }).url === "string" ? (item as { url: string }).url : "";
  return isPaidUrl(url, deps);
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

/**
 * (#12537) URL do título de UM destaque no draft: o 1º `[Título](URL)` depois
 * do header `DESTAQUE N`. null se não houver header ou título em link.
 */
export function destaqueTitleUrl(draft: string): string | null {
  const lines = draft.split("\n");
  const headerIdx = lines.findIndex((l) => DESTAQUE_HEADER_RE.test(l.trim()));
  if (headerIdx === -1) return null;
  for (let i = headerIdx + 1; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t === "") continue;
    return parseInlineLink(t)?.url ?? null;
  }
  return null;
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

/** Resultado da condição 2: quem vence a paga e quem ficou sem veredito. */
export interface BetterSourcesResult {
  /** Fontes com veredito `accessible` que vencem a paga. Vazio = a paga é a melhor. */
  better: BetterSource[];
  /**
   * Fontes oficiais (#10162) da mesma história sem veredito `accessible` do
   * Stage 1 (sem veredito ou com veredito inconclusivo, como `anti_bot` e
   * `uncertain`, #14790): não vencem a paga (acessibilidade não provada), mas
   * o gate mostra como warning para o editor conferir. `blocked`/`error` não
   * entram.
   */
  unverifiedOfficial: string[];
}

/** #14790: vereditos de fonte oficial que não abre; não geram warning. */
const OFFICIAL_DEAD_VERDICTS: ReadonlySet<string> = new Set(["blocked", "error"]);

/**
 * (#12537, condição 2) Fontes da MESMA história (`cluster_sources` do
 * destaque) que vencem a paga: oficial ou cobertura gratuita, as duas só com
 * veredito `accessible` (oficial sem veredito, ou com veredito inconclusivo,
 * vai para `unverifiedOfficial`, nunca conta como vencedora). `better` vazio = a paga é a melhor fonte
 * disponível. Conservador: o cluster já é "mesma história"
 * (`cluster-sources.ts`), então qualquer gratuita acessível conta como
 * equivalente; o editor decide no gate se não for.
 */
export function findBetterSources(
  clusterUrls: readonly string[],
  deps: {
    isPaywallUrl: (url: string) => boolean;
    isOfficialUrl: (url: string) => boolean;
    verdictOf: (url: string) => string | undefined;
  },
): BetterSourcesResult {
  const better: BetterSource[] = [];
  const unverifiedOfficial: string[] = [];
  const seen = new Set<string>();
  for (const url of clusterUrls) {
    if (typeof url !== "string" || !/^https?:\/\//.test(url)) continue;
    const key = normalizeUrlForMatch(url);
    if (seen.has(key)) continue;
    seen.add(key);
    if (isPaidUrl(url, deps)) continue;
    const verdict = deps.verdictOf(url);
    const official = deps.isOfficialUrl(url);
    if (verdict === "accessible") better.push({ url, kind: official ? "oficial" : "gratuita" });
    // #14790: oficial com veredito inconclusivo (`anti_bot`, `uncertain`,
    // `video`, ...) também vai para o warning. Só `blocked`/`error` (fonte que
    // de fato não abre) ficam de fora; antes ela sumia sem aviso.
    else if (official && !OFFICIAL_DEAD_VERDICTS.has(verdict ?? "")) unverifiedOfficial.push(url);
  }
  return { better, unverifiedOfficial };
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
 * URL do TÍTULO de cada destaque da edição inteira (`02-reviewed.md`): a 1ª
 * linha não vazia depois do header `DESTAQUE N`, lida como `destaqueTitleUrl`
 * lê um draft. `null` = título sem link. Destaque ausente fica fora do mapa.
 * Usado pelo invariante do Stage 4 para decidir como o stitch (#14823).
 */
export function destaqueTitleUrls(md: string): Map<number, string | null> {
  const out = new Map<number, string | null>();
  let pending: number | null = null;
  for (const raw of md.split("\n")) {
    const t = raw.trim();
    const dm = DESTAQUE_HEADER_RE.exec(t);
    if (dm) {
      pending = Number(dm[1]);
      continue;
    }
    if (pending === null || t === "") continue;
    if (SECTION_RULE_RE.test(t) || SECTION_HEADER_RE.test(t)) {
      out.set(pending, null);
      pending = null;
      continue;
    }
    out.set(pending, parseInlineLink(t)?.url ?? null);
    pending = null;
  }
  if (pending !== null) out.set(pending, null);
  return out;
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
