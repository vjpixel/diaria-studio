/**
 * monthly-subject.ts (#14709)
 *
 * O assunto da mensal não leva mês e ano: `diar.ia.br | {ângulo}`, nunca
 * `diar.ia.br | Novembro 2026 — {ângulo}`. Fonte única do detector, usada pelo
 * lint do draft (`lint-monthly-draft.ts`) e pelo `publish-monthly.ts`, que
 * confere também o assunto ditado pelo editor em `_internal/02-chosen-subject.txt`
 * (esse arquivo tem precedência sobre o draft e não passa pelo lint).
 */

/** Mês por extenso seguido do ano ("Novembro 2026", "novembro de 2026",
 * "Novembro/2026"). Mês sozinho não conta: o pedido é tirar o par mês + ano. */
export const MONTH_YEAR_RE =
  /(?<!\p{L})(janeiro|fevereiro|mar[çc]o|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro)(?:\s+de\s+|\s*\/\s*|\s+)20\d{2}(?!\d)/iu;

/** Trecho "mês ano" encontrado no assunto, ou `null` se não houver. */
export function findSubjectMonthYear(subject: string): string | null {
  return subject.match(MONTH_YEAR_RE)?.[0] ?? null;
}
