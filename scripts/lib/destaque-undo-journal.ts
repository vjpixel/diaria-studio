/**
 * Diário para desfazer troca/reordenação de destaque (#17637).
 *
 * `swap-destaque.ts`, `swap-destaques.ts` e `reorder-destaques.ts` fotografam os
 * arquivos da edição antes de gravar; na saída do processo, o que mudou vira uma
 * entrada em `_internal/_forensic/undo-journal/`. `undo-destaque-change.ts`
 * desfaz da mais recente para a mais antiga.
 *
 * Compara conteúdo, não lista de arquivos: artefato novo que um desses scripts
 * passe a tocar já entra. `_forensic/` fica de fora (os backups do swap seguem
 * lá depois de desfazer).
 *
 * Arquivo que mudou DEPOIS da operação (edição manual, writer-destaque) faz o
 * desfazer parar sem gravar nada; `force` prossegue e guarda a versão atual em
 * `{entrada}/overwritten/`. Arquivo que a operação não tocou e mudou depois
 * (ex.: `03-social.md` após um swap) fica como está e sai em `left_as_is`.
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

/** Ligada no swap filho do `--restore --from`: quem registra é o processo pai. */
export const NO_UNDO_JOURNAL_ENV = "DIARIA_NO_UNDO_JOURNAL";

const TRACKED_DIRS = ["", "_internal", "_internal/fact-check-sources"];
const TRACKED_FILE = /\.(?:json|md|txt|html|jpe?g|png)$/i;

export interface UndoFile {
  path: string;
  /** sha256 antes/depois da operação; `null` = arquivo não existia. */
  before: string | null;
  after: string | null;
  /** mtime de antes: `edition-manual-edits.ts` lê mtime de arte. */
  mtime_ms: number | null;
}

export interface UndoEntry {
  dir: string;
  seq: number;
  op: string;
  args: string[];
  created_at: string;
  undone_at?: string;
  files: UndoFile[];
  /** sha256, depois da operação, dos arquivos que ela não mudou. */
  untouched: Record<string, string>;
}

interface Snap {
  content: Buffer;
  mtimeMs: number;
}

const journalRoot = (editionDir: string): string => resolve(editionDir, "_internal", "_forensic", "undo-journal");
const hashOf = (content: Buffer): string => createHash("sha256").update(content).digest("hex");
const currentHash = (path: string): string | null => (existsSync(path) ? hashOf(readFileSync(path)) : null);

function snapshotEdition(editionDir: string): Map<string, Snap> {
  const out = new Map<string, Snap>();
  for (const dir of TRACKED_DIRS) {
    const abs = resolve(editionDir, dir);
    if (!existsSync(abs)) continue;
    for (const e of readdirSync(abs, { withFileTypes: true })) {
      if (!e.isFile() || !TRACKED_FILE.test(e.name)) continue;
      const path = join(abs, e.name);
      out.set(dir ? `${dir}/${e.name}` : e.name, { content: readFileSync(path), mtimeMs: statSync(path).mtimeMs });
    }
  }
  return out;
}

/** Todas as entradas, da mais antiga à mais recente. Sem manifest legível, ignorada. */
export function listUndoEntries(editionDir: string): UndoEntry[] {
  const root = journalRoot(editionDir);
  if (!existsSync(root)) return [];
  const out: UndoEntry[] = [];
  for (const name of readdirSync(root)) {
    try {
      const m = JSON.parse(readFileSync(join(root, name, "manifest.json"), "utf8")) as Omit<UndoEntry, "dir">;
      if (Array.isArray(m.files)) out.push({ ...m, dir: join(root, name) });
    } catch {
      continue;
    }
  }
  return out.sort((a, b) => a.seq - b.seq);
}

function writeEntry(editionDir: string, op: string, args: string[], before: Map<string, Snap>): string | null {
  const after = snapshotEdition(editionDir);
  const files: UndoFile[] = [];
  for (const path of new Set([...before.keys(), ...after.keys()])) {
    const b = before.get(path);
    const a = after.get(path);
    const bh = b ? hashOf(b.content) : null;
    const ah = a ? hashOf(a.content) : null;
    if (bh !== ah) files.push({ path, before: bh, after: ah, mtime_ms: b?.mtimeMs ?? null });
  }
  if (files.length === 0) return null;
  const changedPaths = new Set(files.map((f) => f.path));
  const untouched = Object.fromEntries(
    [...after].filter(([path]) => !changedPaths.has(path)).map(([path, s]) => [path, hashOf(s.content)]),
  );
  const root = journalRoot(editionDir);
  mkdirSync(root, { recursive: true });
  const seq = 1 + Math.max(0, ...readdirSync(root).map((n) => Number.parseInt(n, 10) || 0));
  const dir = join(root, `${String(seq).padStart(4, "0")}-${op}`);
  for (const f of files) {
    if (f.before === null) continue;
    const to = join(dir, "before", f.path);
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, before.get(f.path)!.content);
  }
  mkdirSync(dir, { recursive: true });
  // Manifest por último: entrada pela metade não aparece em `listUndoEntries`.
  const manifest: Omit<UndoEntry, "dir"> = { seq, op, args, created_at: new Date().toISOString(), files, untouched };
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  return dir;
}

