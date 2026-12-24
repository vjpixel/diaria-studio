/**
 * bill-concepts.ts (#16636)
 *
 * Um projeto de lei tem vários nomes na imprensa, e as checagens de repetição
 * por título não os uniam: o RADAR "Marco da IA: o que pode mudar..." (261224)
 * repetiu fatos do D3 de 261218 sem nenhum aviso. Aqui cada projeto vira UM
 * conceito, tratado como evidência suficiente por `checkSecondaryThemes`
 * (`check-highlight-themes.ts`) e `dedup-candidate-pairs.ts`. Só aviso: nada é
 * removido, desdobramento com fato novo segue legítimo.
 *
 * Projeto novo: acrescentar uma entrada com as variantes do nome.
 */

import { PL_2338_VARIANTS_RE } from "./entities/pl-2338.ts";

export interface BillConcept {
  id: string;
  label: string;
  /** Casa sobre texto sem acento. */
  re: RegExp;
}

export const BILL_CONCEPTS: readonly BillConcept[] = [
  { id: "pl-2338", label: "Marco da IA (PL 2338)", re: PL_2338_VARIANTS_RE },
];

/** Projetos de lei citados no texto. @pure */
export function billConceptsIn(text: string): BillConcept[] {
  const folded = text.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ");
  return BILL_CONCEPTS.filter((c) => c.re.test(folded));
}
