/**
 * discourse-post.ts (#17935) — recorta o post ORIGINAL de um tópico Discourse.
 *
 * A browser que não é crawler o Discourse serve a casca do app, com o texto do
 * tópico dentro de `<noscript data-path="/t/...">`; o `htmlToText` remove
 * `noscript`, então o post sumia e sobravam o título e restos de `<link>`.
 * O recorte sai do HTML cru, antes dessa limpeza, e detecta o Discourse pela
 * meta `generator` (vale para qualquer domínio).
 */
import { matchTextElement, stripComments, stripElements, stripTagsQuoted, tagSegments } from "./html-linear.ts";

const GENERATOR = /<meta\s+name=["']generator["']\s+content=["']Discourse\b/i;

/** Fim (índice do `</div>` que fecha) do `div` cujo conteúdo começa em `from`; -1 se não fecha. */
function closingDiv(html: string, from: number): number {
  const re = /<(\/?)div\b/gi;
  re.lastIndex = from;
  let depth = 1;
  for (let m = re.exec(html); m; m = re.exec(html)) {
    depth += m[1] ? -1 : 1;
    if (depth === 0) return m.index;
  }
  return -1;
}

/**
 * O trecho rende texto depois da limpeza do `htmlToText`? Os elementos listados
 * são os que ele remove (importá-lo daqui criaria ciclo).
 */
function hasOwnText(html: string): boolean {
  const s = stripElements(
    stripComments(html, " "),
    ["script", "style", "noscript", "svg", "template", "nav", "footer", "aside", "form"],
    " ",
  );
  return stripTagsQuoted(s, " ").replace(/&(nbsp|#160|#xa0);/gi, " ").trim() !== "";
}

/**
 * HTML do título + post nº 1, sem respostas nem navegação. `null` quando a
 * página não é Discourse ou não traz o post 1 (lista, categoria, página 2 em
 * diante do tópico): o chamador segue com a extração genérica.
 */
export function discourseFirstPost(html: string): string | null {
  if (!GENERATOR.test(html)) return null;
  let inFirst = false;
  for (const { openEnd, gt } of tagSegments(html, /<div\b/gi)) {
    if (gt === -1) break;
    const attrs = html.slice(openEnd, gt);
    const id = attrs.match(/\bid\s*=\s*["']post_(\d+)["']/i);
    if (id) {
      if (inFirst) break; // chegou na resposta sem achar o corpo do post 1
      inFirst = id[1] === "1";
    } else if (inFirst && /\bitemprop\s*=\s*["']text["']/i.test(attrs)) {
      const end = closingDiv(html, gt + 1);
      if (end === -1) return null;
      const post = html.slice(gt + 1, end);
      // Post só de imagem/embed: sem texto próprio, o título sozinho não vale.
      if (!hasOwnText(post)) return null;
      const title = matchTextElement(html, /<title/gi, "</title>");
      return title ? `<h1>${title}</h1>\n${post}` : post;
    }
  }
  return null;
}
