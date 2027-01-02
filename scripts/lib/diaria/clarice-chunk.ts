/**
 * clarice-chunk.ts (#2606) — chunking seguro para textos >10k chars enviados ao Clarice.
 *
 * O MCP `mcp__clarice__correct_text` e o REST endpoint têm limite ~10k chars/chamada.
 * Edições longas (newsletter completa ~15-25k chars) estouram sem chunking.
 *
 * Responsabilidades deste módulo:
 *   1. `splitIntoChunks`: dividir texto em fronteiras seguras (parágrafo / seção `---`),
 *      nunca no meio de frase ou link markdown.
 *   2. `applyChunkSuggestions`: aplicar sugestões de UM chunk ao texto DESSE chunk
 *      (chunk-local), com política de ambiguidade (pular sugestão se `from` aparece
 *      ≠ 1× no chunk).
 *   3. `mergeChunkSuggestions`: aplicar cada chunk localmente e concatenar de volta.
 *
 * IMPORTANTE: este módulo é PURO/determinístico — não chama o MCP nem rede.
 * O top-level orchestrator chama o MCP por chunk e usa estas funções para o apply.
 *
 * Divisão de responsabilidade:
 *   - Orchestrator: lê texto → splitIntoChunks → para cada chunk: chama MCP com
 *     `chunk.text` → junta `{chunk, suggestions}` → chama `mergeChunkSuggestions`.
 *   - Este módulo: split + apply chunk-local + policy de ambiguidade (sem I/O, sem MCP).
 *
 * Design chunk-local (sem aritmética de offset): como `splitIntoChunks` garante que a
 * concatenação dos chunks reconstrói o texto original, aplicar as sugestões de cada chunk
 * ao próprio `chunk.text` e re-concatenar produz o texto corrigido — sem precisar remapear
 * offsets no texto completo (que sofreria drift conforme sugestões mudam o tamanho do texto).
 * Cada sugestão do Clarice tem `from` contido em um único chunk (o chunk que o Clarice viu),
 * então a aplicação local é sempre bem-definida.
 *
 * Threshold de ativação: CLARICE_CHUNK_THRESHOLD (default 9_000 chars).
 * Se o texto inteiro for ≤ threshold, retorna um único chunk (sem split).
 */

import { classifyClariceNoise, classifyClariceMarkupRemoval, restoreClariceMarkup } from "./clarice-suggestion-guard.ts";
import type { ClariceSuggestion } from "../schemas/clarice-suggestions.ts";

/**
 * Conta ocorrências exatas (substring match, case-sensitive) de `needle` em
 * `haystack`. Pulando ocorrências sobrepostas avançando por `needle.length`.
 *
 * Mora aqui (e não em `scripts/clarice-apply.ts`, que a reexporta) para que
 * lib não importe CLI de topo (#14001, regra 5 de test/lib-boundary.test.ts;
 * movida no #13997).
 */
export function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let pos = 0;
  while ((pos = haystack.indexOf(needle, pos)) !== -1) {
    count++;
    pos += needle.length;
  }
  return count;
}

export interface TextChunk {
  /** Conteúdo do chunk, pronto para enviar ao Clarice. */
  text: string;
  /**
   * Offset (em chars) deste chunk no texto original. Informativo/auditoria — o apply
   * chunk-local não depende dele (a concatenação dos chunks reconstrói o original).
   */
  startOffset: number;
}

/**
 * Alias de `ClariceSuggestion` (#2701 item 2 do self-review #2700) — antes este
 * módulo declarava uma interface própria estruturalmente idêntica ao schema Zod
 * de `clarice-suggestions.ts`, forçando `scripts/clarice-correct.ts` a fazer
 * `as ClariceChunkSuggestion[]` unsafe cast no array já validado retornado por
 * `correctTextViaREST`. Com o alias, os dois tipos são literalmente o mesmo tipo
 * e a atribuição não precisa de cast.
 */
export type ClariceChunkSuggestion = ClariceSuggestion;