/**
 * Chamar depois das pré-condições e antes da 1ª escrita. A entrada é gravada no
 * `exit` do processo, o que cobre `process.exit` e falha no meio da operação.
 * Nunca derruba a operação: falha vira aviso.
 */
export function recordUndoOnExit(editionDir: string, op: string, args: string[] = process.argv.slice(2)): void {
  if (process.env[NO_UNDO_JOURNAL_ENV]) return;
  const warn = (e: unknown): void =>
    console.error(`AVISO: ${op}: sem registro para desfazer esta operação (${(e as Error).message}) (#17637).`);
  let before: Map<string, Snap>;
  try {
    before = snapshotEdition(editionDir);
  } catch (e) {
    warn(e);
    return;
  }
  process.once("exit", () => {
    try {
      if (writeEntry(editionDir, op, args, before)) {
        console.error(`Para desfazer: npx tsx scripts/undo-destaque-change.ts --edition-dir ${editionDir} (#17637)`);
      }
    } catch (e) {
      warn(e);
    }
  });
}

export interface UndoResult {
  status: "undone" | "would_undo" | "refused" | "nothing";
  op?: string;
  args?: string[];
  restored: string[];
  /** Mudaram depois da operação. */
  changed_since: string[];
  /** Criados ou mudados depois, fora do que a operação tocou: não são desfeitos. */
  left_as_is: string[];
  /** `force`: onde ficou a versão atual dos `changed_since`. */
  saved_current_to?: string;
}

/** Desfaz a operação mais recente ainda não desfeita. */
export function undoLastDestaqueChange(
  editionDir: string,
  opts: { force?: boolean; dryRun?: boolean; now?: Date } = {},
): UndoResult {
  const entry = listUndoEntries(editionDir).filter((e) => !e.undone_at).pop();
  if (!entry) return { status: "nothing", restored: [], changed_since: [], left_as_is: [] };
  const todo: UndoFile[] = [];
  const changed: string[] = [];
  for (const f of entry.files) {
    const now = currentHash(resolve(editionDir, f.path));
    if (now === f.before) continue;
    todo.push(f);
    if (now !== f.after) changed.push(f.path);
  }
  const touched = new Set(entry.files.map((f) => f.path));
  const leftAsIs = [...snapshotEdition(editionDir)]
    .filter(([path, s]) => !touched.has(path) && entry.untouched?.[path] !== hashOf(s.content))
    .map(([path]) => path)
    .sort();
  const base = { op: entry.op, args: entry.args, changed_since: changed, left_as_is: leftAsIs };
  const restored = todo.map((f) => f.path);
  if (changed.length > 0 && !opts.force) return { ...base, status: "refused", restored: [] };
  if (opts.dryRun) return { ...base, status: "would_undo", restored };

  // Ler todo o conteúdo de volta antes de escrever: entrada incompleta não desfaz pela metade.
  const contents = new Map<string, Buffer>();
  for (const f of todo) {
    if (f.before === null) continue;
    const content = readFileSync(join(entry.dir, "before", f.path));
    if (hashOf(content) !== f.before) throw new Error(`cópia de ${f.path} em ${entry.dir} corrompida; nada foi gravado`);
    contents.set(f.path, content);
  }
  const stamp = (opts.now ?? new Date()).toISOString();
  let savedTo: string | undefined;
  for (const rel of changed) {
    const from = resolve(editionDir, rel);
    if (!existsSync(from)) continue;
    savedTo ??= join(entry.dir, "overwritten", stamp.replace(/[:.]/g, "-"));
    const to = join(savedTo, rel);
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, readFileSync(from));
  }
  for (const f of todo) {
    const path = resolve(editionDir, f.path);
    const content = contents.get(f.path);
    if (content === undefined) {
      if (existsSync(path)) unlinkSync(path);
      continue;
    }
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
    if (f.mtime_ms !== null) utimesSync(path, new Date(f.mtime_ms), new Date(f.mtime_ms));
  }
  const failed = todo.filter((f) => currentHash(resolve(editionDir, f.path)) !== f.before).map((f) => f.path);
  if (failed.length > 0) {
    throw new Error(`desfazer incompleto (sync do Drive?): ${failed.join(", ")}; rode de novo com --force`);
  }
  const { dir, ...manifest } = entry;
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ ...manifest, undone_at: stamp }, null, 2) + "\n");
  return { ...base, status: "undone", restored, ...(savedTo ? { saved_current_to: savedTo } : {}) };
}
