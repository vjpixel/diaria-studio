/**
 * scripts/lib/file-conflict-versions.ts (#17767)
 *
 * Um arquivo e as cópias de conflito dele na mesma pasta, para leitor que
 * precisa ver o que só sobrou numa cópia. O bisync pode renomear as DUAS
 * versões (#13404), então as cópias contam mesmo sem o original.
 * `_conflitos-*` é subpasta e não é lida.
 */
import { readdirSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { conflictChainOriginalName, conflictCopyBelongsToStem } from "./sync-conflict-copy.ts";

export interface FileVersion {
  path: string;
  name: string;
  original: boolean;
}

/** Pasta inexistente = nenhuma versão; outro erro de listagem lança. */
export function listFileVersions(filePath: string, readdir: (dir: string) => string[] = readdirSync): FileVersion[] {
  const dir = dirname(filePath);
  const base = basename(filePath);
  const ext = extname(base);
  const stem = base.slice(0, base.length - ext.length);
  let names: string[];
  try {
    names = readdir(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error(`não consegui listar ${dir}: ${String(e)}`);
  }
  return names
    .filter((name) => {
      const original = conflictChainOriginalName(name) ?? name;
      // A extensão é conferida aqui: o helper aceita `-safeBackup-` de qualquer uma (.csv, .json.tmp).
      return original === base || (original.endsWith(ext) && conflictCopyBelongsToStem(original, stem, ext));
    })
    .map((name) => ({ path: join(dir, name), name, original: name === base }));
}