export interface ApplyResult {
  /** Texto completo com as sugestões deste chunk aplicadas. */
  text: string;
  /** Sugestões que foram aplicadas com sucesso. */
  applied: ClariceChunkSuggestion[];
  /** Sugestões puladas (com motivo). */
  skipped: Array<ClariceChunkSuggestion & { reason: string }>;
}

/**
 * Threshold padrão de chars para ativar chunking.
 * #2798 (260702): baixado de 9.000 → 4.500 — na época, a hipótese era que o
 * cortex.clarice.ai dava timeout consistente (`rest_exit3_timeout`) em textos
 * >5k chars, então seções secundárias de 5–9k ficavam ABAIXO do threshold antigo
 * (enviadas inteiras num request) e estouravam as 3 tentativas. Com 4.500,
 * qualquer seção >4.5k passou a ser dividida em chunks menores.
 *
 * #4952 (260810) — esse diagnóstico não se sustenta: o padrão real observado em
 * `data/run-log.jsonl` é `elapsedMs` batendo no timeout do cliente INDEPENDENTE
 * do tamanho do payload (chunks de 740B falhando igual a chunks de 4-5k), e um
 * pedido manual isolado (nunca concorrente) sempre funciona enquanto a pipeline
 * (rajada de até `CLARICE_CHUNK_CONCURRENCY` chunks simultâneos) sempre falha —
 * ou seja, a causa é CONCORRÊNCIA no dispatch, não tamanho de request. Baixar o
 * threshold aqui não resolveu porque chunk menor não reduz concorrência, só
 * aumenta o número de chunks disparados em paralelo (pode até ter piorado). O
 * fix de causa raiz é `CLARICE_CHUNK_CONCURRENCY` em `scripts/clarice-correct.ts`
 * (default agora serial, ver comentário lá). O valor deste threshold permanece
 * 4.500 por ora — ainda é razoável dividir textos grandes em chunks menores por
 * request, só não é mais o motivo pelo qual os timeouts recorrentes aconteciam.
 */
export const CLARICE_CHUNK_THRESHOLD = 4_500;

/**
 * Teto de chars por bloco no caminho MCP (`mcp__clarice__correct_text`) da
 * mensal (#11812). O cliente MCP corta a chamada em 30s; em 01/11/2026 o
 * draft mensal inteiro (e blocos longos dele) estourou esse teto repetidas
 * vezes, enquanto blocos menores passaram. O REST tem retry e fallback por
 * parágrafo (#5082) e pode ficar nos 4.500 de `CLARICE_CHUNK_THRESHOLD`; o
 * MCP não tem nenhum dos dois, então o bloco fica menor. Usado por
 * `scripts/clarice-mcp-chunks.ts`.
 */
export const CLARICE_MCP_CHUNK_MAX_CHARS = 2_500;

/**
 * Divide o texto em chunks de no máximo `maxChars` chars, em fronteiras seguras:
 * - Prioridade 1: linha separadora `---` (seção editorial)
 * - Prioridade 2: parágrafo vazio (linha em branco entre parágrafos)
 * - Nunca divide no meio de uma linha (garante que links markdown não quebram)
 *
 * Se o texto inteiro couber em `maxChars`, retorna um único chunk.
 *
 * @param text Texto completo a dividir
 * @param maxChars Limite máximo de chars por chunk (default: CLARICE_CHUNK_THRESHOLD)
 */
