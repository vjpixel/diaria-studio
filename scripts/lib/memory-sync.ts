/**
 * memory-sync.ts (#7533 item 5, #16525)
 *
 * Sincroniza o repo git dedicado de `memory/` (fora deste checkout, em
 * `~/.claude/projects/{slug}/memory/`): commit do que está pendente, rebase
 * sobre o remoto e push. A sequência de git é testável via spawner injetável.
 *
 * Invariantes (rodando sem ninguém olhando, #16525):
 *   - nunca `reset --hard`, `stash` ou force push; rebase que falha é abortado;
 *   - conflito previsível é detectado ANTES de tocar nos arquivos;
 *   - nada com cara de segredo, nem marcador de conflito, é commitado ou
 *     enviado (o repo recebe texto livre);
 *   - só age se o diretório é a raiz do próprio repo;
 *   - o upstream é nomeado (`<remote> <branch>`): não depende de `branch.*`
 *     configurado na máquina, e branch que não existe num remoto já povoado
 *     não é criada;
 *   - remoção em massa não é commitada nem enviada.
 *
 * Nunca lança: cada etapa que não permite seguir vira um outcome.
 */

import { existsSync } from "node:fs";
import { resolve } from "node:path";

export interface GitCommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

export type Spawner = (cmd: string, args: string[], cwd: string) => GitCommandResult;

export type MemorySyncStep =
  | "not-a-git-repo"
  | "detached-head"
  | "conflict-pending"
  | "conflict-markers"
  | "secret-refused"
  | "mass-delete-refused"
  | "branch-mismatch"
  | "merge-check-failed"
  | "rebase-stuck"
  | "state-unavailable"
  | "scan-unavailable"
  | "no-changes"
  | "committed"
  | "commit-failed"
  | "no-remote"
  | "fetch-failed"
  | "conflict"
  | "pull-rebase-failed"
  | "pushed"
  | "push-failed"
  | "locked";

export interface MemorySyncOutcome {
  step: MemorySyncStep;
  detail?: string;
  /** Falha de rede: tende a passar sozinha. */
  transient?: boolean;
}

/** Devolve os nomes dos padrões de segredo achados; `null` = não deu pra checar. */
export type SecretScanner = (text: string) => string[] | null;

export const MANUAL_SETUP_INSTRUCTIONS = [
  "1. Criar um repositório PRIVADO no GitHub (ex: vjpixel/diaria-memory) — 1x, numa máquina.",
  "2. Nessa máquina: cd <diretório de memória> && git init && git remote add origin <url-do-repo> && git add -A && git commit -m 'memory: seed inicial' && git push -u origin HEAD",
  "3. Nas demais máquinas, com o diretório de memória VAZIO: git clone <url-do-repo> <diretório de memória>. Se já houver memória local, guardar uma cópia antes de conectar.",
  "4. A partir daí a sincronização é automática (task no `300`, início de sessão nas demais).",
] as const;

const NETWORK_ERROR =
  /could not resolve host|unable to access|connection (?:refused|reset|timed out)|timed out|etimedout|network is unreachable|could not read from remote/i;
/** Recusa de credencial não passa sozinha, mesmo com cara de falha de rede. */
const AUTH_ERROR = /\b40[13]\b|publickey|authentication failed|permission denied/i;

/** Mais arquivos removidos ou esvaziados que isto, ou mais que a fração do acervo, não sai sozinho. */
export const MAX_DELETIONS = 20;
export const MAX_DELETION_RATIO = 0.2;
/** Abaixo disto a fração não conta: apagar 1 de 3 não é remoção em massa. */
export const MIN_DELETIONS_FOR_RATIO = 5;

function outcome(step: MemorySyncStep, r?: GitCommandResult, detail?: string): MemorySyncOutcome {
  const text = detail ?? (r ? (r.stderr || r.stdout).trim() : undefined);
  const o: MemorySyncOutcome = { step };
  if (text) o.detail = text;
  if (text && NETWORK_ERROR.test(text) && !AUTH_ERROR.test(text)) o.transient = true;
  return o;
}

