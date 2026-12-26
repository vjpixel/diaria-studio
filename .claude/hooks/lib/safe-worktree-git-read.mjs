// (#17018) `git -C <worktree> status|diff` não entra no conjunto embutido de
// comandos somente-leitura do Claude Code
// (https://code.claude.com/docs/en/permissions#read-only-commands lista só
// "read-only forms of git"; medido: pede permissão em `default`/`acceptEdits`,
// enquanto `git status` puro passa). Regra de allow não serve: o `*` casa
// espaços, então `Bash(git -C * status *)` liberaria `git -C x push ... status`.
//
// Por isso o reconhecimento é estrito e só aceita a forma cujo efeito é o do
// `git status`/`git diff` puro no cwd da própria chamada. Flags por ALLOWLIST:
// o git aceita nome longo abreviado (`--outp=` vale `--output=`).

import { readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

// Sem aspas, `$`, crase, `;&|<>()`, glob, chave, barra invertida ou quebra de linha.
const SAFE_CHARS = /^[A-Za-z0-9 _./:=@^,+~-]+$/;

const STATUS_FLAGS =
  /^(-s|-b|-sb|-bs|--short|--branch|--porcelain(=(v1|v2))?|-u(no|normal|all)?|--untracked-files(=(no|normal|all))?|--ignored|--long|--ahead-behind|--no-ahead-behind)$/;

// Fora de propósito: `--output` (grava arquivo), `--no-index` (lê fora do
// repo), `--ext-diff` e `--textconv` (rodam programa).
const DIFF_FLAGS =
  /^(--stat(=[0-9,]+)?|--shortstat|--numstat|--name-only|--name-status|--summary|--cached|--staged|--check|--no-color|--no-ext-diff|--merge-base|--exit-code|--quiet|--patch|-p|-w|-R|-U[0-9]+|--unified=[0-9]+|--ignore-all-space|--find-renames|--diff-filter=[A-Za-z]+)$/;

// O kernel resolve o symlink ANTES do `..`; normalizar no texto aprovaria
// `link/..` que o git abre em outro lugar.
function hasDotDot(path) {
  return path.split("/").includes("..");
}

/** Operando que o git ou o shell poderiam levar para fora do repo. */
function escapesRepo(arg) {
  // `C:/…` fora do repo vira `--no-index` implícito no Windows.
  return arg.startsWith("/") || /^[A-Za-z]:/.test(arg) || /(^|[=:])~/.test(arg) || hasDotDot(arg);
}

/** `{ dir }` se o comando é `git -C <abs> status|diff` sem nada que escreva; senão `null`. */
export function parseGitRead(command) {
  if (typeof command !== "string" || !SAFE_CHARS.test(command)) return null;
  const [git, dashC, dir, sub, ...args] = command.trim().split(/ +/);
  if (git !== "git" || dashC !== "-C" || !dir?.startsWith("/") && !/^[A-Za-z]:\//.test(dir ?? "")) return null;
  if (hasDotDot(dir)) return null;
  const flags = sub === "status" ? STATUS_FLAGS : sub === "diff" ? DIFF_FLAGS : null;
  if (!flags) return null;
  let operandsOnly = false;
  for (const arg of args) {
    if (!operandsOnly && arg === "--") operandsOnly = true;
    else if (!operandsOnly && arg.startsWith("-")) {
      if (!flags.test(arg)) return null;
    } else if (escapesRepo(arg)) return null;
  }
  return { dir };
}

/** Raiz do checkout que contém `start`, ou `null`. */
function checkoutRoot(start) {
  for (let dir = start; ; dir = dirname(dir)) {
    if (statSync(join(dir, ".git"), { throwIfNoEntry: false })) return dir;
    if (dirname(dir) === dir) return null;
  }
}

/** O checkout é o principal do studio ou um worktree vinculado a ele. */
function belongsToRepo(root, repoRoot) {
  const main = realpathSync.native(repoRoot);
  if (root === main) return true;
  const gitFile = join(root, ".git");
  if (!statSync(gitFile).isFile()) return false;
  const target = /^gitdir: (.+)$/m.exec(readFileSync(gitFile, "utf8"))?.[1]?.trim();
  if (!target) return false;
  // Sem `resolve()`: ele colapsa o `..` no texto, antes do symlink.
  const gitDir = isAbsolute(target) ? target : `${root}/${target}`;
  return dirname(realpathSync.native(gitDir)) === join(main, ".git", "worktrees");
}

/**
 * `-C` aponta a raiz do checkout em que a chamada já está. Outro worktree, clone
 * ou repo alheio (config própria roda programa no `status`) não passa.
 */
export function isOwnWorktreeGitRead(command, cwd, repoRoot) {
  const parsed = parseGitRead(command);
  if (!parsed || !cwd || !repoRoot) return false;
  try {
    const root = checkoutRoot(realpathSync.native(cwd));
    return !!root && realpathSync.native(parsed.dir) === root && belongsToRepo(root, repoRoot);
  } catch {
    return false;
  }
}
