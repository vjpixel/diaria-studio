// HEAD do checkout lido direto do disco, para quando o `git` dos guards de
// commit falha ou passa do prazo (#17536, #17582).
import { readFileSync, statSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";

/**
 * `.git` (pasta, ou arquivo `gitdir: X`) aponta o diretório git do checkout,
 * onde ficam `HEAD`, `commondir` e os marcadores de operação. `checkoutRoot` é
 * a raiz, não uma subpasta. `null` quando não dá para ler.
 */
export function gitDirFromFs(checkoutRoot) {
  try {
    const dotGit = join(checkoutRoot, ".git");
    if (statSync(dotGit).isDirectory()) return dotGit;
    const m = /^gitdir: (.+?)\s*$/m.exec(readFileSync(dotGit, "utf8"));
    return m ? resolvePath(checkoutRoot, m[1]) : null;
  } catch {
    return null;
  }
}

/**
 * `{ kind: "branch", name }`, `{ kind: "detached" }` ou `{ kind: "error" }`.
 * `.invalid` é o HEAD falso do reftable.
 */
export function headStateFromFs(checkoutRoot) {
  const gitDir = gitDirFromFs(checkoutRoot);
  if (!gitDir) return { kind: "error" };
  try {
    const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
    const name = /^ref: refs\/heads\/(.+)$/.exec(head)?.[1];
    if (name && name !== ".invalid") return { kind: "branch", name };
    if (/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(head)) return { kind: "detached" };
  } catch {
    // ilegível: cai no erro abaixo
  }
  return { kind: "error" };
}
