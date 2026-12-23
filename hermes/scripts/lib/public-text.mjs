#!/usr/bin/env node
// public-text.mjs (#16366) — único sanitizador do texto escrito pela sessão de
// review antes de ir ao GitHub (repo público). Usado pelo comentário da PR
// (`review-session.sh`, via stdin) e pelas issues (`publish-daily-findings.mjs`).

import { realpathSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { redactSecrets } from "../../../.claude/hooks/lib/secret-patterns.mjs";

// `@login`, `@org/time`, `@types/node`; e-mail (precedido de letra/número) não.
const MENTION = /(?<![A-Za-z0-9])@[A-Za-z0-9](?:[A-Za-z0-9_./-]*[A-Za-z0-9_])?/g;
// Trecho de código em linha (mesmo nº de crases, sem linha em branco no meio),
// ou crase escapada. Crase sem par é texto comum.
const INLINE_CODE = /(\\`|(?<![`\\])(`+)(?!`)(?:(?!\n[ \t]*\n)[\s\S])*?(?<!`)\2(?!`))/;

function quoteMentions(prose) {
  // split com 2 grupos: [texto, trecho, crases, texto, ...]
  const parts = prose.split(INLINE_CODE);
  let out = "";
  for (let i = 0; i < parts.length; i += 3) {
    out += parts[i].replace(MENTION, "`$&`") + (parts[i + 1] ?? "");
  }
  return out;
}

/** Põe `@nome` entre crases fora de código, para não notificar ninguém. */
export function neutralizeMentions(text) {
  return scanFences(text).out;
}

// Marcadores de citação e de lista antes de uma cerca na mesma linha.
const CONTAINER = /^(?:[ \t]*(?:>|(?:[-*+]|\d{1,9}[.)])(?=[ \t]))[ \t]{0,4})+/;
const FENCE = /^( *)(`{3,}|~{3,})(.*)/;

/**
 * `text` com as menções neutralizadas e a cerca que ficou aberta no fim NO
 * NÍVEL RAIZ (ou null). Cerca dentro de citação ou item de lista acaba com o
 * contêiner, então o que o script acrescenta depois não fica dentro dela.
 */
function scanFences(text) {
  let out = "";
  let prose = "";
  let fence = null; // { mark, quote, indent }; indent > 0 = dentro de item de lista
  let list = 0; // coluna do conteúdo do item de lista mais externo
  let blank = false;
  for (const line of text.split(/(?<=\n)/)) {
    const indent = line.match(/^ */)[0].length;
    const empty = !line.trim();
    if (fence) {
      const ended = fence.quote ? !/^[ \t]*>/.test(line) : !empty && indent < fence.indent;
      if (!ended) {
        out += line;
        const rest = fence.quote ? line.replace(/^(?:[ \t]*>)+/, "") : line;
        const mark = rest.match(FENCE);
        const root = !fence.quote && !fence.indent;
        if (mark && (!root || mark[1].length <= 3) && mark[2][0] === fence.mark[0]
          && mark[2].length >= fence.mark.length && !mark[3].trim()) fence = null;
        continue;
      }
      fence = null;
    }
    const prefix = indent <= list + 3 ? (line.match(CONTAINER)?.[0] ?? "") : "";
    const quote = prefix.includes(">");
    if (prefix && !quote) list = list ? Math.min(list, prefix.length) : prefix.length;
    else if (!empty && blank && indent < list) list = 0;
    blank = empty;
    const mark = line.slice(prefix.length).match(FENCE);
    const opens = mark && mark[1].length <= (prefix ? 3 : list + 3) && !(mark[2][0] === "`" && mark[3].includes("`"));
    if (opens) {
      out += quoteMentions(prose) + line;
      prose = "";
      const inList = prefix ? prefix.length : list && mark[1].length >= list ? list : 0;
      fence = { mark: mark[2], quote, indent: quote ? 0 : inList };
    } else {
      prose += line;
    }
  }
  const open = fence && !fence.quote && !fence.indent ? fence.mark : null;
  return { out: out + quoteMentions(prose), fence: open };
}

function sanitizeCut(text) {
  const cut = text.replaceAll("<!--", "&lt;!--").replace(/RESUMO-DAILY-REVIEW/gi, "RESUMO DAILY REVIEW");
  const { out, fence } = scanFences(redactSecrets(cut));
  if (!fence) return out;
  return `${out}${out.endsWith("\n") ? "" : "\n"}${fence}`;
}

/**
 * Corta, impede abrir comentário HTML (os marcadores que os gates leem são só
 * do script) e a linha de resumo do diário, redige segredo de formato conhecido
 * e neutraliza menções. O corte vem antes, para não desfazer as crases. Cerca
 * de código aberta na raiz (pelo corte ou já no texto) é fechada no fim
 * (#16472): senão o que o script acrescenta depois (marcador, resumo) é
 * renderizado como código. `max` vale para o texto FINAL, já expandido: o
 * GitHub recusa acima de 65.536 e o script ainda acrescenta o marcador.
 */
export function sanitizePublicText(text, max = 60000) {
  const raw = String(text);
  let size = max;
  let out = sanitizeCut(raw.slice(0, size));
  while (out.length > max && size > 0) {
    // Proporcional à expansão: tirar só o excesso cortaria texto demais.
    size = Math.min(size - 1, Math.floor((size * max) / out.length));
    out = sanitizeCut(raw.slice(0, size));
  }
  return out;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.stdout.write(sanitizePublicText(readFileSync(0, "utf8")));
}
