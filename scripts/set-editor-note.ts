/**
 * scripts/set-editor-note.ts (#15721)
 *
 * Grava, troca ou remove a nota do dia no topo de `02-reviewed.md`: 1 a 2
 * frases do editor, assinadas "Pixel", no lugar do texto fixo de abertura. Sem
 * nota, a edição começa direto no DESTAQUE 1.
 *
 * O texto vem SEMPRE do editor (gate da Etapa 4). Este script não escreve nem
 * completa nada além da assinatura.
 *
 * Uso:
 *   npx tsx scripts/set-editor-note.ts --edition-dir DIR --text-file ARQ
 *   npx tsx scripts/set-editor-note.ts --edition-dir DIR --text "..."
 *   npx tsx scripts/set-editor-note.ts --edition-dir DIR --remove
 *   npx tsx scripts/set-editor-note.ts --edition-dir DIR --show
 *
 * Prefira `--text-file`: aspas, `$` e crase no texto não passam pelo shell.
 * Idempotente. Em edição com o texto antigo, gravar ou remover o substitui.
 * Depois de mudar, re-renderizar o HTML (Stage 4).
 *
 * O texto antigo pode ter um parágrafo que o editor acrescentou. Nesse caso
 * nada é gravado (exit 1, com o parágrafo no stderr); `--force` apaga assim mesmo.
 *
 * Stdout: JSON `{ action, note }`, com `action` em inserted | updated |
 * removed | no_change | show. `--show` traz também `old_opening`: o texto fixo
 * que ainda abre a edição, ou `null`.
 * Exit: 0 ok · 1 arquivo ausente, nota recusada ou texto do editor em risco ·
 * 2 uso inválido.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs, isMainModule } from "./lib/cli-args.ts";
import { runCli } from "./lib/cli-exit.ts";
import { hasArrowForm } from "./lib/shared/arrow-glyph.ts";
import {
  EDITOR_NOTE_MARKER,
  extractCoverageLine,
  hasEditorNote,
  locateOpeningRange,
  maskIntroBoxes,
} from "./lib/newsletter-parse.ts";

const EDITOR_NOTE_SIGNATURE = "Pixel";
/** Acima disso a nota deixou de ser 1 a 2 frases: avisa, não recusa. */
const EDITOR_NOTE_SOFT_MAX_CHARS = 400;

/** Começo de cada parágrafo automático das aberturas antigas (e o aviso #2878). */
const OLD_OPENING_PARAGRAPH_RE =
  /^(?:Olá! Eu sou o |Todos os dias, junto com a IA |Nesta edi[çc][ãa]o, a IA analisou |Se este trabalho faz diferença|Para esta edi[çc][ãa]o, (?:eu \(o editor\) enviei|a diar\.ia\.br analisou) |⚠️ contagem de submissões indisponível)/im;

