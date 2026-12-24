/**
 * memory-sync.ts (#7533 item 5, #16525, #16660)
 *
 * Sincroniza o repo git dedicado de `memory/` (fora deste checkout, em
 * `~/.claude/projects/{slug}/memory/`): commit do que está pendente, rebase
 * sobre o remoto e push. Vira merge quando há merge local ainda não enviado ou
 * quando o único conflito é o `MEMORY.md` (#16660). A sequência de git é testável via spawner injetável.
 *
 * Invariantes (rodando sem ninguém olhando, #16525):
 *   - nunca `reset --hard`, `stash` ou force push; rebase ou merge que falha é
 *     abortado, e merge cujo push falha é desfeito com `reset --keep`;
 *   - conflito previsível é detectado ANTES de tocar nos arquivos;
 *   - o `MEMORY.md` em conflito só é resolvido quando os dois lados apenas
 *     acrescentaram linhas, e o resultado mantém todas elas;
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

import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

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
  | "merge-failed"
  | "merge-stuck"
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

const INDEX_FILE = "MEMORY.md";

/** `side` contém todas as linhas de `base`, na mesma ordem (só acrescentou). */
function onlyAdds(base: string, side: string): boolean {
  const lines = side.split("\n");
  let at = 0;
  return base.split("\n").every((line) => {
    const found = lines.indexOf(line, at);
    at = found + 1;
    return found >= 0;
  });
}

/** Toda linha não vazia de `side` está em `merged`, pelo menos tantas vezes. */
function keepsAllLines(side: string, merged: string): boolean {
  const left = new Map<string, number>();
  for (const line of merged.split("\n")) left.set(line, (left.get(line) ?? 0) + 1);
  return side.split("\n").every((line) => {
    if (!line.trim()) return true;
    const n = left.get(line) ?? 0;
    left.set(line, n - 1);
    return n > 0;
  });
}

/** OIDs (base, nossa, deles) quando o índice é o único arquivo em conflito no `merge-tree`. */
function indexOnlyConflict(trial: string): string[] | null {
  const entries = trial.split("\n\n")[0].split("\n").slice(1).filter(Boolean);
  const parsed = entries.map((l) => /^\d+ ([0-9a-f]+) [123]\t(.*)$/.exec(l));
  if (parsed.length !== 3 || parsed.some((m) => m?.[2] !== INDEX_FILE)) return null;
  return parsed.map((m) => m![1]);
}

/**
 * União das linhas dos dois lados, ou `null` se não dá pra garantir que nada se
 * perde. Não regenera pelo manifesto: linha escrita à mão no índice não está
 * no `_index.json` nem no frontmatter, e sumiria.
 */
