/**
 * paywall-verdicts.ts (#12537)
 *
 * Leitura do `_internal/link-verify-all.json` (vereditos do Stage 1) como
 * lookup por URL normalizada (url e finalUrl), para o predicado único de
 * "pago" (`isPaidUrl`/`isPaidHighlightArticle` em `paywall-section-policy.ts`).
 *
 * Arquivo ausente = sem veredito (o domínio de `paywalls.ts` segue valendo),
 * sem erro. Arquivo presente e ilegível (JSON quebrado, raiz que não é array)
 * devolve `error`: o chamador o mostra como warning explícito, nunca engole
 * (um veredito `paywall` perdido deixaria link pago passar como aberto).
 */

import { existsSync, readFileSync } from "node:fs";
import { normalizeUrlForMatch } from "./paywall-section-policy.ts";

export interface VerdictLookupLoad {
  lookup: (url: string) => string | undefined;
  /** null = lido (ou ausente) sem problema; string = motivo do arquivo ilegível. */
  error: string | null;
}

export function loadVerdictLookup(path: string): VerdictLookupLoad {
  const map = new Map<string, string>();
  const lookup = (url: string) => map.get(normalizeUrlForMatch(url));
  if (!existsSync(path)) return { lookup, error: null };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch (e) {
    return { lookup, error: `${path} ilegível (${(e as Error).message}); vereditos paywall do Stage 1 ignorados` };
  }
  if (!Array.isArray(raw)) {
    return { lookup, error: `${path} não é um array de vereditos; vereditos paywall do Stage 1 ignorados` };
  }
  for (const v of raw as Array<{ url?: unknown; finalUrl?: unknown; verdict?: unknown }>) {
    if (!v || typeof v.verdict !== "string") continue;
    for (const u of [v.url, v.finalUrl]) if (typeof u === "string") map.set(normalizeUrlForMatch(u), v.verdict);
  }
  return { lookup, error: null };
}
