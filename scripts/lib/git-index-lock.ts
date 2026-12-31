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

/**
 * `open`: processos com o lock aberto (donos). `inCheckout`: `git` rodando no
 * checkout sem o arquivo aberto (indício, não prova: `cat-file --batch`, pager
 * do log e `fsmonitor--daemon` ficam ali sem tocar o índice).
 */
export interface IndexLockOwners {
  open: number[];
  inCheckout: { pid: number; command: string }[];
}

/** `null` = não deu para conferir. */
export type IndexLockOwnerFinder = (lockPath: string) => IndexLockOwners | null;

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

/** Leituras de `/proc`; injetável para teste. */
export interface ProcReader {
  readdir: (path: string) => string[];
  readlink: (path: string) => string;
  readFile: (path: string) => string;
}

const realProc: ProcReader = {
  readdir: (p) => readdirSync(p),
  readlink: (p) => readlinkSync(p),
  readFile: (p) => readFileSync(p, "utf8"),
};

/** Só `git {subcomando}`: os demais argumentos podem trazer URL com credencial. */
function gitCommandLabel(cmdline: string): string {
  const args = cmdline.split("\0").slice(1);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "-c" || args[i] === "-C") i++;
    else if (args[i] && !args[i].startsWith("-")) return `git ${args[i]}`;
  }
  return "git";
}

const isDenied = (e: unknown): boolean => ["EACCES", "EPERM"].includes((e as NodeJS.ErrnoException).code ?? "");

/**
 * Só Linux (`/proc`). `git` que não dá para ler (outro usuário) e nenhum outro
 * indício → `null`, nunca "sem dono". Os worktrees em `.claude/worktrees/` têm
 * índice próprio e não contam.
 */
export function findIndexLockOwners(
  lockPath: string,
  proc: ProcReader = realProc,
  platform: NodeJS.Platform = process.platform,
): IndexLockOwners | null {
  if (platform !== "linux") return null;
  let pids: string[];
  let target: string;
  let workdir: string;
  try {
    pids = proc.readdir("/proc").filter((d) => /^\d+$/.test(d));
    target = realpathSync(lockPath);
    workdir = realpathSync(workdirOf(lockPath));
  } catch {
    return null;
  }
  const nested = `${workdir}${sep}.claude${sep}worktrees${sep}`;
  const owners: IndexLockOwners = { open: [], inCheckout: [] };
  let unreadableGit = false;
  for (const pid of pids) {
    // `comm` é legível mesmo em processo de outro usuário; falha = processo que morreu.
    let comm = "";
    try {
      comm = proc.readFile(`/proc/${pid}/comm`).trim();
    } catch {
      /* morreu */
    }
    // `git` e `git-*`; não `gitstatusd` nem outro daemon de prompt, que mora no checkout.
    const isGit = /^git(-|$)/.test(comm);
    const denied = (e: unknown) => {
      if (isGit && isDenied(e)) unreadableGit = true;
    };
    let holds = false;
    try {
      holds = proc.readdir(`/proc/${pid}/fd`).some((fd) => {
        try {
          return proc.readlink(`/proc/${pid}/fd/${fd}`) === target;
        } catch (e) {
          denied(e);
          return false;
        }
      });
    } catch (e) {
      denied(e);
    }
    if (holds) {
      owners.open.push(Number(pid));
      continue;
    }
    if (!isGit) continue;
    try {
      const cwd = proc.readlink(`/proc/${pid}/cwd`);
      if ((cwd === workdir || cwd.startsWith(`${workdir}${sep}`)) && !`${cwd}${sep}`.startsWith(nested)) {
        let command = comm;
        try {
          command = gitCommandLabel(proc.readFile(`/proc/${pid}/cmdline`));
        } catch {
          /* fica o comm */
        }
        owners.inCheckout.push({ pid: Number(pid), command });
      }
    } catch (e) {
      denied(e);
    }
  }
  if (unreadableGit && owners.open.length === 0 && owners.inCheckout.length === 0) return null;
  return owners;
}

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
  if (owners && owners.open.length > 0) {
    return `index.lock EM USO: ${head}, PID(s) ${owners.open.join(", ")}. Não mexa no arquivo: espere o git terminar e rode de novo.`;
  }
  const how = `confira que nenhum git está escrevendo neste checkout e só então mova o arquivo (mv "${lockPath}" "${lockPath}.orfao"), depois rode de novo.`;
  if (owners === null) return `index.lock presente: ${head}; não deu para conferir o processo dono. Antes de mexer, ${how}`;
  if (owners && owners.inCheckout.length > 0) {
    const list = owners.inCheckout.map((o) => `PID ${o.pid} \`${o.command}\``).join(", ");
    return (
      `index.lock presente: ${head}; há git rodando neste checkout (${list}) sem o arquivo aberto, e pode ou não ser o dono. ` +
      `Confira o que esse processo faz: se não for escrever no índice (leitor parado, pager, monitor), não adianta esperar por ele; ` +
      `${how}`
    );
  }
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