export function splitIntoChunks(text: string, maxChars = CLARICE_CHUNK_THRESHOLD): TextChunk[] {
  if (text.length <= maxChars) {
    return [{ text, startOffset: 0 }];
  }

  const chunks: TextChunk[] = [];
  let remaining = text;
  let globalOffset = 0;

  while (remaining.length > 0) {
    if (remaining.length <= maxChars) {
      chunks.push({ text: remaining, startOffset: globalOffset });
      break;
    }

    // Encontrar a melhor fronteira dentro de [maxChars/2, maxChars]
    // (não queremos chunks muito pequenos — mínimo de metade do limite).
    const window = remaining.slice(0, maxChars);
    const minCut = Math.floor(maxChars / 2);

    // Tentar cortar em separador de seção `---` (prioridade 1)
    const sectionCut = findLastSectionBoundary(window, minCut);
    if (sectionCut !== -1) {
      const chunk = remaining.slice(0, sectionCut);
      chunks.push({ text: chunk, startOffset: globalOffset });
      globalOffset += sectionCut;
      remaining = remaining.slice(sectionCut);
      continue;
    }

    // Tentar cortar em parágrafo vazio (prioridade 2)
    const paragraphCut = findLastParagraphBoundary(window, minCut);
    if (paragraphCut !== -1) {
      const chunk = remaining.slice(0, paragraphCut);
      chunks.push({ text: chunk, startOffset: globalOffset });
      globalOffset += paragraphCut;
      remaining = remaining.slice(paragraphCut);
      continue;
    }

    // Fallback: cortar no final da última linha completa dentro do limite
    const lineCut = findLastLineBoundary(window, minCut);
    if (lineCut !== -1) {
      const chunk = remaining.slice(0, lineCut);
      chunks.push({ text: chunk, startOffset: globalOffset });
      globalOffset += lineCut;
      remaining = remaining.slice(lineCut);
      continue;
    }

    // Último fallback: cortar em maxChars (não deveria ocorrer com texto normal)
    chunks.push({ text: remaining.slice(0, maxChars), startOffset: globalOffset });
    globalOffset += maxChars;
    remaining = remaining.slice(maxChars);
  }

  return chunks;
}

/** Edição já aplicada, em coordenadas do texto ORIGINAL do chunk (#15810). */
interface AppliedEdit {
  origStart: number;
  origEnd: number;
  delta: number;
}

/**
 * Posição de `from` no texto atual quando o `offset` da sugestão o confirma (#15677),
 * senão `null`. O offset da Clarice é relativo ao texto ORIGINAL do chunk; as edições
 * já aplicadas (`edits`) deslocam o texto atual, então o offset é traduzido somando o
 * delta de cada edição que terminou antes dele (#15810). Edição que sobrepõe o trecho
 * invalida o offset (null). O trecho na posição traduzida ainda precisa ser `from`.
 */
function anchorByOffset(text: string, s: ClariceChunkSuggestion, edits: AppliedEdit[]): number | null {
  const { offset, from } = s;
  if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0) return null;
  const length = typeof s.length === "number" ? s.length : from.length;
  if (length !== from.length) return null;
  let shift = 0;
  for (const e of edits) {
    if (e.origEnd <= offset) shift += e.delta;
    else if (e.origStart < offset + length) return null;
  }
  const pos = offset + shift;
  return text.slice(pos, pos + length) === from ? pos : null;
}

/** Posição no texto atual → posição no texto original, desfazendo o deslocamento das edições anteriores. */
function currentToOriginal(pos: number, edits: AppliedEdit[]): number {
  let shift = 0;
  for (const e of edits) {
    if (e.origEnd + shift + e.delta <= pos) shift += e.delta;
    else break;
  }
  return pos - shift;
}

function recordEdit(edits: AppliedEdit[], origStart: number, fromLen: number, toLen: number): void {
  edits.push({ origStart, origEnd: origStart + fromLen, delta: toLen - fromLen });
  edits.sort((a, b) => a.origStart - b.origStart);
}

