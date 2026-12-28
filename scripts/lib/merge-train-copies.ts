/**
 * merge-train-copies.ts (#17448)
 *
 * Onde o trem de merge monta a cópia do repo, e a sobra de quem morreu no meio.
 * A cópia fica em disco porque o `/tmp` do `300` é tmpfs com cota por usuário.
 * O nome da pasta leva o PID de quem a criou: é o único jeito de distinguir a
 * cópia de um trem vivo da órfã de um processo morto (SIGKILL, OOM, reboot),
 * em que nenhum `finally` roda.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { removeWorktreeDirSafely } from "./worktree-remove.ts";
import type { TrainRunner } from "./merge-train-live.ts";

export function defaultTrainCopiesRoot(): string {
  return join(homedir(), ".cache", "diaria-rodadas", "merge-train");
}

/** Cria `{root}/{prefix}{pid}-XXXXXX`. */
export function makeTrainCopyDir(prefix: string, root: string = defaultTrainCopiesRoot(), pid: number = process.pid): string {
  mkdirSync(root, { recursive: true });
  return mkdtempSync(join(root, `${prefix}${pid}-`));
}

/** `EPERM` = o processo existe e é de outro usuário: conta como vivo. */
export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

const COPY_NAME_RE = /^merge-train-(\d+)-[A-Za-z0-9]{6}$/;

/**
 * Remove as cópias cujo processo dono já morreu, com o registro de worktree e a
 * branch local `merge-train/*` (que senão recusaria o próximo `worktree add -b`
 * do mesmo lote). Não toca a branch remota. Devolve as pastas removidas.
 */
export function sweepOrphanTrainCopies(
  runner: TrainRunner,
  mainCwd: string,
  root: string = defaultTrainCopiesRoot(),
  alive: (pid: number) => boolean = isPidAlive,
): string[] {
  let names: string[];
  try {
    names = readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") runner.warn(`não li ${root} (#17448): ${(err as Error).message}`);
    return [];
  }
  const removed: string[] = [];
  for (const name of names) {
    const match = COPY_NAME_RE.exec(name);
    if (!match || alive(Number(match[1]))) continue;
    const dir = join(root, name);
    // Sem `.git` o rev-parse responderia pelo repo de um diretório acima.
    const head = existsSync(join(dir, ".git")) ? runner.exec("git", ["rev-parse", "--abbrev-ref", "HEAD"], dir) : null;
    const branch = head?.ok ? head.stdout.trim() : "";
    // Força dupla: processo morto no `worktree add` deixa o lock "initializing".
    const gitRemove = runner.exec("git", ["worktree", "remove", "--force", "--force", dir], mainCwd);
    const rest = removeWorktreeDirSafely(dir);
    if (!rest.dirRemoved) {
      runner.warn(`cópia órfã do trem não saiu (#17448): ${dir} — ${rest.errors.join("; ") || gitRemove.stderr}`);
      continue;
    }
    if (branch.startsWith("merge-train/")) {
      const del = runner.exec("git", ["branch", "-D", branch], mainCwd);
      if (!del.ok) runner.warn(`git branch -D ${branch} falhou na limpeza da cópia órfã (#17448): ${del.stderr}`);
    }
    removed.push(dir);
  }
  return removed;
}
