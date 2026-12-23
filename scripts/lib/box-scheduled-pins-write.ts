/**
 * scripts/lib/box-scheduled-pins-write.ts (#16279)
 *
 * Grava `boxes_divulgacao_auto.scheduled_pins` de `platform.config.json` sem
 * reformatar o resto do arquivo (#495): só o array é reescrito, e as entradas
 * de OUTRAS caixas saem com o texto original. Quem resolve os pins é
 * `scripts/select-boxes-by-clicks.ts` (#14334); aqui só se escreve.
 */

export interface DatedPin {
  slot: 1 | 2;
  file: string;
  from: string;
  until: string;
}

/** Fim do array aberto em `open` (índice do `[`) e os elementos de 1º nível. */
function splitArray(text: string, open: number): { end: number; items: string[] } {
  const items: string[] = [];
  let depth = 0;
  let inStr = false;
  let start = open + 1;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (c === "\\") i++;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === "[" || c === "{") depth++;
    else if (c === "]" || c === "}") {
      depth--;
      if (depth === 0) {
        items.push(text.slice(start, i).trim());
        return { end: i, items: items.filter((s) => s !== "") };
      }
    } else if (c === "," && depth === 1) {
      items.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  throw new Error("platform.config.json: array scheduled_pins sem fechamento");
}

function renderPin(p: DatedPin): string {
  return `{ "slot": ${p.slot}, "file": ${JSON.stringify(p.file)}, "from": "${p.from}", "until": "${p.until}" }`;
}

/**
 * Pura: troca as entradas cujo `file` está em `ownFiles` por `pins` (anexadas
 * no fim: num mesmo slot e data, o pin que já existia continua vencendo).
 * Lança se o config não tiver o array — nunca reserializa o arquivo inteiro.
 */
export function replaceScheduledPins(configText: string, ownFiles: ReadonlySet<string>, pins: readonly DatedPin[]): string {
  const m = /"scheduled_pins"\s*:\s*\[/.exec(configText);
  if (!m) throw new Error("platform.config.json sem boxes_divulgacao_auto.scheduled_pins");
  const open = m.index + m[0].length - 1;
  const { end, items } = splitArray(configText, open);
  const kept = items.filter((raw) => !ownFiles.has((JSON.parse(raw) as { file?: string }).file ?? ""));
  const all = [...kept, ...pins.map(renderPin)];
  const eol = configText.includes("\r\n") ? "\r\n" : "\n";
  const lineStart = configText.lastIndexOf("\n", m.index) + 1;
  const indent = /^[ \t]*/.exec(configText.slice(lineStart))![0];
  const body = all.length === 0 ? "[]" : `[${eol}${all.map((s) => `${indent}  ${s}`).join(`,${eol}`)}${eol}${indent}]`;
  const next = configText.slice(0, open) + body + configText.slice(end + 1);
  JSON.parse(next);
  return next;
}
