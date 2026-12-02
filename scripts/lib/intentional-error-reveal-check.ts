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
import { REVEAL_EXPLICIT_OPENING_RE, REVEAL_HINT_RE } from "./newsletter-parse.ts";

/** Teto do trecho conferido: o reveal é um parágrafo só, nunca o e-mail inteiro. */
const REVEAL_MAX_CHARS = 600;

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
 * Pure: parágrafos do e-mail (HTML ou texto). Fim de bloco HTML (`</p>`,
 * `</div>`, `</td>`, `<br>`, cabeçalhos, itens) vira quebra de parágrafo, para
 * o reveal nunca se juntar ao texto do bloco seguinte (#14512, achado 4).
 */
function emailParagraphs(emailText: string): string[] {
  const withBreaks = emailText
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<br\s*\/?>/gi, "\n\n")
    .replace(/<\/(?:p|div|td|th|tr|table|li|ul|ol|h[1-6]|blockquote|section)\s*>/gi, "\n\n")
    .replace(/<[^>]*>/g, " ");
  return decodeBasicEntities(withBreaks)
    .split(/\n\s*\n/)
    .map((p) => p.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

/** Verbo de 1ª pessoa com que o reveal conta o erro ("escrevi", "coloquei"). */
const REVEAL_VERB_RE = /\b(?:escrevi|coloquei|afirmei)\b/i;

/**
 * Mecânica do reveal, nas formas que o template prevê
 * (`context/templates/newsletter.md`, seção ERRO INTENCIONAL): "escrevi X
 * onde/quando o correto é Y", "coloquei X onde deveria ser Y".
 */
const REVEAL_MECHANICS_RE =
  /\b(?:escrevi|coloquei|afirmei)\b[\s\S]*(?:\bcorret[oa]s?\b|\bcerto\b|\bdeveria\s+ser\b)|\bo\s+(?:correto|certo)\s+(?:é|era|seria)(?![\p{L}\p{N}])/iu;

/** Abertura que o renderer reconhece: a explícita ou a de fallback (#1859). */
const EXPLICIT_OPENING_RE = new RegExp(
  `${REVEAL_EXPLICIT_OPENING_RE.source}|^Na edi[çc][ãa]o anterior`,
  "i",
);

export interface RevealParagraph {
  text: string;
  /**
   * true quando a abertura é uma das que o renderer aceita
   * (`pickErroIntencionalReveal`: "Na última edição" ou palavra-gancho temporal,
   * `REVEAL_HINT_RE`). false: o parágrafo tem a mecânica do reveal ("escrevi X
   * onde o correto é Y") mas a abertura não foi reconhecida — conferir contra a
   * edição anterior seria chute, então o check devolve `unverifiable`.
   */
  recognized: boolean;
}

/**
 * Pure: acha o parágrafo do reveal do erro intencional no texto do e-mail
 * entregue (HTML ou texto), com tags removidas e espaços colapsados. Sem
 * reveal → null.
 *
 * Reconhece as mesmas aberturas que `pickErroIntencionalReveal`
 * (newsletter-parse) aceita: prefixo "Na última edição"/"Na edição anterior",
 * ou parágrafo com palavra-gancho temporal (`REVEAL_HINT_RE`: "ontem", "duas
 * edições", "passada"…) e a mecânica do reveal. A mecânica é exigida no
 * fallback porque no e-mail o parágrafo não vem isolado no bloco ERRO
 * INTENCIONAL: sem ela, "Resultado da última edição: 40%" passaria por reveal.
 */
export function findRevealParagraph(emailText: string): RevealParagraph | null {
  const paragraphs = emailParagraphs(emailText);
  const cap = (t: string) => t.slice(0, REVEAL_MAX_CHARS);
  const explicit = paragraphs.find((p) => EXPLICIT_OPENING_RE.test(p));
  if (explicit) return { text: cap(explicit), recognized: true };
  const hinted = paragraphs.find(
    (p) => REVEAL_HINT_RE.test(p) && REVEAL_MECHANICS_RE.test(p) && !/^Nessa\s+edi[çc][ãa]o/i.test(p),
  );
  if (hinted) return { text: cap(hinted), recognized: true };
  const unrecognized = paragraphs.find(
    (p) => REVEAL_VERB_RE.test(p) && REVEAL_MECHANICS_RE.test(p) && !/^Nessa\s+edi[çc][ãa]o/i.test(p),
  );
  if (unrecognized) return { text: cap(unrecognized), recognized: false };
  return null;
}

/** Compat: texto do parágrafo do reveal reconhecido, ou null. */
export function extractRevealWindow(emailText: string): string | null {
  const r = findRevealParagraph(emailText);
  return r && r.recognized ? r.text : null;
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

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Pure: `value` aparece em `haystack` como termo inteiro — sem letra ou número
 * colado dos dois lados. Sem a fronteira, "9" casava dentro de "1990" (#14512,
 * achado 1).
 */
export function containsTerm(haystack: string, value: string): boolean {
  const re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(norm(value))}(?![\\p{L}\\p{N}])`, "u");
  return re.test(norm(haystack));
}

/**
 * Tamanho mínimo de um termo entre aspas do reveal registrado para contar
 * como valor esperado (review da PR #14592): palavra curta e comum entre
 * aspas ("a", "de") confirmaria quase qualquer reveal. Número fica fora do
 * piso: "9" no lugar de "8" é um erro factual legítimo.
 */
export const QUOTED_TERM_MIN_CHARS = 3;

/** Pure: termos entre aspas (retas ou curvas) de um reveal registrado, só os
 * com `QUOTED_TERM_MIN_CHARS`+ caracteres ou numéricos. */
export function quotedTerms(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/["“”]([^"“”\n]{1,80})["“”]/g)) {
    const v = m[1].trim();
    const numeric = /^\d+(?:[.,]\d+)*%?$/.test(v);
    if ((v.length >= QUOTED_TERM_MIN_CHARS || (v.length > 0 && numeric)) && !out.includes(v)) out.push(v);
  }
  return out;
}

/**
 * Pure: confere o reveal do e-mail contra a entrada da edição ANTERIOR do
 * jsonl. A entrada da edição atual (`edition`) nunca participa: o erro dela
 * mora no corpo, e confundir os dois foi o falso positivo do #14512.
 *
 * Bate quando o `wrong_value` ou o `correct_value` de alguma entrada anterior
 * do concurso (`is_feature` e não `no_error`) aparece no parágrafo do reveal
 * como termo inteiro (case-insensitive). Também conta o campo `reveal`
 * registrado (#14582): o texto inteiro dele no e-mail confirma, e os termos
 * entre aspas dele entram como valores (é onde o valor errado mora no jsonl
 * real, que quase nunca tem `wrong_value`).
 */
export function checkRevealAgainstPreviousEdition(
  emailText: string,
  edition: string,
  errors: IntentionalError[],
): RevealCheck {
  const found = findRevealParagraph(emailText);
  if (found === null) {
    return { status: "no_reveal", previous_edition: null, detail: "e-mail sem reveal do erro intencional" };
  }
  if (!found.recognized) {
    return {
      status: "unverifiable",
      previous_edition: null,
      detail:
        "e-mail tem parágrafo com cara de reveal mas a abertura não é reconhecida " +
        `como referência à edição anterior; trecho: "${found.text.slice(0, 160)}"`,
    };
  }
  const reveal = found.text;
  const prev = previousEditionEntries(errors, edition);
  const values: string[] = [];
  const storedReveals: string[] = [];
  // Só a entrada do concurso conta (#14512, achado 3): linhas `is_feature:
  // false` (erro acidental registrado) e `no_error` não são o erro revelado.
  for (const e of prev.entries) {
    if (e.is_feature !== true || e.no_error === true) continue;
    for (const v of [e.wrong_value, e.correct_value]) {
      if (typeof v === "string" && v.trim().length > 0) values.push(v.trim());
    }
    // #14582: no jsonl real quase nenhuma linha tem `wrong_value`; o valor
    // errado mora no `reveal` registrado ("escrevi \"X\" onde o correto é
    // \"Y\""). Os termos entre aspas dele entram como valores, e o reveal
    // inteiro, quando o e-mail o traz igual, confirma sozinho.
    if (typeof e.reveal === "string" && e.reveal.trim().length > 0) {
      storedReveals.push(e.reveal.trim());
      for (const v of quotedTerms(e.reveal)) if (!values.includes(v)) values.push(v);
    }
  }
  const exact = storedReveals.find((r) => norm(reveal).includes(norm(r)));
  if (prev.edition !== null && exact) {
    return {
      status: "confirmed",
      previous_edition: prev.edition,
      detail: `reveal igual ao registrado para a edição anterior ${prev.edition}`,
    };
  }
  if (prev.edition === null || values.length === 0) {
    return {
      status: "unverifiable",
      previous_edition: prev.edition,
      detail:
        prev.edition === null
          ? "nenhuma edição anterior registrada em intentional-errors.jsonl para conferir o reveal"
          : storedReveals.length > 0
            ? `reveal registrado para a edição anterior ${prev.edition} não encontrado no e-mail ` +
              `(sem wrong_value/correct_value nem termo entre aspas para conferir); registrado: "${storedReveals[0].slice(0, 160)}"`
            : `entrada do concurso da edição anterior ${prev.edition} sem wrong_value/correct_value para conferir o reveal`,
    };
  }
  const hit = values.find((v) => containsTerm(reveal, v));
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
