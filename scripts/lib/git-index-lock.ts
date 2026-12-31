/**
 * git-index-lock.ts (#18108): diz o que é o `.git/index.lock` que fez um
 * comando git falhar: idade, se há processo dono e o que fazer.
 *
 * Só lê. Nunca apaga nem move lock: um lock em uso apagado corrompe o índice
 * de quem está escrevendo, e a falta de dono aqui é indício, não prova (o git
 * pode fechar o arquivo e seguir com o lock, ex.: commit com editor aberto).
 */
import { readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, sep } from "node:path";

/** Abaixo disto o lock pode ser de um git que o diagnóstico não enxergou. */
export const INDEX_LOCK_OLD_MS = 5 * 60_000;

/** PIDs donos; `[]` = nenhum achado; `null` = não deu para conferir. */
export type IndexLockOwnerFinder = (lockPath: string) => number[] | null;

export interface IndexLockDeps {
  now?: () => number;
  findOwners?: IndexLockOwnerFinder;
}

/** Diretório de trabalho do índice travado (checkout principal ou worktree vinculado). */
function workdirOf(lockPath: string): string {
  const gitDir = dirname(lockPath);
  if (basename(gitDir) === ".git") return dirname(gitDir);
  try {
    // `.git/worktrees/X/gitdir` aponta para `{worktree}/.git`.
    return dirname(readFileSync(`${gitDir}${sep}gitdir`, "utf8").trim());
  } catch {
    return dirname(gitDir);
  }
}

/**
 * Dono = processo com o lock aberto, ou processo `git` com cwd no mesmo
 * checkout (os worktrees em `.claude/worktrees/` têm índice próprio e não
 * contam). Só Linux (`/proc`), e só enxerga processos do mesmo usuário.
 */
export const findIndexLockOwners: IndexLockOwnerFinder = (lockPath) => {
  if (process.platform !== "linux") return null;
  let pids: string[];
  let target: string;
  let workdir: string;
  try {
    pids = readdirSync("/proc").filter((d) => /^\d+$/.test(d));
    target = realpathSync(lockPath);
    workdir = realpathSync(workdirOf(lockPath));
  } catch {
    return null;
  }
  const nested = `${workdir}${sep}.claude${sep}worktrees${sep}`;
  const owners: number[] = [];
  for (const pid of pids) {
    // Processo que morreu no meio ou de outro usuário: cada leitura falha sozinha.
    let holds = false;
    try {
      holds = readdirSync(`/proc/${pid}/fd`).some((fd) => {
        try {
          return readlinkSync(`/proc/${pid}/fd/${fd}`) === target;
        } catch {
          return false;
        }
      });
    } catch {
      /* sem permissão */
    }
    if (!holds) {
      try {
        const cwd = readlinkSync(`/proc/${pid}/cwd`);
        holds =
          // `git` e `git-*`; não `gitstatusd` nem outro daemon de prompt, que mora no checkout.
          /^git(-|$)/.test(readFileSync(`/proc/${pid}/comm`, "utf8").trim()) &&
          (cwd === workdir || cwd.startsWith(`${workdir}${sep}`)) &&
          !`${cwd}${sep}`.startsWith(nested);
      } catch {
        /* sem permissão */
      }
    }
    if (holds) owners.push(Number(pid));
  }
  return owners;
};

function formatAge(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const min = Math.round(s / 60);
  return min < 120 ? `${min} min` : `${Math.round(min / 60)} h`;
}

/** Diagnóstico de um lock existente; `null` se o arquivo já não está lá. */
export function describeIndexLock(lockPath: string, deps: IndexLockDeps = {}): string | null {
  let mtimeMs: number;
  try {
    mtimeMs = statSync(lockPath).mtimeMs;
  } catch {
    return null;
  }
  const ageMs = (deps.now ?? Date.now)() - mtimeMs;
  const head = `${lockPath} (idade ${formatAge(ageMs)})`;
  const owners = (deps.findOwners ?? findIndexLockOwners)(lockPath);
  if (owners && owners.length > 0) {
    return `index.lock EM USO: ${head}, PID(s) ${owners.join(", ")}. Não mexa no arquivo: espere o git terminar e rode de novo.`;
  }
  const how = `confira que nenhum git roda neste checkout e mova o arquivo (mv "${lockPath}" "${lockPath}.orfao"), depois rode de novo.`;
  if (owners === null) return `index.lock presente: ${head}; não deu para conferir o processo dono. Antes de mexer, ${how}`;
  if (ageMs < INDEX_LOCK_OLD_MS) {
    return `index.lock recente: ${head}, sem processo dono visível. Espere alguns minutos e rode de novo antes de mexer nele.`;
  }
  return `index.lock ÓRFÃO: ${head}, sem processo dono. O que fazer: ${how}`;
}

/** Acha o lock citado no stderr do git e diagnostica; `null` se não há lock citado ou ele já sumiu. */
export function indexLockNoteFromStderr(stderr: string, deps: IndexLockDeps = {}): string | null {
  // O caminho entre aspas sobrevive à tradução da mensagem do git.
  const m = stderr.match(/'([^'\n]*[\\/]index\.lock)'/);
  return m ? describeIndexLock(m[1], deps) : null;
}
