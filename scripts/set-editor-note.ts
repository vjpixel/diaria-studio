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
 * Stdout: JSON `{ action, note }`, com `action` em inserted | updated |
 * removed | no_change | show.
 * Exit: 0 ok · 1 arquivo ausente ou nota recusada · 2 uso inválido.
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
} from "./lib/newsletter-parse.ts";

export const EDITOR_NOTE_SIGNATURE = "Pixel";
/** Acima disso a nota deixou de ser 1 a 2 frases: avisa, não recusa. */
export const EDITOR_NOTE_SOFT_MAX_CHARS = 400;

/** Motivo da recusa, ou `null`. Só barra o que quebraria o parse ou uma regra de copy. */
export function rejectEditorNote(text: string): string | null {
  if (!text.trim()) return "nota vazia (para tirar a nota, use --remove)";
  if (/^\s*---\s*$/m.test(text)) return "linha só com `---`: é o separador de blocos da edição";
  if (text.includes("<!--")) return "comentário HTML não é permitido na nota";
  if (/^\s*\*\*/m.test(text)) return "linha começando em negrito vira caixa ou cabeçalho; tire os `**`";
  if (/^\s*(?:T[ÍI]TULO|SUBT[ÍI]TULO|DESTAQUE \d.*)\s*$/m.test(text)) return "linha igual a um cabeçalho da edição";
  if (hasArrowForm(text)) return "seta não entra em texto para o leitor (#9721)";
  return null;
}

/** Acrescenta a assinatura em linha própria, se o texto ainda não termina nela. */
export function signEditorNote(text: string): string {
  const t = text.replace(/\r\n/g, "\n").trim().replace(/\n{3,}/g, "\n\n");
  return new RegExp(`(?:^|[\\s,.!?—–-])${EDITOR_NOTE_SIGNATURE}\\.?$`).test(t)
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
  if (!range) return md;
  const before = md.slice(0, range.start);
  // O `---` que fechava a abertura sai junto; callout colado a ela fica.
  const after = md.slice(range.end).replace(/^\s*(?:---[ \t]*\n\s*)?/, "");
  return before + after;
}

/** Pura: grava `note` (já assinada) no topo, trocando a abertura que houver. */
export function setEditorNote(md: string, note: string): string {
  const bare = removeOpening(md);
  const pos = contentStart(bare);
  return `${bare.slice(0, pos)}${EDITOR_NOTE_MARKER}\n${note}\n\n---\n\n${bare.slice(pos)}`;
}

export function currentEditorNote(md: string): string | null {
  return hasEditorNote(md) ? extractCoverageLine(md) : null;
}

const USAGE =
  "uso: set-editor-note.ts --edition-dir DIR (--text-file ARQ | --text TEXTO | --remove | --show)";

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
  const md = raw.replace(/\r\n/g, "\n");
  const before = currentEditorNote(md);
  if (flags.has("show")) {
    console.log(JSON.stringify({ action: "show", note: before }));
    return 0;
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
  if (changed) writeFileSync(path, crlf ? next.replace(/\n/g, "\r\n") : next, "utf8");
  const action = !changed ? "no_change" : flags.has("remove") ? "removed" : before ? "updated" : "inserted";
  console.log(JSON.stringify({ action, note: currentEditorNote(next) }));
  return 0;
}

if (isMainModule(import.meta.url)) {
  runCli(() => main(), { onError: (e) => console.error("set-editor-note:", e instanceof Error ? e.message : e) });
}