/**
 * Aplica as sugestões do Clarice ao texto de UM chunk (chunk-local).
 *
 * Política de ambiguidade (fix #2606):
 *   - Uma sugestão `{from, to}` é aplicada somente se `from` aparece EXATAMENTE
 *     1× no estado ATUAL do texto do chunk (após sugestões anteriores do mesmo chunk).
 *   - Se `from` aparece 0× no chunk: skip ("from não encontrado").
 *   - Se `from` aparece 2+× no chunk: usa `offset`/`length` da sugestão quando o trecho
 *     naquela posição é exatamente `from` (#15677); sem offset válido: skip ("âncora ambígua").
 *   - Isso evita substituições globais indesejadas (ex: `"os"→""` aplicado em todo o texto).
 *
 * A aplicação é feita SOMENTE no `chunk.text` — não no texto completo. Isso elimina
 * aritmética de offset (e o drift que ela sofreria quando sugestões mudam o tamanho do
 * texto). `mergeChunkSuggestions` re-concatena os chunks corrigidos para formar o resultado.
 *
 * Substituição via FORMA-FUNÇÃO `replace(from, () => to)` — evita que `$&`, `$'`, `` $` ``,
 * `$1` etc. em `to` sejam interpretados como padrões de backreference pelo `String.replace`
 * (mesma proteção de `clarice-apply.ts`).
 *
 * @param chunk O chunk enviado ao Clarice
 * @param suggestions Sugestões retornadas pelo Clarice para este chunk
 * @param log Função de log para sugestões puladas (default: console.warn)
 * @returns ApplyResult com `text` = texto corrigido DESTE chunk
 */
export function applyChunkSuggestions(
  chunk: TextChunk,
  suggestions: ClariceChunkSuggestion[],
  log: (msg: string) => void = (msg) => console.warn(msg),
): ApplyResult {
  const applied: ClariceChunkSuggestion[] = [];
  const skipped: Array<ClariceChunkSuggestion & { reason: string }> = [];
  let text = chunk.text;
  const edits: AppliedEdit[] = [];

  for (const original of suggestions) {
    let suggestion = original;
    const { from } = suggestion;
    let to = suggestion.to;

    // Guarda whitespace-only além de vazio (paridade com clarice-apply.ts).
    if (!from || !from.trim() || from === to) {
      skipped.push({ ...suggestion, reason: "sugestão vazia ou no-op" });
      continue;
    }

    // Ruído do servidor (#11798): só whitespace, ou `to` injetando quebra de
    // linha/caractere de código. Paridade com clarice-apply.ts.
    // Remoção de marcação markdown (#15874, mesma regra do clarice-filter, #15859).
    const noise = classifyClariceNoise(from, to, text) ?? classifyClariceMarkupRemoval(from, to);
    if (noise) {
      log(`[clarice-chunk] SKIP: ${JSON.stringify(from)} → ${JSON.stringify(to)} (${noise})`);
      skipped.push({ ...suggestion, reason: noise });
      continue;
    }

    // Sugestão mista (#15881): recoloca os marcadores no `to`, ou pula.
    const restore = restoreClariceMarkup(from, to);
    if (restore.kind === "ambiguous") {
      log(`[clarice-chunk] SKIP: ${JSON.stringify(from)} → ${JSON.stringify(to)} (markup_removal_ambiguous)`);
      skipped.push({ ...suggestion, reason: "markup_removal_ambiguous" });
      continue;
    }
    if (restore.kind === "restored") {
      to = restore.to;
      suggestion = { ...suggestion, to };
    }

    // Avaliar contra o estado ATUAL do texto do chunk (já com applies anteriores deste
    // chunk). Igual à semântica de clarice-apply.ts — "manter"→"manter a" pode tornar
    // uma sugestão subsequente unique ou ambiguous.
    const count = countOccurrences(text, from);

    if (count === 0) {
      const reason = `"from" não encontrado no chunk (offset ${chunk.startOffset})`;
      log(`[clarice-chunk] SKIP: ${JSON.stringify(from)} → ${reason}`);
      skipped.push({ ...suggestion, reason });
      continue;
    }

    if (count > 1) {
      // Âncora ambígua: o formato novo da Clarice manda `offset`/`length` (#15677).
      // O offset é do texto ORIGINAL: traduzido pelo delta das edições já aplicadas (#15810)
      // e só vale se o trecho ali é o próprio `from`; senão (ausente, sobreposto ou fora) pula.
      const pos = anchorByOffset(text, suggestion, edits);
      if (pos !== null) {
        recordEdit(edits, currentToOriginal(pos, edits), from.length, to.length);
        text = text.slice(0, pos) + to + text.slice(pos + from.length);
        applied.push(suggestion);
        continue;
      }
      const reason = `âncora ambígua — "${from}" aparece ${count}× no chunk (pular para evitar replace global)`;
      log(`[clarice-chunk] SKIP: ${JSON.stringify(from)} → ${reason}`);
      skipped.push({ ...suggestion, reason });
      continue;
    }

    // Exatamente 1 ocorrência — substituição segura. Forma-função evita interpretação
    // de $ patterns em `to`.
    // Guard #18242: recusar sugestão que junta palavras separadas por espaço/pontuação.
    if (/[ ,\.;:!?]/.test(from[from.length - 1] ?? "") && !/[ ,\.;:!?]/.test(to[to.length - 1] ?? "")) {
      const reason = `sugestão funde palavras separadas por separador (${JSON.stringify(from)} → ${JSON.stringify(to)})`;
      log(`[clarice-chunk] SKIP: ${reason}`);
      skipped.push({ ...suggestion, reason });
      continue;
    }
    recordEdit(edits, currentToOriginal(text.indexOf(from), edits), from.length, to.length);
    text = text.replace(from, () => to);
    applied.push(suggestion);
  }

  return { text, applied, skipped };
}