const DIFF_FLAGS = ["--text", "--no-color", "--no-ext-diff", "--no-textconv"];

const hasConflictMarkers = (added: string) => /^\+<{7} /m.test(added) && /^\+>{7} /m.test(added);

export function isMassDeletion(deleted: number, total: number): boolean {
  if (deleted > MAX_DELETIONS) return true;
  return deleted >= MIN_DELETIONS_FOR_RATIO && deleted > total * MAX_DELETION_RATIO;
}

/** Blob vazio (sha-1) do git. */
const EMPTY_BLOB = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";

/** Arquivos apagados ou que ficaram com 0 byte, na saída de `git diff --raw --no-abbrev`. */
function countRemovedOrEmptied(raw: string): number {
  return raw.split("\n").filter((line) => {
    const m = /^:\d+ \d+ ([0-9a-f]+) ([0-9a-f]+) ([A-Z])/.exec(line);
    return m !== null && (m[3] === "D" || (m[2] === EMPTY_BLOB && m[1] !== EMPTY_BLOB && m[3] !== "A"));
  }).length;
}

/** Há rebase pela metade? Vale o diretório de estado, não `REBASE_HEAD`. */
function rebaseInProgress(memoryDir: string, git: (...args: string[]) => GitCommandResult): boolean {
  return ["rebase-merge", "rebase-apply"].some((name) => {
    const path = git("rev-parse", "--git-path", name);
    return path.status === 0 && existsSync(resolve(memoryDir, path.stdout.trim()));
  });
}

function addedLines(diff: string): string {
  return diff
    .split("\n")
    .filter((l) => l.startsWith("+"))
    .join("\n");
}

