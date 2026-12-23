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
// Leituras simultâneas do mesmo texto, e contêineres aninhados; acima disso,
// tudo vira prosa.
const MAX_READINGS = 16;
const MAX_DEPTH = 32;

/**
 * Contêineres de um prefixo (citação, ou item de lista com a largura exigida) e
 * o recuo que sobrou depois da última citação.
 */
function containersOf(prefix) {
  const containers = [];
  let extra = 0;
  for (const [part] of prefix.matchAll(/[ \t]*(?:>|[-*+]|\d{1,9}[.)])[ \t]{0,4}/g)) {
    if (part.trimStart().startsWith(">")) {
      containers.push(">");
      // A citação consome um espaço; o resto é recuo do que vem depois.
      extra = Math.max(0, part.slice(part.indexOf(">") + 1).length - 1);
    } else {
      containers.push(extra + part.length);
      extra = 0;
    }
  }
  return { containers, extra };
}

/** O que sobra da linha dentro dos contêineres, ou null se ela saiu deles. */
function insideContainers(line, containers) {
  let rest = line.replace(/\r?\n$/, "");
  for (const container of containers) {
    if (container === ">") {
      const quote = rest.match(/^ {0,3}> ?/);
      if (!quote) return null;
      rest = rest.slice(quote[0].length);
    } else if (rest.trim()) {
      if (rest.match(/^ */)[0].length < container) return null;
      rest = rest.slice(container);
    }
  }
  return rest;
}

/**
 * Uma leitura avança uma linha e devolve `[{ reading, code }]`: mais de um item
 * quando o markdown não deixa claro em que contêiner a linha está.
 */
function stepLine(reading, line) {
  if (reading.deep) return [{ reading, code: false }];
  const { fence } = reading;
  if (fence) {
    const rest = insideContainers(line, fence.containers);
    if (rest !== null) {
      const mark = rest.match(FENCE);
      const closes = mark && mark[1].length <= 3 && mark[2][0] === fence.mark[0]
        && mark[2].length >= fence.mark.length && !mark[3].trim();
      return [{ reading: closes ? { ...reading, fence: null, para: false } : reading, code: true }];
    }
    // Saiu do contêiner: a cerca acabou e a linha é lida de novo, fora dela.
    return stepLine({ ...reading, fence: null, para: false }, line);
  }
  const indent = line.match(/^ */)[0].length;
  const empty = !line.trim();
  const prefix = indent <= reading.list + 3 ? (line.match(CONTAINER)?.[0] ?? "") : "";
  // Lista numerada fora do 1 (ou item vazio) não interrompe parágrafo: sem o
  // item anterior logo acima, pode ser só texto. Lê dos dois jeitos.
  const ordered = prefix.match(/^( *)(\d{1,9})[.)]/);
  const doubtful = prefix && !prefix.includes(">") && reading.para
    && ((ordered && Number(ordered[2]) !== 1 && reading.ordered !== ordered[1].length)
      || !line.slice(prefix.length).trim());
  const asText = () => openFence(reading, line, "", indent, empty);
  if (doubtful) return [...asText(), ...openFence(reading, line, prefix, indent, empty)];
  return openFence(reading, line, prefix, indent, empty);
}

/** Colunas de conteúdo dos itens de lista abertos, do mais externo ao mais interno. */
function openItems(reading, prefix, indent, empty, list) {
  if (!list) return [];
  let items = reading.items;
  const quoteAt = prefix.indexOf(">");
  const markers = [...(quoteAt < 0 ? prefix : prefix.slice(0, quoteAt)).matchAll(/[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]{0,4}/g)];
  if (markers.length) {
    // Marcador no recuo `indent` fecha os itens cujo conteúdo começa depois dele.
    items = items.filter((column) => column <= indent);
    let width = 0;
    for (const [part] of markers.slice(0, MAX_DEPTH)) items = [...items, (width += part.length)];
    return items.slice(-MAX_DEPTH);
  }
  // Dedentado depois de linha vazia, ou início de outro bloco: o item acabou.
  const ends = !empty && (reading.blank || !reading.para || quoteAt >= 0);
  return ends ? items.filter((column) => column <= indent) : items;
}

