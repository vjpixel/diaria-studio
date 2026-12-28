/**
 * lint-checks/destaque-title-walk.ts (#2693 item 1)
 *
 * Parser compartilhado para percorrer um bloco DESTAQUE e coletar as linhas
 * candidatas a título, extraído para eliminar a duplicação entre
 * `countTitlesPerHighlight` (titles-per-highlight.ts) e `extractAllTitles`
 * (title-normalization.ts) — os dois andavam com lógica de "walk + break"
 * quase idêntica, mantida sincronizada só por comentário ("mesmo critério
 * do parseDestaques").
 *
 * `title-length.ts` continua com parser PRÓPRIO (não migrado aqui): não usa
 * `looksLikeTitleOption`, porque precisa medir títulos de 60+ chars que ele
 * rejeitaria como corpo. Os dois compartilham `startsLikeLinkOption`, a regra
 * de onde começa o corpo depois de um título com link (#17387/#17398).
 *
 * Contrato: dado o índice da linha de header (`HIGHLIGHT_HEADER_RE` já
 * validado pelo chamador) e a `category` extraída do header, percorre as
 * linhas seguintes até o primeiro terminator:
 *   - linha de URL (`URL_LINE_RE`)
 *   - "Por que isso importa:" (`WHY_MATTERS_LINE_RE`)
 *   - próximo header DESTAQUE (`HIGHLIGHT_HEADER_RE`)
 *   - section break `---` (`SECTION_BREAK_LINE_RE`)
 *   - header de seção secundária que NÃO seja a própria categoria
 *     (`SECTION_HEADER_LINE_RE && t !== category`)
 *   - depois de um título com link, linha que não começa em "[" nem repete a
 *     categoria (#17398).
 *   - linha plain-text que não parece título (`isTitleCandidate`) — encerra a
 *     coleta em vez de virar título.
 *
 * ## Decisão consciente (#2778): `t !== category` também vale para `extractAllTitles`
 *
 * Este guard existia SÓ em `countTitlesPerHighlight` (titles-per-highlight.ts)
 * antes do #2693 consolidar os dois walkers aqui. `extractAllTitles`
 * (title-normalization.ts) tinha sua própria cópia do walk sem essa exceção —
 * a consolidação em #2693 fez `extractAllTitles` herdar o guard como efeito
 * colateral da extração, não como decisão deliberada.
 *
 * Avaliado no #2778: manter a exceção em `extractAllTitles` é o comportamento
 * CORRETO, e a decisão é ficar assim. Motivo: sem o guard, uma linha de corpo
 * que por acaso repete o nome da categoria do destaque (ex: destaque
 * categorizado como "LANÇAMENTOS" com uma linha solta "LANÇAMENTOS" no corpo,
 * antes do terminador real — URL ou "Por que isso importa:") seria
 * erroneamente tratada como header de seção secundária e encerraria a coleta
 * PREMATURAMENTE. Isso faria `extractAllTitles` (e por extensão
 * `checkTitlePublisherSuffix`/`checkTitleTrailingPeriod`) parar de enxergar
 * qualquer título real que viesse DEPOIS dessa linha solta — um falso-negativo
 * silencioso nos lints de título (#2664/#2672). Ver regressão em
 * `test/title-normalization.test.ts` ("category do destaque == seção
 * secundária real").
 *
 * Cada linha não-vazia que não bate nenhum terminator vira um título:
 *   - inline link (`[título](url)`) → título = texto do link.
 *   - inline link com texto residual colado (`[título](url) resto`) → título
 *     = texto do link, `resto` descartado (#6743 — ver nota abaixo).
 *   - plain-text (formato legado, ou opção com link malformado) → título =
 *     linha inteira, só se `isTitleCandidate(linha)` retornar true.
 *
 * ## Fix (#6743): fallback pra `parseInlineLinkWithTrailing` antes do break
 *
 * Uma opção de título com link válido mas ALGUM texto colado depois dele
 * (anotação de fonte, resíduo de correção do Clarice/humanizador — mesmo
 * cenário de "Drive pull reformata `[Título](url)` + resumo" que motivou
 * `parseInlineLinkWithTrailing` em `inline-link.ts`) rejeitava em
 * `parseInlineLink` (link "puro" exige nada depois) e caía no fallback
 * plain-text: `isTitleCandidate` roda sobre a linha INTEIRA, que ainda
 * contém a URL — sempre > 60 chars, então SEMPRE falha, e o `break`
 * resultante descarta não só essa linha malformada mas **todas as opções de
 * título seguintes** (2 destaque de 3, achado ao vivo #6743, edição 260830:
 * painel do Studio mostrou 1 opção de título em vez de 3). A partir daqui, uma
 * linha que bate `parseInlineLinkWithTrailing` também vira título (usando só
 * a parte do link, ignorando o resto) — mesmo tratamento incondicional do
 * inline link puro, sem passar por `isTitleCandidate`.
 */

