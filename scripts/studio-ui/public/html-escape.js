/**
 * html-escape.js (#16484)
 *
 * Fonte única do escape de HTML do front do Studio. Cada tela tinha a sua
 * cópia; a revisão ficou sem nenhuma e a mensagem de erro da prévia passou a
 * lançar ReferenceError. `test/studio-public-no-undef-16484.test.ts` barra
 * cópia nova e nome não declarado em qualquer `.js` de `public/`.
 */
export function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Igual a `escapeHtml`, mas `null`/`undefined` viram string vazia (telas de Skills e UTMs). */
export function escapeHtmlOrEmpty(s) {
  return escapeHtml(s ?? "");
}