/** Linha fora de cerca, lida com o `prefix` dado como marcadores de contêiner. */
function openFence(reading, line, prefix, indent, empty) {
  let { list } = reading;
  const quote = prefix.includes(">");
  // Marcador de lista antes de qualquer citação (`- > x`) também abre item.
  const marker = prefix.match(/^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]{0,4}/)?.[0];
  if (marker) list = list ? Math.min(list, marker.length) : marker.length;
  else if (!empty && reading.blank && indent < list) list = 0;
  const ordered = prefix.match(/^( *)\d{1,9}[.)]/);
  const items = openItems(reading, prefix, indent, empty, list);
  const next = { fence: null, list, items, blank: empty, para: !empty, ordered: ordered ? ordered[1].length : null };
  const mark = line.slice(prefix.length).match(FENCE);
  const opens = mark && mark[1].length <= (prefix || mark[1].length < list ? 3 : list + 3)
    && !(mark[2][0] === "`" && mark[3].includes("`"));
  if (!opens) return [{ reading: next, code: false }];
  const column = mark[1].length;
  let options;
  if (prefix) {
    const { containers, extra } = containersOf(prefix);
    if (containers.length >= MAX_DEPTH) return [{ reading: { ...next, deep: true }, code: false }];
    // Recuo além dos marcadores pode ser um item de lista aberto antes.
    const inner = extra + column;
    options = quote && inner ? [containers, [...containers, inner]] : [containers];
  } else if (list && column >= list) {
    // `list` é o item mais externo; a cerca pode ser de um item mais fundo, ou
    // de nenhum (o que parecia lista podia ser texto de parágrafo).
    options = column > list ? [[list], [column]] : [[list]];
    if (column <= 3) options.push([]);
  } else {
    options = [[]];
  }
  // Só o item de lista torna cerca um recuo de 4+; sem ele, é código indentado.
  // Coluna igual à do conteúdo de um item aberto não deixa essa dúvida.
  const plain = !prefix && column > 3 && !items.includes(column) ? [{ reading: next, code: false }] : [];
  return [...options.map((containers) => ({ reading: { ...next, fence: { mark: mark[2], containers } }, code: true })), ...plain];
}

/**
 * `text` com as menções neutralizadas e a cerca que ficou aberta no fim NO
 * NÍVEL RAIZ (ou null). Cerca dentro de citação ou item de lista acaba com o
 * contêiner, então o que o script acrescenta depois não fica dentro dela. Uma
 * linha só passa intacta, como código, se TODAS as leituras possíveis a tratam
 * assim; na dúvida é prosa (#16548).
 */
function scanFences(text) {
  let out = "";
  let prose = "";
  let readings = [{ fence: null, list: 0, items: [], blank: false, para: false, ordered: null }];
  let lost = false;
  for (const line of text.split(/(?<=\n)/)) {
    const steps = readings.flatMap((reading) => stepLine(reading, line));
    readings = [...new Map(steps.map((s) => [JSON.stringify(s.reading), s.reading])).values()];
    lost ||= readings.some((reading) => reading.deep);
    if (readings.length > MAX_READINGS) {
      lost = true;
      readings = readings.slice(0, MAX_READINGS);
    }
    const code = !lost && steps.every((s) => s.code);
    const disputed = !code && steps.some((s) => s.code);
    if (code) {
      out += quoteMentions(prose) + line;
      prose = "";
    } else if (lost || disputed || /^ {4,}```/.test(line)) {
      // Sozinha, para as crases dela não formarem par com as de outra linha.
      out += quoteMentions(prose) + quoteMentions(line);
      prose = "";
    } else {
      prose += line;
    }
  }
  const { fence } = readings[0];
  return { out: out + quoteMentions(prose), fence: fence && !fence.containers.length ? fence.mark : null };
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
