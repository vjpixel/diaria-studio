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
 * Antes da edição: --edition AAMMDD --text-file ARQ guarda em data/editor-notes/.
 * --list lista as notas; --notes-dir DIR permite armazenamento isolado.
 * --show aplica a nota da data se não houver uma nota local (`applied: true`:
 * re-renderizar) e avisa notas dos 7 dias anteriores ausentes do reviewed
 * (inclusive edições ainda não produzidas), fora as dispensadas.
 * --remove ou ditar outra nota dispensa o texto guardado; um novo pode entrar.
 * --edition sobre nota já guardada responde `replaced` com o texto `previous`.
 * Nota aplicada e apagada à mão não volta (marcador `.applied`); `--edition`
 * limpa os marcadores. `stored_differs: true`: a edição tem outra nota.
 * `stored_dismissed: true`: há nota guardada dispensada e a edição está sem
 * nota (removida, apagada à mão ou reviewed regenerado, #16671).
 * Prefira `--text-file`: aspas, `$` e crase no texto não passam pelo shell.
 * Idempotente. Em edição com o texto antigo, gravar ou remover o substitui.
 * Depois de mudar, re-renderizar o HTML (Stage 4).
 *
 * O texto antigo pode ter um parágrafo que o editor acrescentou. Nesse caso
 * nada é gravado (exit 1, com o parágrafo no stderr); `--force` apaga assim mesmo.
 *
 * Stdout: JSON `{ action, note }`, com `action` em inserted | updated |
 * removed | no_change | show | stored | replaced. `--show` traz também
 * `applied` e `old_opening`: o texto fixo que ainda abre a edição, ou `null`.
 * `--show` com a nota recusada imprime o JSON e sai 1.
 * Exit: 0 ok · 1 arquivo ausente, nota recusada ou texto do editor em risco ·
 * 2 uso inválido.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { runCli } from "./lib/cli-exit.ts";
import { hasArrowForm } from "./lib/shared/arrow-glyph.ts";
import {
  EDITOR_NOTE_MARKER,
  extractCoverageLine,
  hasEditorNote,
  locateOpeningRange,
  maskIntroBoxes,
  OLD_OPENING_PARAGRAPH_RE,
} from "./lib/newsletter-parse.ts";
import { resolveEditionDir } from "./lib/find-current-edition.ts";
import { loadProjectEnvForCli } from "./lib/env-loader.ts";
loadProjectEnvForCli(import.meta.url); // #18076
refuseDryRunEntrypoint(import.meta.url, "set-editor-note.ts"); // #17821

const EDITOR_NOTE_SIGNATURE = "Pixel";
/** Acima disso a nota deixou de ser 1 a 2 frases: avisa, não recusa. */
const EDITOR_NOTE_SOFT_MAX_CHARS = 400;
/** Nota não usada é avisada só por esta janela (dias antes da edição). */
const UNUSED_NOTE_WINDOW_DAYS = 7;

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

function warnIfLong(note: string): void {
  if (note.length > EDITOR_NOTE_SOFT_MAX_CHARS) {
    console.error(`warn: set-editor-note: nota com ${note.length} caracteres; o combinado é 1 a 2 frases`);
  }
}

function aammddToUtc(aammdd: string): number {
  return Date.UTC(2000 + Number(aammdd.slice(0, 2)), Number(aammdd.slice(2, 4)) - 1, Number(aammdd.slice(4, 6)));
}

/** Raiz das edições a partir do dir de uma delas: aninhado `{AAMM}/{AAMMDD}` ou plano. */
function editionsRootOf(editionDir: string): string {
  const parent = dirname(resolve(editionDir));
  return /^\d{4}$/.test(basename(parent)) ? dirname(parent) : parent;
}

/** `.applied`: já entrou na edição. `.dismissed`: não reaplicar. Valem só para o mesmo texto. */
function hasMarker(notesDir: string, edition: string, kind: "applied" | "dismissed", note: string): boolean {
  const path = join(notesDir, `${edition}.${kind}`);
  return existsSync(path) && readFileSync(path, "utf8") === note;
}

function writeMarker(notesDir: string, edition: string, kind: "applied" | "dismissed", note: string): void {
  writeFileSync(join(notesDir, `${edition}.${kind}`), note, "utf8");
}

/** Notas recentes de datas anteriores que não estão no reviewed daquela edição. */
function unusedNotes(notesDir: string, editionsRoot: string, edition: string): { edition: string; note: string }[] {
  if (!/^\d{6}$/.test(edition) || !existsSync(notesDir)) return [];
  const oldest = aammddToUtc(edition) - UNUSED_NOTE_WINDOW_DAYS * 86_400_000;
  return readdirSync(notesDir)
    .filter((f) => /^\d{6}\.md$/.test(f))
    .map((f) => ({ edition: f.slice(0, 6), note: readFileSync(join(notesDir, f), "utf8").trim() }))
    .filter((n) => n.edition < edition && aammddToUtc(n.edition) >= oldest &&
      !hasMarker(notesDir, n.edition, "dismissed", n.note) && !hasMarker(notesDir, n.edition, "applied", n.note))
    .filter((n) => {
      const reviewed = join(resolveEditionDir(editionsRoot, n.edition), "02-reviewed.md");
      if (!existsSync(reviewed)) return true;
      const used = currentEditorNote(readFileSync(reviewed, "utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n"));
      return used?.trim() !== signEditorNote(n.note).trim();
    })
    .sort((a, b) => a.edition.localeCompare(b.edition));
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
  // #15730: o parágrafo antigo acaba na 1ª linha que fecha a frase; a linha do
  // editor colada logo abaixo, sem linha em branco, não sai junto.
  const rest = intro.slice(m.index);
  const stop = /([.!?)\]*_"”])[ \t]*(?=\r?\n)|\n[ \t]*\n|\n---/.exec(rest);
  const end = !stop ? intro.length : m.index + stop.index + (stop[1] ? stop[1].length : 0);
  return { start: m.index, end };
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
  "uso: set-editor-note.ts --edition AAMMDD (--text TEXTO | --text-file ARQ) | --list [--notes-dir DIR] | --edition-dir DIR (--text-file ARQ | --text TEXTO | --remove | --show) [--force]";

export function main(argv: string[] = process.argv.slice(2)): number {
  const { flags, values } = parseArgs(argv);
  // --edition saves approved text without creating an edition (#16567).
  const notesDir = resolve(values["notes-dir"] ?? (values["edition-dir"]
    ? join(editionsRootOf(values["edition-dir"]), "..", "editor-notes")
    : "data/editor-notes"));
  if (flags.has("list")) {
    if (values.edition || values["edition-dir"] || values.text !== undefined || values["text-file"] || flags.has("remove") || flags.has("show")) {
      console.error(USAGE); return 2;
    }
    console.log(JSON.stringify({ notes: existsSync(notesDir)
      ? readdirSync(notesDir).filter((f) => /^\d{6}\.md$/.test(f)).sort().map((f) => ({ edition: f.slice(0, 6), note: readFileSync(join(notesDir, f), "utf8").trim() })) : [] }));
    return 0;
  }
  if (values.edition) {
    const edition = values.edition;
    const date = /^\d{6}$/.test(edition) ? new Date(`20${edition.slice(0, 2)}-${edition.slice(2, 4)}-${edition.slice(4, 6)}T00:00:00Z`) : null;
    if (!date || !Number.isFinite(date.getTime()) || date.toISOString().slice(2, 10).replaceAll("-", "") !== edition ||
      values["edition-dir"] || flags.has("show") || flags.has("remove") ||
      [values.text, values["text-file"]].filter((v) => v !== undefined).length !== 1) {
      console.error(USAGE); return 2;
    }
    const text = values["text-file"] ? readFileSync(values["text-file"], "utf8") : values.text!;
    const reason = rejectEditorNote(text);
    if (reason) { console.error(`set-editor-note: nota recusada: ${reason}`); return 1; }
    const note = signEditorNote(text);
    warnIfLong(note);
    mkdirSync(notesDir, { recursive: true });
    const target = join(notesDir, `${edition}.md`);
    const previous = existsSync(target) ? readFileSync(target, "utf8").trim() : null;
    writeFileSync(target, note + "\n", "utf8");
    // Nova aprovação da data: o texto pode entrar de novo, mesmo que igual.
    for (const kind of ["applied", "dismissed"]) rmSync(join(notesDir, `${edition}.${kind}`), { force: true });
    console.log(JSON.stringify(previous !== null && previous !== note
      ? { action: "replaced", edition, note, previous }
      : { action: "stored", edition, note }));
    return 0;
  }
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
  const edition = basename(resolve(values["edition-dir"]));
  const storedPath = join(notesDir, `${edition}.md`);
  const stored = /^\d{6}$/.test(edition) && existsSync(storedPath) ? readFileSync(storedPath, "utf8").trim() : null;
  if (flags.has("show")) {
    let shown = md;
    let refused: string | null = null;
    // Aplicada antes e apagada à mão: a remoção do editor vale (#7401).
    if (!before && stored && hasMarker(notesDir, edition, "applied", stored) && !hasMarker(notesDir, edition, "dismissed", stored)) {
      writeMarker(notesDir, edition, "dismissed", stored);
    }
    if (!before && stored && !hasMarker(notesDir, edition, "dismissed", stored)) {
      const atRisk = editorTextInOldOpening(md);
      refused = rejectEditorNote(stored) ?? (atRisk.length ? `texto do editor na abertura antiga:\n${atRisk.join("\n\n")}` : null);
      if (!refused) {
        const note = signEditorNote(stored);
        warnIfLong(note);
        shown = setEditorNote(md, note);
        writeFileSync(path, bom + (crlf ? shown.replace(/\n/g, "\r\n") : shown), "utf8");
      }
    }
    const current = currentEditorNote(shown)?.trim();
    const matches = !!stored && current === signEditorNote(stored).trim();
    if (stored && matches) writeMarker(notesDir, edition, "applied", stored);
    const differs = !!stored && !!current && !matches &&
      !hasMarker(notesDir, edition, "applied", stored) && !hasMarker(notesDir, edition, "dismissed", stored);
    // #16671: dito a cada --show, não só no 1º: regenerar o reviewed (Etapa 2
    // refeita) deixa o mesmo rastro que apagar à mão. Quem decide é o editor.
    const dismissed = !!stored && !current && hasMarker(notesDir, edition, "dismissed", stored);
    if (dismissed) console.error(`warn: nota guardada dispensada, fora da edição (removida pelo editor ou 02-reviewed.md regenerado); não reaplicada. Pode já ter sido trocada por outra nota ditada no gate, que não tem cópia aqui. Guardada: ${stored}`);
    if (differs) console.error(`warn: a nota guardada difere da que está na edição (mantida a da edição). Guardada: ${stored}`);
    const unused = unusedNotes(notesDir, editionsRootOf(values["edition-dir"]), edition);
    if (refused) console.error(`set-editor-note: nota guardada não aplicada: ${refused}`);
    if (unused.length) console.error(`warn: notas guardadas não usadas em datas anteriores: ${unused.map((n) => n.edition).join(", ")}. Mostrar ao editor neste gate.`);
    console.log(JSON.stringify({ action: "show", applied: shown !== md, note: currentEditorNote(shown), old_opening: currentOldOpening(shown), ...(stored ? { stored_note: stored } : {}), ...(differs ? { stored_differs: true } : {}), ...(dismissed ? { stored_dismissed: true } : {}),...(unused.length ? { unused_notes: unused } : {}) }));
    return refused ? 1 : 0;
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
    warnIfLong(note);
    next = setEditorNote(md, note);
  }
  const changed = next !== md;
  if (changed) writeFileSync(path, bom + (crlf ? next.replace(/\n/g, "\r\n") : next), "utf8");
  // Só depois do reviewed gravado: remover ou ditar outra nota dispensa a guardada.
  if (stored) {
    const kept = !flags.has("remove") && currentEditorNote(next)?.trim() === signEditorNote(stored).trim();
    writeMarker(notesDir, edition, kept ? "applied" : "dismissed", stored);
  }
  const action = !changed ? "no_change" : flags.has("remove") ? "removed" : before ? "updated" : "inserted";
  console.log(JSON.stringify({ action, note: currentEditorNote(next) }));
  return 0;
}

if (isMainModule(import.meta.url)) {
  runCli(() => main(), { onError: (e) => console.error("set-editor-note:", e instanceof Error ? e.message : e) });
}