export function runMemorySync(
  memoryDir: string,
  spawner: Spawner,
  scan: SecretScanner,
  now: () => Date = () => new Date(),
): MemorySyncOutcome[] {
  const outcomes: MemorySyncOutcome[] = [];
  const git = (...args: string[]) => spawner("git", args, memoryDir);
  const stop = (o: MemorySyncOutcome) => {
    outcomes.push(o);
    return outcomes;
  };
  const refuse = (text: string): MemorySyncOutcome | null => {
    const found = scan(text);
    if (found === null) return { step: "scan-unavailable" };
    return found.length > 0 ? { step: "secret-refused", detail: found.join(", ") } : null;
  };
  /** Remoções de `diff <args>` contra o acervo em `base`. */
  const refuseDeletions = (base: string, ...args: string[]): MemorySyncOutcome | null => {
    const removed = git("diff", "--raw", "--no-abbrev", "-M", ...args);
    const all = git("ls-tree", "-r", "--name-only", base);
    if (removed.status !== 0 || all.status !== 0) return { step: "scan-unavailable" };
    const count = (s: string) => s.split("\n").filter(Boolean).length;
    const deleted = countRemovedOrEmptied(removed.stdout);
    return isMassDeletion(deleted, count(all.stdout))
      ? { step: "mass-delete-refused", detail: `${deleted} arquivo(s) removido(s) ou esvaziado(s)` }
      : null;
  };

  // `--show-cdup` vazio = raiz do repo. Sem isso, um diretório sem `.git`
  // dentro de outro repo commitaria no repo de fora.
  const top = git("rev-parse", "--show-cdup");
  if (top.status !== 0 || top.stdout.trim() !== "") return stop(outcome("not-a-git-repo", top));

  const head = git("symbolic-ref", "--short", "-q", "HEAD");
  const branch = head.stdout.trim();
  if (head.status !== 0 || !branch) return stop({ step: "detached-head" });

  for (const ref of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD"]) {
    if (git("rev-parse", "-q", "--verify", ref).status === 0) return stop({ step: "conflict-pending", detail: ref });
  }
  const before = git("status", "--porcelain");
  if (before.status !== 0) return stop(outcome("commit-failed", before));
  if (/^(DD|AU|UD|UA|DU|AA|UU) /m.test(before.stdout)) return stop({ step: "conflict-pending" });

  const add = git("add", "-A");
  if (add.status !== 0) return stop(outcome("commit-failed", add));
  const afterAdd = git("status", "--porcelain");
  if (afterAdd.status !== 0) return stop(outcome("commit-failed", afterAdd));
  if (afterAdd.stdout.trim()) {
    const staged = git("diff", "--cached", ...DIFF_FLAGS);
    if (staged.status !== 0) return stop({ step: "scan-unavailable" });
    const added = addedLines(staged.stdout);
    if (hasConflictMarkers(added)) return stop({ step: "conflict-markers" });
    const refused = refuse(added) ?? refuseDeletions("HEAD", "--cached");
    if (refused) return stop(refused);
    const message = `memory: auto-sync ${now().toISOString()}`;
    const commit = git("commit", "-m", message);
    if (commit.status !== 0) return stop(outcome("commit-failed", commit));
    outcomes.push({ step: "committed", detail: message });
  } else {
    outcomes.push({ step: "no-changes" });
  }

  const remotes = git("remote").stdout.split("\n").map((s) => s.trim()).filter(Boolean);
  if (remotes.length === 0) return stop({ step: "no-remote" });
  const remote = remotes.includes("origin") ? "origin" : remotes[0];

  const fetch = git("fetch", "--quiet", remote);
  if (fetch.status !== 0) return stop(outcome("fetch-failed", fetch));

  const upstream = `refs/remotes/${remote}/${branch}`;
  const hasUpstream = git("rev-parse", "-q", "--verify", upstream).status === 0;
  if (!hasUpstream) {
    // Remoto que já tem branch e nenhuma com este nome: enviar criaria uma
    // segunda linha de história que ninguém puxa.
    const others = git("for-each-ref", "--format=%(refname)", `refs/remotes/${remote}/`);
    if (others.status !== 0) return stop(outcome("fetch-failed", others));
    if (others.stdout.trim()) return stop({ step: "branch-mismatch", detail: branch });
  }
  const range = hasUpstream ? `${upstream}..HEAD` : "HEAD";

  // Também cobre commit feito à mão nesta máquina e ainda não enviado.
  const patches = git("log", "-p", "--format=", "--diff-merges=first-parent", ...DIFF_FLAGS, range);
  const messages = git("log", "--format=%B", range);
  if (patches.status !== 0 || messages.status !== 0) return stop({ step: "scan-unavailable" });
  const outgoing = addedLines(patches.stdout);
  if (hasConflictMarkers(outgoing)) return stop({ step: "conflict-markers" });
  const refused =
    refuse(`${messages.stdout}\n${outgoing}`) ?? (hasUpstream ? refuseDeletions(upstream, `${upstream}...HEAD`) : null);
  if (refused) return stop(refused);

  if (hasUpstream) {
    // exit 1 = o merge teria conflito; nada foi tocado.
    const trial = git("merge-tree", "--write-tree", "HEAD", upstream);
    if (trial.status === 1) return stop({ step: "conflict" });
    if (trial.status !== 0) return stop(outcome("merge-check-failed", trial));
    const rebase = git("-c", "rebase.autoStash=false", "rebase", upstream);
    if (rebase.status !== 0) {
      const abort = git("rebase", "--abort");
      // Sem rebase em andamento o abort também falha: aí não há o que destravar.
      const stuck = abort.status !== 0 && rebaseInProgress(memoryDir, git);
      return stop(stuck ? outcome("rebase-stuck", abort) : outcome("pull-rebase-failed", rebase));
    }
  }

  const push = git("push", "--quiet", "-u", remote, `HEAD:refs/heads/${branch}`);
  return stop(push.status === 0 ? { step: "pushed" } : outcome("push-failed", push));
}
