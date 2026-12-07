/**
 * monthly-subject.ts (#14709)
 *
 * O assunto da mensal não leva mês e ano: `diar.ia.br | {ângulo}`, nunca
 * `diar.ia.br | Novembro 2026 — {ângulo}`. Fonte única do detector, usada pelo
 * lint do draft (`lint-monthly-draft.ts`) e pelo `publish-monthly.ts`, que
 * confere também o assunto ditado pelo editor em `_internal/02-chosen-subject.txt`
 * (esse arquivo tem precedência sobre o draft e não passa pelo lint).
 */

export const MONTHLY_SUBJECT_MAX_CHARS = 70;

/** Mês por extenso ou abreviado seguido do ano ("Novembro 2026", "novembro de 2026",
 * "Novembro/2026", "Nov 2026", "nov/26", "nov de 26"). Mês sozinho não conta: o pedido é
 * tirar o par mês + ano. Ano de 2 dígitos só depois de separador explícito (`/` ou ` de `):
 * com espaço puro, "Dez 10 ferramentas" e "Set 12 lançamentos" são contagem, não ano (#14780). */
export const MONTH_YEAR_RE =
  /(?<!\p{L})(janeiro|fevereiro|mar[çc]o|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro|jan|fev|mar|abr|mai|jun|jul|ago|set|out|nov|dez)\.?(?:(?:\s+de\s+|\s*\/\s*)(?:20\d{2}|\d{2})|\s+20\d{2})(?![\p{L}\d])/iu;

/** Trecho "mês ano" encontrado no assunto, ou `null` se não houver. */
export function findSubjectMonthYear(subject: string): string | null {
  return subject.match(MONTH_YEAR_RE)?.[0] ?? null;
}