/**
 * Aplica as sugestões de cada chunk localmente e re-concatena para formar o texto completo
 * corrigido. Como `splitIntoChunks` garante que `chunks.map(c => c.text).join("") === texto
 * original`, concatenar os chunks corrigidos produz o texto final correto — sem aritmética
 * de offset.
 *
 * @param chunkSuggestions Array de `{chunk, suggestions}` na ordem de `splitIntoChunks`
 * @param log Função de log (default: console.warn)
 */
export function mergeChunkSuggestions(
  chunkSuggestions: Array<{ chunk: TextChunk; suggestions: ClariceChunkSuggestion[] }>,
  log: (msg: string) => void = (msg) => console.warn(msg),
): ApplyResult {
  const parts: string[] = [];
  const allApplied: ClariceChunkSuggestion[] = [];
  const allSkipped: Array<ClariceChunkSuggestion & { reason: string }> = [];

  for (const { chunk, suggestions } of chunkSuggestions) {
    const result = applyChunkSuggestions(chunk, suggestions, log);
    parts.push(result.text);
    allApplied.push(...result.applied);
    allSkipped.push(...result.skipped);
  }

  return { text: parts.join(""), applied: allApplied, skipped: allSkipped };
}

/**
 * Divide `text` em parágrafos individuais (#5082) — granularidade máxima usada
 * pelo fallback de 2º nível de `scripts/clarice-correct.ts` quando um chunk
 * normal (`splitIntoChunks`) falha mesmo após esgotar os retries.
 *
 * Fronteira: `\n\n` (parágrafo em branco) OU `\n---\n` (separador de seção sem
 * linha em branco ao redor — convenção também usada em alguns pontos do
 * codebase, ex. `makeManyChunkText` nos testes). Preserva o separador `---`
 * como seu PRÓPRIO parágrafo (não substantivo, ver `isSubstantiveParagraph`) em
 * vez de descartá-lo — a concatenação de todos os parágrafos reconstrói o
 * `text` original byte-a-byte, mesma garantia de `splitIntoChunks`.
 *
 * `startOffset` (default 0) é somado ao offset relativo de cada parágrafo —
 * permite chamar `splitIntoParagraphs(chunk.text, chunk.startOffset)` e obter
 * parágrafos com offset correto no texto ORIGINAL completo (não só relativo
 * ao chunk). Offset é só informativo/auditoria (mesma nota de `TextChunk`) —
 * a aplicação de sugestões é por âncora de texto (`from`/`to`), não por
 * aritmética de posição.
 *
 * Nunca retorna array vazio: texto sem nenhuma fronteira vira 1 parágrafo
 * único (o texto inteiro).
 */