import { parseInlineLink, parseInlineLinkWithTrailing } from "../inline-link.ts";
import {
  HIGHLIGHT_HEADER_RE,
  URL_LINE_RE,
  SECTION_BREAK_LINE_RE,
  SECTION_HEADER_LINE_RE,
  WHY_MATTERS_LINE_RE,
  startsLikeLinkOption,
} from "./highlight-parsing.ts";

export interface DestaqueTitleLine {
  /** Título extraído (texto do inline link, ou a linha plain-text inteira). */
  title: string;
  /** Número de linha no markdown original (1-based). */
  line: number;
}

export interface DestaqueTitleWalkResult {
  titles: DestaqueTitleLine[];
  /** Índice (0-based, em `lines`) da linha que terminou a coleta — o chamador retoma daqui. */
  nextIndex: number;
}

/**
 * Percorre o corpo de um bloco DESTAQUE a partir de `startIndex` (a linha
 * IMEDIATAMENTE após o header) e coleta títulos.
 *
 * @param lines - Todas as linhas do markdown (já split por "\n").
 * @param startIndex - Índice (0-based) da 1ª linha após o header DESTAQUE.
 * @param category - Categoria extraída do header (grupo 2 de `HIGHLIGHT_HEADER_RE`),
 *   usada para não quebrar a coleta caso uma linha de corpo repita o texto da categoria.
 * @param isTitleCandidate - Filtro para linhas plain-text (formato legado ou
 *   link malformado): retorna `false` para encerrar a coleta (linha de corpo).
 *   Inline links NUNCA passam por este filtro (sempre viram título).
 */
export function walkDestaqueTitles(
  lines: string[],
  startIndex: number,
  category: string,
  isTitleCandidate: (line: string) => boolean,
): DestaqueTitleWalkResult {
  const titles: DestaqueTitleLine[] = [];
  let j = startIndex;
  let hasLinkTitle = false;
  while (j < lines.length) {
    const t = lines[j].trim();
    if (t === "") {
      j++;
      continue;
    }
    // Inline link — sempre título, sem passar por isTitleCandidate.
    const inline = parseInlineLink(t);
    if (inline) {
      titles.push({ title: inline.title, line: j + 1 });
      hasLinkTitle = true;
      j++;
      continue;
    }
    // #6743: link válido com texto residual colado — ainda é título (usa só
    // a parte do link), não cai no fallback plain-text abaixo. Ver nota de
    // design no topo do arquivo.
    const inlineWithTrailing = parseInlineLinkWithTrailing(t);
    if (inlineWithTrailing) {
      titles.push({ title: inlineWithTrailing.title, line: j + 1 });
      hasLinkTitle = true;
      j++;
      continue;
    }
    // #17398: corpo. A linha igual à categoria fica fora (#2778).
    if (hasLinkTitle && t !== category && !startsLikeLinkOption(t)) break;
    if (URL_LINE_RE.test(t)) break;
    if (WHY_MATTERS_LINE_RE.test(t)) break;
    if (HIGHLIGHT_HEADER_RE.test(t)) break;
    if (SECTION_BREAK_LINE_RE.test(t)) break;
    if (SECTION_HEADER_LINE_RE.test(t) && t !== category) break;
    // Linha plain-text (formato legado, sem inline link): só é candidata a
    // título se PARECER título — corpo encerra a coleta.
    if (!isTitleCandidate(t)) break;
    titles.push({ title: t, line: j + 1 });
    j++;
  }
  return { titles, nextIndex: j };
}
