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

/** `text` com as menções neutralizadas e a cerca que ficou aberta no fim (ou null). */
function scanFences(text) {
  let out = "";
  let prose = "";
  let fence = null;
  for (const line of text.split(/(?<=\n)/)) {
    const mark = line.match(/^ {0,3}(`{3,}|~{3,})(.*)/);
    if (fence) {
      out += line;
      if (mark && mark[1][0] === fence[0] && mark[1].length >= fence.length && !mark[2].trim()) fence = null;
    } else if (mark && !(mark[1][0] === "`" && mark[2].includes("`"))) {
      out += quoteMentions(prose) + line;
      prose = "";
      fence = mark[1];
    } else {
      prose += line;
    }
  }
  return { out: out + quoteMentions(prose), fence };
}

/**
 * Corta, impede abrir comentário HTML (os marcadores que os gates leem são só
 * do script) e a linha de resumo do diário, redige segredo de formato conhecido
 * e neutraliza menções. O corte vem antes, para não desfazer as crases. Cerca
 * de código aberta (pelo corte ou já no texto) é fechada no fim (#16472): senão
 * o que o script acrescenta depois (marcador, resumo) é renderizado como código.
 */
export function sanitizePublicText(text, max = 60000) {
  const cut = String(text)
    .slice(0, max)
    .replaceAll("<!--", "&lt;!--")
    .replace(/RESUMO-DAILY-REVIEW/gi, "RESUMO DAILY REVIEW");
  const { out, fence } = scanFences(redactSecrets(cut));
  if (!fence) return out;
  return `${out}${out.endsWith("\n") ? "" : "\n"}${fence}`;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.stdout.write(sanitizePublicText(readFileSync(0, "utf8")));
}
