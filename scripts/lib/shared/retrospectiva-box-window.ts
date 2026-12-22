/**
 * scripts/lib/shared/retrospectiva-box-window.ts (#16106)
 *
 * Janela da caixa da Retrospectiva do Mês (`retrospectiva-apoiadores.md`) na
 * diária: só sai nas edições do dia 1 ao dia 15 do mês. Pedido do editor na
 * 261222 (a caixa de novembro saiu em 22/12 porque o pin do slot 2,
 * `boxes_divulgacao_auto.pinned_slots: [2]`, não tem prazo e ninguém rodou
 * `update-retrospectiva-box.ts --unpin`): "a caixa da Retrospectiva nunca entra
 * depois do dia 15 do mês".
 *
 * A regra vive no código, não no pin: vale com o pin ativo, com o arquivo
 * apontado à mão num slot, ou com um `expires:` mais largo no header. Quem
 * consome é `select-boxes-by-clicks.ts` (a caixa deixa de ser candidata, pinada
 * ou fallback, igual a uma caixa com `expires:` vencido) e o invariante
 * `box-retrospectiva-apos-dia-15` do Stage 4.
 */

/** Arquivo do box da Retrospectiva (slot 2, alterna com o Artigo Especial, #9474). */
export const RETROSPECTIVA_BOX_FILENAME = "retrospectiva-apoiadores.md";

/** Último dia do mês (da edição, inclusive) em que a caixa ainda pode sair. */
export const RETROSPECTIVA_BOX_LAST_DAY = 15;

/**
 * Pura: `true` quando `file` é a caixa da Retrospectiva e o dia da edição
 * (`editionIsoDate`, `AAAA-MM-DD`, data civil BRT) é maior que 15. Data ausente
 * ou malformada → `false` (sem referência não há como julgar, nunca lança).
 */
export function isRetrospectivaBoxBlockedForEdition(
  file: string | null | undefined,
  editionIsoDate: string | null | undefined,
): boolean {
  if (file !== RETROSPECTIVA_BOX_FILENAME || !editionIsoDate) return false;
  const m = /^\d{4}-\d{2}-(\d{2})$/.exec(editionIsoDate);
  if (!m) return false;
  return Number(m[1]) > RETROSPECTIVA_BOX_LAST_DAY;
}
