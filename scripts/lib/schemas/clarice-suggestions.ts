/**
 * clarice-suggestions.ts — Schema Zod para _internal/02-clarice-suggestions.json
 *
 * Bug-driver histórico (#1012):
 *   Stage 2 mid-Clarice resume (humanização interrompida). Schema das
 *   sugestões varia se Clarice API mudar shape — silent skip de sugestões.
 *
 * Shape: array de { from, to, rule, explanation }
 * Entrada cortex atual: incorrect/replacement/title/description são normalizados
 * para esse shape; offset/length e demais metadados são preservados (#15269).
 *
 * Sobre `passthrough()`: from/to são obrigatórios (sem eles, sugestão é
 * inutilizável); rule/explanation são opcionais (Clarice API pode adicionar
 * metadata extra como "confidence", "source_rule_id" sem quebrar).
 */

import { z } from "zod";

export const ClariceSuggestionSchema = z.preprocess((raw) => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const item = raw as Record<string, unknown>;
  // Contrato cortex desde dezembro/2026; mantém metadata e o formato legado.
  return {
    ...item,
    from: item.from ?? item.incorrect,
    to: item.to ?? item.replacement,
    rule: item.rule ?? item.title,
    explanation: item.explanation ?? item.description,
  };
}, z.object({
  from: z.string(),
  to: z.string(),
  rule: z.string().optional(),
  explanation: z.string().optional(),
  offset: z.number().optional(),
  length: z.number().optional(),
}).passthrough());


export const ClariceSuggestionsSchema = z.array(ClariceSuggestionSchema);

/**
 * Tipo de UMA sugestão (singular) — fonte de verdade única (#2701 item 2 do
 * self-review #2700). `scripts/lib/diaria/clarice-chunk.ts` reusa este tipo como
 * `ClariceChunkSuggestion` em vez de declarar uma interface estruturalmente
 * duplicada, o que eliminou o `as ClariceChunkSuggestion[]` unsafe cast em
 * `scripts/clarice-correct.ts` — o array já validado por
 * `parseClariceSuggestions` (via Zod, com `.passthrough()`) é atribuível
 * diretamente sem cast.
 */
export type ClariceSuggestion = z.infer<typeof ClariceSuggestionSchema>;

export type ClariceSuggestions = z.infer<typeof ClariceSuggestionsSchema>;

/** Parse + valida 02-clarice-suggestions.json. */
export function parseClariceSuggestions(raw: unknown): ClariceSuggestions {
  return ClariceSuggestionsSchema.parse(raw);
}
