/**
 * Janela de pesquisa default, em dias (#16603).
 *
 * Fonte única de `stage-0-run.ts` e `stage-1-run.ts` quando o caller não passa
 * `--window-days`. Fixa em 4, igual às skills `/diaria-1-pesquisa` e
 * `/diaria-edicao` (#1751): com 3 (o antigo default de quarta a sexta) itens
 * de um dia inteiro se perdiam em silêncio.
 */
export const DEFAULT_WINDOW_DAYS = 4;
