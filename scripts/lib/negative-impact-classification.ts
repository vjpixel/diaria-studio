/**
 * negative-impact-classification.ts (#17636)
 *
 * Classificação `negative_impact` de um destaque promovido no gate. Quem
 * classifica é o editor, por flag: nada aqui infere pelo texto da notícia.
 * Sem flag e sem tag booleana herdada do pool, o item fica marcado como sem
 * classificação, para o aviso `has-negative-impact-highlight` distinguir isso
 * de "nenhum destaque negativo".
 */

export const NEGATIVE_IMPACT_UNCLASSIFIED = "negative_impact_unclassified";

/** `sim`/`nao` da CLI; `undefined` quando a flag não veio. Outro valor lança. */
export function parseNegativeImpactFlag(raw: string | undefined, flag: string): boolean | undefined {
  if (raw === undefined) return undefined;
  if (raw === "sim") return true;
  if (raw === "nao") return false;
  throw new Error(`${flag} aceita "sim" ou "nao" (recebido: "${raw}")`);
}

export type NegativeImpactStatus = "sim" | "nao" | "sem_classificacao";

/** Grava a classificação (ou a marca de ausência) no highlight. Muta `highlight`. */
export function classifyPromotedHighlight(highlight: unknown, value: boolean | undefined): NegativeImpactStatus {
  const h = highlight as Record<string, unknown>;
  const article = h.article && typeof h.article === "object" ? (h.article as Record<string, unknown>) : null;
  const targets = article ? [h, article] : [h];
  const inherited = targets.some((t) => t.negative_impact === true)
    ? true
    : targets.some((t) => t.negative_impact === false)
      ? false
      : undefined;
  const effective = value ?? inherited;
  for (const t of targets) delete t[NEGATIVE_IMPACT_UNCLASSIFIED];
  if (value !== undefined) {
    delete h.negative_impact;
    (article ?? h).negative_impact = value;
  }
  if (effective === undefined) {
    (article ?? h)[NEGATIVE_IMPACT_UNCLASSIFIED] = true;
    return "sem_classificacao";
  }
  return effective ? "sim" : "nao";
}

/** Aviso para o `warnings[]` do script que promoveu sem classificação. */
export function unclassifiedWarning(position: number, title: string): string {
  return (
    `D${position} "${title}" promovido sem classificação de impacto negativo (#17636): ` +
    `conferir e gravar article.negative_impact (true ou false) nos dois 01-approved*.json.`
  );
}