/** Motivo da recusa, ou `null`. Só barra o que quebraria o parse ou uma regra de copy. */
export function rejectEditorNote(text: string): string | null {
  if (!text.trim()) return "nota vazia (para tirar a nota, use --remove)";
  if (/^\s*---\s*$/m.test(text)) return "linha só com `---`: é o separador de blocos da edição";
  if (text.includes("<!--")) return "comentário HTML não é permitido na nota";
  if (/^\s*\*\*/m.test(text)) return "linha começando em negrito vira caixa ou cabeçalho; tire os `**`";
  if (/^\s*(?:T[ÍI]TULO|SUBT[ÍI]TULO|DESTAQUE \d.*)\s*$/m.test(text)) return "linha igual a um cabeçalho da edição";
  if (/^\s*(?:#{1,6}|[-*])\s/m.test(text)) return "marcação de título ou lista sairia literal no e-mail";
  if (OLD_OPENING_PARAGRAPH_RE.test(text)) return "é uma frase do texto antigo de abertura";
  if (hasArrowForm(text)) return "seta não entra em texto para o leitor (#9721)";
  return null;
}

/** Acrescenta a assinatura em linha própria, se o texto ainda não termina nela. */
export function signEditorNote(text: string): string {
  const t = text.replace(/\r\n/g, "\n").trim().replace(/\n{3,}/g, "\n\n");
  return new RegExp(`(?:^|\\n|[,.!?—–-]\\s*)${EDITOR_NOTE_SIGNATURE}[.!]?$`).test(t)
    ? t
    : `${t}\n\n${EDITOR_NOTE_SIGNATURE}`;
}

/** Offset onde o conteúdo começa: depois de frontmatter YAML e do bloco TÍTULO/SUBTÍTULO. */
function contentStart(md: string): number {
  let pos = 0;
  const fm = md.match(/^---\n[\s\S]*?\n---\n\s*/);
  if (fm && /^[A-Za-z_][\w-]*\s*:/m.test(fm[0])) pos = fm[0].length;
  const titulo = md.slice(pos).match(/^\s*T[ÍI]TULO[ \t]*\n[\s\S]*?^---[ \t]*\n\s*/m);
  if (titulo && titulo.index === 0 && !titulo[0].includes("**DESTAQUE")) pos += titulo[0].length;
  return pos;
}

/** Pura: devolve o MD sem abertura nenhuma (nota ou texto antigo). */
export function removeOpening(md: string): string {
  const range = locateOpeningRange(md);
  let out = range ? cutBlock(md, range.start, range.end) : md;
  // Sobras do texto fixo fora da faixa: o que vinha depois de uma caixa colada
  // no meio dele (#3705) e o aviso de captura falha.
  for (let at = findOldParagraph(out); at; at = findOldParagraph(out)) out = cutBlock(out, at.start, at.end);
  return out;
}

/** Tira [start, end) e, se o bloco ficou vazio, o `---` que o fechava. */
function cutBlock(md: string, start: number, end: number): string {
  const before = md.slice(0, start);
  const after = md.slice(end).trimStart();
  const blockEmptied = before.slice(contentStart(md)).trim() === "" || /(?:^|\n)---[ \t]*\n\s*$/.test(before);
  return before + (blockEmptied ? after.replace(/^---[ \t]*\n\s*/, "") : after);
}

function findOldParagraph(md: string): { start: number; end: number } | null {
  const intro = maskIntroBoxes(md.split(/^\*\*DESTAQUE/m)[0]);
  const m = OLD_OPENING_PARAGRAPH_RE.exec(intro);
  if (!m) return null;
  const len = intro.slice(m.index).search(/\n[ \t]*\n|\n---/);
  return { start: m.index, end: len === -1 ? intro.length : m.index + len };
}

/** Texto fixo que ainda abre a edição (`null` com nota ou sem abertura). */
function currentOldOpening(md: string): string | null {
  if (!hasEditorNote(md)) {
    const range = locateOpeningRange(md);
    if (range) return md.slice(range.start, range.end);
  }
  const p = findOldParagraph(md);
  return p ? md.slice(p.start, p.end) : null;
}

/** Parágrafos do editor dentro do texto antigo, que `removeOpening` apagaria. */
export function editorTextInOldOpening(md: string): string[] {
  const range = hasEditorNote(md) ? null : locateOpeningRange(md);
  if (!range) return [];
  return md
    .slice(range.start, range.end)
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter((p) => p && !OLD_OPENING_PARAGRAPH_RE.test(p));
}

/** Pura: grava `note` (já assinada) no topo, trocando a abertura que houver. */
export function setEditorNote(md: string, note: string): string {
  const bare = removeOpening(md);
  const pos = contentStart(bare);
  return `${bare.slice(0, pos)}${EDITOR_NOTE_MARKER}\n${note}\n\n---\n\n${bare.slice(pos)}`;
}

function currentEditorNote(md: string): string | null {
  return hasEditorNote(md) ? extractCoverageLine(md) : null;
}

const USAGE =
  "uso: set-editor-note.ts --edition-dir DIR (--text-file ARQ | --text TEXTO | --remove | --show) [--force]";

export function main(argv: string[] = process.argv.slice(2)): number {
  const { flags, values } = parseArgs(argv);
  const modes = [values["text-file"], values["text"], flags.has("remove"), flags.has("show")];
  if (!values["edition-dir"] || modes.filter((m) => m !== undefined && m !== false).length !== 1) {
    console.error(USAGE);
    return 2;
  }
  const path = join(resolve(values["edition-dir"]), "02-reviewed.md");
  if (!existsSync(path)) {
    console.error(`set-editor-note: ${path} não existe`);
    return 1;
  }
  const raw = readFileSync(path, "utf8");
  const crlf = raw.includes("\r\n");
  const bom = raw.startsWith("\uFEFF") ? "\uFEFF" : "";
  const md = raw.slice(bom.length).replace(/\r\n/g, "\n");
  const before = currentEditorNote(md);
  if (flags.has("show")) {
    console.log(JSON.stringify({ action: "show", note: before, old_opening: currentOldOpening(md) }));
    return 0;
  }

  const atRisk = editorTextInOldOpening(md);
  if (atRisk.length > 0 && !flags.has("force")) {
    console.error(
      "set-editor-note: o texto antigo tem parágrafo que não é automático e seria apagado. " +
        `Nada foi gravado; leve-o para a nota ou repita com --force:\n${atRisk.join("\n\n")}`,
    );
    return 1;
  }

  let next: string;
  if (flags.has("remove")) {
    next = removeOpening(md);
  } else {
    if (values["text-file"] && !existsSync(values["text-file"])) {
      console.error(`set-editor-note: ${values["text-file"]} não existe`);
      return 1;
    }
    const text = values["text-file"] ? readFileSync(values["text-file"], "utf8") : values["text"]!;
    const reason = rejectEditorNote(text);
    if (reason) {
      console.error(`set-editor-note: nota recusada: ${reason}`);
      return 1;
    }
    const note = signEditorNote(text);
    if (note.length > EDITOR_NOTE_SOFT_MAX_CHARS) {
      console.error(`warn: set-editor-note: nota com ${note.length} caracteres; o combinado é 1 a 2 frases`);
    }
    next = setEditorNote(md, note);
  }
  const changed = next !== md;
  if (changed) writeFileSync(path, bom + (crlf ? next.replace(/\n/g, "\r\n") : next), "utf8");
  const action = !changed ? "no_change" : flags.has("remove") ? "removed" : before ? "updated" : "inserted";
  console.log(JSON.stringify({ action, note: currentEditorNote(next) }));
  return 0;
}

if (isMainModule(import.meta.url)) {
  runCli(() => main(), { onError: (e) => console.error("set-editor-note:", e instanceof Error ? e.message : e) });
}
