/**
 * intentional-error-reveal-check.ts (#14512)
 *
 * O e-mail de uma edição carrega DOIS erros intencionais diferentes:
 *   - o erro plantado no corpo, que é da edição ATUAL;
 *   - o reveal ("Na última edição, escrevi X onde o correto é Y"), que conta o
 *     erro da edição ANTERIOR.
 *
 * Na 261130 o `review-test-email` comparou o reveal ("ChatPGT", da 261127) com
 * a entrada de HOJE em `data/intentional-errors.jsonl` ("Claudi") e devolveu um
 * `intentional_error_mismatch` falso. Este módulo tira essa escolha do prompt:
 * o reveal é sempre conferido contra a entrada da edição anterior registrada
 * no jsonl, nunca contra a da edição atual.
 *
 * Tudo aqui é puro (sem I/O); `scripts/lint-test-email.ts` consome.
 */

import type { IntentionalError } from "./intentional-errors.ts";

/** Janela de texto, a partir do início do reveal, em que os valores são procurados. */
const REVEAL_WINDOW_CHARS = 300;

/**
 * Pure: entradas do jsonl da edição registrada imediatamente ANTES de
 * `edition` (maior AAMMDD menor que ela). AAMMDD de 6 dígitos ordena como
 * string. Edição sem nenhuma anterior registrada → `{ edition: null, entries: [] }`.
 *
 * Usa a maior edição registrada, não `edition - 1 dia`: edições só saem em dia
 * útil (a anterior da 261130, segunda, é a 261127, sexta).
 */
export function previousEditionEntries(
  errors: IntentionalError[],
  edition: string,
): { edition: string | null; entries: IntentionalError[] } {
  let prev: string | null = null;
  for (const e of errors) {
    if (typeof e.edition !== "string" || !/^\d{6}$/.test(e.edition)) continue;
    if (e.edition >= edition) continue;
    if (prev === null || e.edition > prev) prev = e.edition;
  }
  if (prev === null) return { edition: null, entries: [] };
  return { edition: prev, entries: errors.filter((e) => e.edition === prev) };
}

function decodeBasicEntities(s: string): string {
  return s
    .replace(/&nbsp;/gi, " ")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&ldquo;|&rdquo;/gi, '"')
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&");
}

/**
 * Pure: acha o reveal do erro intencional no texto do e-mail entregue (HTML ou
 * texto) e devolve a janela de texto que começa nele, com tags removidas e
 * espaços colapsados. Sem reveal → null.
 *
 * Reconhece as aberturas que `extractRevealParagraph` (newsletter-parse) aceita
 * como referência à edição anterior: "Na última edição", "Na edição anterior".
 */
export function extractRevealWindow(emailText: string): string | null {
  const plain = decodeBasicEntities(emailText.replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ");
  const m = /\bNa (?:última|ultima) edição\b|\bNa edição anterior\b/i.exec(plain);
  if (!m) return null;
  return plain.slice(m.index, m.index + REVEAL_WINDOW_CHARS).trim();
}

export type RevealCheckStatus =
  /** Não há reveal no e-mail: nada a conferir. */
  | "no_reveal"
  /** O reveal cita o valor errado ou o correto da edição anterior. */
  | "confirmed"
  /** Sem entrada anterior com `wrong_value`/`correct_value` para conferir. */
  | "unverifiable"
  /** A entrada anterior tem valores e nenhum aparece no reveal. */
  | "mismatch";

export interface RevealCheck {
  status: RevealCheckStatus;
  /** Edição contra a qual o reveal foi conferido (a anterior), quando houver. */
  previous_edition: string | null;
  detail: string;
}

function norm(s: string): string {
  return s.normalize("NFC").toLowerCase().replace(/[“”"]/g, '"').replace(/\s+/g, " ").trim();
}

/**
 * Pure: confere o reveal do e-mail contra a entrada da edição ANTERIOR do
 * jsonl. A entrada da edição atual (`edition`) nunca participa: o erro dela
 * mora no corpo, e confundir os dois foi o falso positivo do #14512.
 *
 * Bate quando o `wrong_value` ou o `correct_value` de alguma entrada anterior
 * aparece na janela do reveal (case-insensitive).
 */
export function checkRevealAgainstPreviousEdition(
  emailText: string,
  edition: string,
  errors: IntentionalError[],
): RevealCheck {
  const reveal = extractRevealWindow(emailText);
  if (reveal === null) {
    return { status: "no_reveal", previous_edition: null, detail: "e-mail sem reveal do erro intencional" };
  }
  const prev = previousEditionEntries(errors, edition);
  const values: string[] = [];
  for (const e of prev.entries) {
    for (const v of [e.wrong_value, e.correct_value]) {
      if (typeof v === "string" && v.trim().length > 0) values.push(v.trim());
    }
  }
  if (prev.edition === null || values.length === 0) {
    return {
      status: "unverifiable",
      previous_edition: prev.edition,
      detail:
        prev.edition === null
          ? "nenhuma edição anterior registrada em intentional-errors.jsonl para conferir o reveal"
          : `entrada da edição anterior ${prev.edition} sem wrong_value/correct_value para conferir o reveal`,
    };
  }
  const haystack = norm(reveal);
  const hit = values.find((v) => haystack.includes(norm(v)));
  if (hit) {
    return {
      status: "confirmed",
      previous_edition: prev.edition,
      detail: `reveal cita "${hit}", da edição anterior ${prev.edition}`,
    };
  }
  return {
    status: "mismatch",
    previous_edition: prev.edition,
    detail:
      `reveal não cita nenhum valor da edição anterior ${prev.edition} ` +
      `(${values.map((v) => `"${v}"`).join(", ")}); trecho: "${reveal.slice(0, 160)}"`,
  };
}
