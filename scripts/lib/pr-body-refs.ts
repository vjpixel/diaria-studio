/**
 * pr-body-refs.ts — marcadores do corpo de PR, sem dependências (#17983).
 *
 * Saiu de `merge-train.ts` (que reexporta) para o portão de merge da contínua
 * ler `REFS #N` sem puxar os imports do trem.
 */

/**
 * Remove do corpo de PR tudo que é MENÇÃO e não marcador (#10989): blocos de
 * código cercados (``` ou ~~~, CommonMark: fecha com cerca do mesmo caractere
 * e comprimento >= o da abertura; cerca sem fechamento vai até o fim do
 * texto), comentários HTML, linhas citadas (`>`) e code spans inline (run de
 * crases de comprimento N fechado por run de mesmo comprimento). Cada trecho
 * removido vira um espaço/linha vazia — nunca cola duas palavras vizinhas
 * numa keyword nova.
 *
 * Fora de escopo de propósito: bloco de código por indentação (4 espaços) —
 * indistinguível de continuação de item de lista sem um parser completo, e
 * nenhum corpo de PR do repo o usa pra citar keyword.
 */
export function stripNonMarkerContext(body: string): string {
  const out: string[] = [];
  let fence: { ch: string; len: number } | null = null;
  for (const line of body.replace(/<!--[\s\S]*?-->/g, " ").split(/\r?\n/)) {
    const fm = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (fence) {
      if (fm && fm[1][0] === fence.ch && fm[1].length >= fence.len && line.trim() === fm[1]) fence = null;
      out.push("");
      continue;
    }
    if (fm) {
      fence = { ch: fm[1][0], len: fm[1].length };
      out.push("");
      continue;
    }
    if (/^\s{0,3}>/.test(line)) {
      out.push("");
      continue;
    }
    out.push(line);
  }
  // #11049: code span não cruza fronteira de parágrafo (CommonMark) — remover
  // por parágrafo, senão uma crase solta casa com a crase de um span legítimo
  // parágrafos adiante e apaga o `Closes #N` que está no meio. O split com
  // grupo de captura preserva os separadores (e o número de linhas).
  return out
    .join("\n")
    .split(/(\n[ \t]*\n)/)
    .map((chunk, i) => (i % 2 === 1 ? chunk : chunk.replace(/(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g, " ")))
    .join("");
}

/**
 * Extrai números de issue citados como referência sem fechamento (`REFS #N`,
 * `Refs #A, #B`, case-insensitive) — a convenção `REFS #N, NÃO CLOSES
 * (motivo)` do `context/overnight-dispatch-rules.md` item 9. Aceita lista
 * separada por vírgula logo após a palavra-chave. Usado só pra carregar a
 * rastreabilidade pro commit squash do trem (#10878); nunca fecha nada.
 */
export function parseRefsIssues(body: string): number[] {
  const re = /\brefs?\b[:\s]+((?:#\d+(?:\s*,\s*(?=#)|\s*))+)/gi;
  const found = new Set<number>();
  const text = stripNonMarkerContext(body); // #10989: menção em crase/citação não é referência
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    for (const n of m[1].matchAll(/#(\d+)/g)) found.add(Number(n[1]));
  }
  return [...found].sort((a, b) => a - b);
}