export function splitIntoParagraphs(text: string, startOffset = 0): TextChunk[] {
  const boundaryRe = /\n---\n|\n\n/g;
  const paragraphs: TextChunk[] = [];
  let lastCut = 0;
  let m: RegExpExecArray | null;
  while ((m = boundaryRe.exec(text)) !== null) {
    const cutPos = m.index + m[0].length;
    paragraphs.push({ text: text.slice(lastCut, cutPos), startOffset: startOffset + lastCut });
    lastCut = cutPos;
  }
  if (lastCut < text.length) {
    paragraphs.push({ text: text.slice(lastCut), startOffset: startOffset + lastCut });
  }
  return paragraphs.length > 0 ? paragraphs : [{ text, startOffset }];
}

/**
 * Um parágrafo é "substantivo" (vale a pena enviar ao Clarice) se, depois de
 * trim, tiver conteúdo real — não vazio e não só o separador `---` sozinho
 * (produzido por `splitIntoParagraphs` como seu próprio parágrafo). Parágrafos
 * não-substantivos são pulados sem request REST (#5082) — mantidos no merge
 * final via `suggestions: []` (texto original preservado).
 */
export function isSubstantiveParagraph(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) return false;
  if (/^-{3,}$/.test(trimmed)) return false;
  return true;
}

/**
 * Núcleo compartilhado: encontra a última posição de corte para `re` dentro de
 * `text`, considerando apenas posições ≥ `minCut`. Retorna -1 se não encontrado.
 * `re` deve ter a flag `g` e ser criado em cada chamada (regex stateful via exec).
 *
 * #2705: sem a flag `g`, `RegExp.prototype.exec` nunca avança `lastIndex` — o
 * `while` abaixo receberia sempre o mesmo primeiro match e travaria em loop
 * infinito. Os 2 callers atuais (`findLastSectionBoundary`, `findLastParagraphBoundary`)
 * sempre passam um regex `/g` literal fresco, mas a assinatura aceita qualquer
 * `RegExp` sem enforcement — um erro de caller aqui travaria silenciosamente em
 * vez de falhar. Fail loud: documenta o contrato explicitamente em vez de
 * "consertar" silenciosamente o input (ex: recriando o regex com `g`).
 */
export function findLastBoundary(text: string, re: RegExp, minCut: number): number {
  if (!re.global) {
    throw new Error("findLastBoundary requer regex com flag g");
  }
  let lastMatch = -1;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const cutPos = m.index + m[0].length;
    if (cutPos >= minCut) {
      lastMatch = cutPos;
    }
  }
  return lastMatch;
}

/**
 * Encontra a última posição de corte em linha `---` dentro de `text[minCut..]`.
 * Retorna o índice imediatamente após a linha `---\n` (início do próximo bloco).
 * Retorna -1 se não encontrado.
 */
function findLastSectionBoundary(text: string, minCut: number): number {
  // Procura `\n---\n` — separador de seção editorial.
  return findLastBoundary(text, /\n---\n/g, minCut);
}

/**
 * Encontra a última posição de corte em parágrafo vazio (`\n\n`) dentro de `text[minCut..]`.
 * Retorna o índice após os `\n\n`.
 * Retorna -1 se não encontrado.
 */
function findLastParagraphBoundary(text: string, minCut: number): number {
  return findLastBoundary(text, /\n\n/g, minCut);
}

/**
 * Encontra a última posição de fim de linha (`\n`) dentro de `text[minCut..]`.
 * Garante que não cortamos no meio de uma linha.
 * Retorna -1 se não encontrado.
 */
function findLastLineBoundary(text: string, minCut: number): number {
  const lastNewline = text.lastIndexOf("\n");
  if (lastNewline >= minCut) return lastNewline + 1;
  return -1;
}
