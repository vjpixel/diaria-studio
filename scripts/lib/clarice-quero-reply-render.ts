/**
 * #14765: corpo determinístico da confirmação do "quero" da Clarice.
 *
 * O template aprovado (`context/templates/clarice-quero-reply.md`) usa links
 * em Markdown. Deixar a conversão para o agente ("converter se necessário")
 * permitia um rascunho com `[diar.ia.br](https://diar.ia.br)` literal no
 * `body` em texto puro, violando "Output final sem markdown". Aqui os dois
 * corpos que o `create_draft` do Gmail aceita saem prontos:
 *
 * - `body`: texto puro, cada link vira `texto (url)`.
 * - `htmlBody`: um `<p>` por parágrafo, quebra simples vira `<br>`, link vira
 *   `<a href>`; todo texto escapado.
 *
 * `assertNoMarkdownResidue` recusa sobra de sintaxe Markdown (link, ênfase,
 * cabeçalho, lista) nos dois corpos: template novo com uma sintaxe que o
 * conversor não cobre falha alto em vez de chegar ao leitor.
 */
import { escHtml } from "./html-escape.ts";

const MD_LINK_RE = /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g;

/** Primeiro nome confiável de um `From` ("Ana Souza <ana@x.com>"), ou "" quando não há. */
export function firstNameFromDisplay(displayFrom: string | undefined): string {
  if (!displayFrom) return "";
  const m = displayFrom.match(/^\s*"?([^"<]*?)"?\s*<[^>]*>\s*$/);
  const display = (m ? m[1] : "").trim();
  if (!display || display.includes("@")) return "";
  const first = display.split(/\s+/)[0];
  // Só letras (com acento), hífen e apóstrofo; nada de dígito, ponto ou sigla curta.
  if (!/^[\p{L}][\p{L}'’-]+$/u.test(first)) return "";
  const allLower = first === first.toLowerCase();
  const allUpper = first === first.toUpperCase();
  if (allLower || allUpper) {
    return first.charAt(0).toUpperCase() + first.slice(1).toLowerCase();
  }
  return first;
}

/** Substitui `{nome}` por `, Nome` (ou nada). */
export function fillGreeting(template: string, firstName: string): string {
  return template.replace(/\{nome\}/g, firstName ? `, ${firstName}` : "");
}

export function markdownLinksToText(s: string): string {
  return s.replace(MD_LINK_RE, (_m, text: string, url: string) => `${text} (${url})`);
}

export function markdownToReplyHtml(s: string): string {
  const paragraphs = s.trim().split(/\n\s*\n/);
  return paragraphs
    .map((p) => {
      const lines = p.split("\n").map((line) => {
        let out = "";
        let last = 0;
        for (const m of line.matchAll(MD_LINK_RE)) {
          out += escHtml(line.slice(last, m.index));
          out += `<a href="${escHtml(m[2])}">${escHtml(m[1])}</a>`;
          last = (m.index ?? 0) + m[0].length;
        }
        return out + escHtml(line.slice(last));
      });
      return `<p>${lines.join("<br>\n")}</p>`;
    })
    .join("\n");
}

/** Sobras de Markdown que não podem chegar ao leitor. Devolve a lista de achados (vazia = limpo). */
export function findMarkdownResidue(s: string): string[] {
  const found: string[] = [];
  if (/\]\(/.test(s) || /\[[^\]\n]*\]\(/.test(s)) found.push("link Markdown");
  if (/\*\*|__/.test(s)) found.push("ênfase Markdown");
  if (/^\s{0,3}#{1,6}\s/m.test(s)) found.push("cabeçalho Markdown");
  if (/^\s*[-*+]\s/m.test(s)) found.push("item de lista Markdown");
  return found;
}

export function assertNoMarkdownResidue(label: string, s: string): void {
  const found = findMarkdownResidue(s);
  if (found.length > 0) {
    throw new Error(`#14765: ${label} da confirmação da Clarice ainda tem sintaxe Markdown (${found.join(", ")})`);
  }
}

export interface ClariceQueroReplyBodies {
  /** Texto puro (campo `body` do `create_draft`). */
  body: string;
  /** HTML (campo `htmlBody` do `create_draft`). */
  htmlBody: string;
  /** Nome usado na saudação ("" = "Olá!"). */
  firstName: string;
}

export function renderClariceQueroReply(
  template: string,
  opts: { displayFrom?: string; name?: string } = {},
): ClariceQueroReplyBodies {
  const firstName = opts.name !== undefined ? opts.name.trim() : firstNameFromDisplay(opts.displayFrom);
  const filled = fillGreeting(template, firstName).trim();
  const body = markdownLinksToText(filled) + "\n";
  const htmlBody = markdownToReplyHtml(filled);
  assertNoMarkdownResidue("body", body);
  assertNoMarkdownResidue("htmlBody", htmlBody);
  return { body, htmlBody, firstName };
}