function unionIndex(oids: string[], git: (...args: string[]) => GitCommandResult): string | null {
  const blobs = oids.map((oid) => git("cat-file", "blob", oid));
  if (blobs.some((r) => r.status !== 0)) return null;
  const [base, ours, theirs] = blobs.map((r) => r.stdout);
  if (!onlyAdds(base, ours) || !onlyAdds(base, theirs)) return null;
  const tmp = mkdtempSync(join(tmpdir(), "memory-sync-"));
  try {
    const paths = [ours, base, theirs].map((body, i) => {
      const path = join(tmp, String(i));
      writeFileSync(path, body);
      return path;
    });
    const union = git("merge-file", "-p", "--union", ...paths);
    const merged = union.stdout;
    return union.status === 0 && keepsAllLines(ours, merged) && keepsAllLines(theirs, merged) ? merged : null;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Merge do upstream, com o índice já resolvido quando houve conflito nele.
 * Devolve `null` se commitou; em qualquer falha, aborta.
 */
function mergeUpstream(
  memoryDir: string,
  git: (...args: string[]) => GitCommandResult,
  upstream: string,
  index: string | null,
  message: string,
): MemorySyncOutcome | null {
  let failed: MemorySyncOutcome | null = null;
  try {
    const merge = git("-c", "merge.autoStash=false", "-c", "rerere.enabled=false", "merge", "--no-ff", "--no-commit", upstream);
    if (index === null) {
      if (merge.status !== 0) failed = outcome("merge-failed", merge);
    } else {
      // Só escreve se o merge parou exatamente onde o ensaio previu.
      const unmerged = git("diff", "--name-only", "--diff-filter=U");
      if (merge.status !== 1 || unmerged.stdout.trim() !== INDEX_FILE) failed = outcome("merge-failed", merge);
      else {
        writeFileSync(join(memoryDir, INDEX_FILE), index);
        const add = git("add", "--", INDEX_FILE);
        if (add.status !== 0) failed = outcome("merge-failed", add);
      }
    }
    if (!failed) {
      const commit = git("commit", "-m", message);
      if (commit.status !== 0) failed = outcome("merge-failed", commit);
    }
  } catch (e) {
    failed = { step: "merge-failed", detail: (e as Error).message };
  }
  if (!failed) return null;
  const abort = git("merge", "--abort");
  // Sem merge em andamento o abort também falha: aí não há o que destravar.
  const stuck = abort.status !== 0 && git("rev-parse", "-q", "--verify", "MERGE_HEAD").status === 0;
  return stuck ? outcome("merge-stuck", abort) : failed;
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

  // OID fixado aqui: um `git fetch` de fora no meio não pode fazer o índice ser
  // unido com uma versão e o merge ser feito com outra.
  const resolved = git("rev-parse", "-q", "--verify", `refs/remotes/${remote}/${branch}`);
  const hasUpstream = resolved.status === 0;
  const upstream = resolved.stdout.trim();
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

  /** HEAD antes do merge e o merge criado aqui, para desfazê-lo se o push falhar. */
  let undo: { previous: string; merged: string } | null = null;
  // Upstream já contido no HEAD (ex.: merge resolvido à mão): só falta o push (#16660).
  const contained = hasUpstream ? git("merge-base", "--is-ancestor", upstream, "HEAD") : null;
  if (contained && contained.status !== 0) {
    if (contained.status !== 1) return stop(outcome("merge-check-failed", contained));
    // exit 1 = o merge teria conflito; nada foi tocado.
    const trial = git("merge-tree", "--write-tree", "HEAD", upstream);
    if (trial.status !== 0 && trial.status !== 1) return stop(outcome("merge-check-failed", trial));
    let index: string | null = null;
    if (trial.status === 1) {
      const stages = indexOnlyConflict(trial.stdout);
      index = stages && unionIndex(stages, git);
      if (index === null) return stop({ step: "conflict" });
    }
    // Rebase achataria um merge local e refaria o conflito já resolvido nele.
    const merges = git("rev-list", "--merges", range);
    if (merges.status !== 0) return stop(outcome("merge-check-failed", merges));
    if (index !== null || merges.stdout.trim()) {
      const previous = git("rev-parse", "HEAD");
      if (previous.status !== 0) return stop(outcome("merge-failed", previous));
      const failed = mergeUpstream(memoryDir, git, upstream, index, `memory: auto-sync merge ${now().toISOString()}`);
      if (failed) return stop(failed);
      undo = { previous: previous.stdout.trim(), merged: git("rev-parse", "HEAD").stdout.trim() };
    } else {
      const rebase = git("-c", "rebase.autoStash=false", "rebase", upstream);
      if (rebase.status !== 0) {
        const abort = git("rebase", "--abort");
        // Sem rebase em andamento o abort também falha: aí não há o que destravar.
        const stuck = abort.status !== 0 && rebaseInProgress(memoryDir, git);
        return stop(stuck ? outcome("rebase-stuck", abort) : outcome("pull-rebase-failed", rebase));
      }
    }
  }

  const push = git("push", "--quiet", "-u", remote, `HEAD:refs/heads/${branch}`);
  if (push.status === 0) return stop({ step: "pushed" });
  const failed = outcome("push-failed", push);
  if (undo) {
    // Commit feito por fora depois do merge sairia da branch junto; e `--keep`
    // recusa sobrescrever mudança local. Nos dois casos o merge fica.
    const untouched = git("rev-parse", "HEAD").stdout.trim() === undo.merged;
    const kept = !untouched || git("reset", "--quiet", "--keep", undo.previous).status !== 0;
    if (kept) {
      const why = untouched ? "o reset recusou" : "o HEAD mudou";
      failed.detail = [failed.detail, `merge local mantido: ${why}`].filter(Boolean).join(" | ");
    }
  }
  return stop(failed);
}
