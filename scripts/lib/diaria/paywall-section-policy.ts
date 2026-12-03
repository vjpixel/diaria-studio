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
 * Fora desta fatia (resíduo declarado na PR): a confirmação dos fatos pelo
 * fact-checker contra o texto completo, a condição de "melhor fonte" e a
 * mudança do Stage 1/prompts que hoje descartam paywall antes de chegar aos
 * destaques. Enquanto o Stage 1 descartar, esta regra não muda nenhuma edição:
 * ela só deixa o validador pronto para a política nova.
 *
 * Puro (sem I/O): `scripts/validate-domains.ts` lê os arquivos e chama daqui.
 */

import { ALL_SECTION_NAMES_PATTERN, SECTIONS, sectionHeaderRegex } from "../section-naming.ts";

/** Linha que marca, para o leitor, que o link do destaque é pago (#12537). */
export const PAID_LINK_MARKER = "Link pago.";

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
  ctx: { markedDestaques: ReadonlySet<number>; manifest?: readonly PrefetchManifestEntry[] | null },
): PaywallPlacement {
  if (entry.section !== "destaque" || entry.destaque === null) {
    return { allowed: false, detail: `paywall proibido na seção ${entry.section} (#12537)` };
  }
  const missing: string[] = [];
  if (!ctx.markedDestaques.has(entry.destaque)) missing.push(`linha "${PAID_LINK_MARKER}" no destaque`);
  if (!hasFullTextEvidence(ctx.manifest, entry.destaque, entry.url)) {
    missing.push("texto completo da mesma URL no prefetch do fact-check");
  }
  if (missing.length === 0) return { allowed: true };
  return { allowed: false, detail: `destaque ${entry.destaque} com paywall sem ${missing.join(" e sem ")} (#12537)` };
}
