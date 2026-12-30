#!/usr/bin/env node
/**
 * scripts/cleanup-tmp-300.ts (#8828)
 *
 * ─── Contexto ────────────────────────────────────────────────────────────
 *
 * Em 25/09/2026 o `/tmp` do servidor `300` (tmpfs de 15 GB) estourou a
 * cota (EDQUOT), derrubando TODO comando Bash de TODA sessão de Claude Code
 * ativa na máquina — o harness grava saída de shell em
 * `/tmp/claude-{uid}/<projeto>/<sessionId>/...`. Depois da limpeza manual,
 * uso ficou em 9,8 GB de 15 GB (65%), dos quais só ~24 MB em
 * `/tmp/claude-1000` — o `/tmp/claude-1000` deste projeto NUNCA foi o
 * gargalo real.
 *
 * ─── Diagnóstico (rodado ao vivo nesta unidade, `du` real na máquina `300`) ─
 *
 * Os maiores consumidores de `/tmp` (`du -sh` por entrada de topo,
 * 25/09/2026, ~9,8 GB total) são, em ordem:
 *
 *   1. `tsx-1000/` (2,1 GB) — cache de compilação do `tsx`, cresce com
 *      cada versão/hash de módulo já rodado na máquina. Sistema (cache do
 *      `tsx` propriamente dito, não deste repo).
 *   2-N. Dezenas de diretórios com nome aleatório de 21-24 caracteres
 *      (ex: `wFRjPRlkD4Ls9HDNCZfKL/`, 929 MB; `aHMldX7iJrSS5OG3ur_8P/`,
 *      573 MB; `x4hPK5Rk7PL73tFZtI9KA/`, 316 MB — dezenas de MB a quase 1 GB
 *      cada), todos contendo só um subdiretório `ssr/<hash>` — padrão de
 *      cache SSR do `wrangler`/`esbuild` (este projeto publica Workers
 *      Cloudflare via `wrangler`). Ferramenta de terceiro, não código
 *      deste repo — `wrangler` não limpa esses diretórios sozinho.
 *   - `hermes-wt/` (850 MB), `wt-hermes-*` — worktrees do Hermes (cron
 *      externo a este repo, ver `CLAUDE.md` §"infra do kind `continuo`").
 *   - `gh-cli-cache/` (352 MB), `node-compile-cache/` (319 MB) — caches de
 *      sistema/ferramenta (gh CLI, V8 compile cache), não deste repo.
 *   - `wt-fix-*`, `wt-*`, `diaria-*-worktree`, `work-isolated-*`,
 *      `continuo-*-impl` (dezenas de MB a ~85 MB cada) — clones de
 *      isolamento de worktree criados pelo PRÓPRIO HARNESS do Claude Code
 *      quando `isolation: "worktree"` cai no fallback fora do checkout
 *      (ver item 22 de `context/overnight-dispatch-rules.md` — "Refusing
 *      to use ... as an isolation worktree" — e a memória
 *      `worktree-sandbox-isolated-clone-fallback.md`). Comportamento do
 *      harness, fora do alcance de um fix de código deste repo.
 *   - `/tmp/claude-1000/` (24 MB) — o que ESTE script cobre.
 *
 * Em 25/09 nenhum vazamento deste repo aparecia; em 24/12 os testes já
 * tinham deixado dezenas de milhares de diretórios (#16932).
 *
 * ─── O que este script FAZ ──────────────────────────────────────────────────
 *
 * Cobre só o que É deste projeto dentro de `/tmp`: os diretórios de sessão
 * do Claude Code em `/tmp/claude-{uid}/<projeto>/<sessionId>/` e os
 * arquivos `.output` de tarefas em background dentro deles
 * (`<sessionId>/tasks/*.output`). Lógica de decisão pura em
 * `scripts/lib/tmp-cleanup.ts` (`planTmpCleanup`) — este arquivo só faz
 * I/O: varre o disco, consulta `listActiveSessions()`
 * (`scripts/lib/session-registry.ts`) pra nunca apagar sessão ativa, e
 * aplica o plano.
 *
 * **Guard de idade OBRIGATÓRIO**: diretório de sessão só é candidato com
 * mais de `SESSION_DIR_MIN_AGE_MS` (2 dias) desde a última modificação
 * DENTRO dele (mtime recursivo, não só do diretório em si — o diretório-pai
 * não muda de mtime quando um arquivo dentro dele é tocado). `.output`
 * files só com mais de `OUTPUT_FILE_MIN_AGE_MS` (1 dia) E
 * `OUTPUT_FILE_MIN_SIZE_BYTES` (~50 MB).
 *
 * Cobre também (#16932): diretórios `mkdtemp` com prefixo usado em `test/`
 * (do próprio usuário, sem `.git`, sem processo dentro, parados há mais de 1
 * dia) e os arquivos do cache `/tmp/tsx-{uid}` com mais de 1 dia.
 *
 * Cobre também (#17453) as sobras paradas há 1 dia em `~/.cache/diaria/tmp`, a
 * reserva de `TMPDIR` das tasks.
 *
 * Cobre também (#17384) as pastas curtas `/tmp/claude-{uid}/s/{número}` (só
 * nome numérico; nada mais dentro de `claude-{uid}` fora dos slugs). Sai só a
 * parada há 2 dias, sem sessão ativa, sem processo com cwd ou arquivo aberto
 * nela. Se há repositório git dentro, sai tudo menos o que tem trabalho só ali
 * (#17453, `repoHasLocalWork`); com worktree, submódulo ou bare, fica inteira. Sem conseguir ler `/proc`, nenhuma delas sai.
 *
 * Com arquivo de sessão ilegível, ou o registro inteiro (#17900), não saem pasta
 * de sessão, `.output` nem pasta `s/`; o resto segue e o exit code não muda.
 *
 * ## Uso
 *
 *   npx tsx scripts/cleanup-tmp-300.ts               # aplica de verdade
 *   npx tsx scripts/cleanup-tmp-300.ts --dry-run      # só imprime o plano
 *   npx tsx scripts/cleanup-tmp-300.ts --claude-dir /tmp/claude-1000  # override (testes/outra máquina)
 *   npx tsx scripts/cleanup-tmp-300.ts --tmp-root /tmp                # onde procurar teste/cache tsx
 *
 * ## Registro na task agendada
 *
 * `scripts/lib/scheduled-tasks.ts` → `Diaria-Tmp-Cleanup` (daily). Como os
 * demais scripts deste registro, a task nasce DECLARADA — armar o timer
 * systemd de verdade na máquina `300` (`scripts/setup-systemd-timers.ts`)
 * é ação POSTERIOR do editor, fora do escopo deste PR (a issue #8828 pede
 * só o REGISTRO, não `systemctl enable` ao vivo).
 */
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, type Dirent } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import { hasFlag, getArg, isMainModule } from "./lib/cli-args.ts";
import { resolveRepoRoot, listActiveSessions, sessionsRegistryUnverifiableReason } from "./lib/session-registry.ts";
import { skippedSessionFilesReason } from "./lib/shared-session-guard.ts";
import { applyCliAction } from "./lib/cli-args.ts";
import {
  planTmpCleanup,
  planFreedOutputBytes,
  shortSessionDirName,
  SESSION_DIR_MIN_AGE_MS,
  TEST_TMP_MIN_AGE_MS,
  extractTmpPrefixes,
  matchTmpPrefix,
  type SessionDirCandidate,
  type OutputFileCandidate,
} from "./lib/tmp-cleanup.ts";
import { fallbackTmpDir } from "./lib/writable-tmpdir.ts";
import { RUN_TMPDIR_PREFIX } from "./lib/run-tmpdir.ts";

const LOG_PREFIX = "[cleanup-tmp-300]";

/** Default: `/tmp/claude-{uid}` — mesmo esquema que o harness usa pra
 *  nomear o diretório-base de sessão (visto ao vivo na máquina `300`:
 *  `/tmp/claude-1000`, uid 1000). `process.getuid` não existe no Windows —
 *  cai pro literal `/tmp/claude-1000` só como fallback de tipo (este script
 *  só roda em Linux/servidor, nunca na máquina Windows do editor). */
function defaultClaudeDir(): string {
  const uid = typeof process.getuid === "function" ? process.getuid() : 1000;
  return `/tmp/claude-${uid}`;
}

/** `mtimeMs` mais recente entre o próprio caminho e todo conteúdo dentro
 *  dele (recursivo) — um diretório de sessão cujo `.output` foi escrito
 *  ontem não deve parecer "velho" só porque o diretório em si foi criado
 *  há semanas. Falha de stat em qualquer entrada (ex: symlink quebrado) é
 *  ignorada — não deve derrubar a varredura inteira.
 *
 *  **NUNCA segue symlink (#10063).** A versão anterior usava
 *  `readdirSync(path, { recursive: true })`, que no Node 24 DESCE em
 *  symlink de diretório (medido: `a/up -> ..` vira `a/up/a/up/...` até o
 *  ELOOP) e materializa a lista inteira em memória. Scratchpads de sessão
 *  guardam symlinks pro `data/` (Google Drive) e pro `node_modules` do repo —
 *  a varredura enumerava o `data/` inteiro a cada sessão e estourava o
 *  heap (4,3 GB, `FATAL ERROR: ... JavaScript heap out of memory`) todo dia
 *  desde 06/10/2026, com a unit `diaria-tmp-cleanup` vermelha. Agora a
 *  descida é iterativa (pilha explícita, um diretório por vez), usa
 *  `lstat` (mtime do PRÓPRIO link, nunca do alvo) e só desce em diretório
 *  real (`Dirent.isDirectory()` é `false` para symlink).
 *
 *  `stopAtMs` (opcional): retorna assim que achar um mtime `>= stopAtMs` —
 *  o caller só precisa saber se a sessão é "recente demais", não o valor
 *  exato, e diretório recente costuma ter arquivo recente logo no topo. */
export function newestMtimeMs(path: string, stopAtMs: number = Number.POSITIVE_INFINITY): number {
  let newest = 0;
  try {
    newest = lstatSync(path).mtimeMs;
  } catch {
    return 0;
  }
  if (newest >= stopAtMs) return newest;
  const stack: string[] = [path];
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      try {
        const m = lstatSync(full).mtimeMs;
        if (m > newest) newest = m;
      } catch {
        continue; // removida entre o readdir e o lstat — ignora.
      }
      if (newest >= stopAtMs) return newest;
      if (entry.isDirectory()) stack.push(full);
    }
  }
  return newest;
}

/** Diretório de PROJETO (o que o harness cria como
 *  `/tmp/claude-{uid}/<slug-do-caminho-do-projeto>/`) sempre nasce de um
 *  path absoluto slugificado — visto ao vivo (`-home-vjpixel-diaria-studio`,
 *  `-home-vjpixel-OneDrive-Documentos-...`) sempre começa com `-` (o `/`
 *  inicial do path vira `-`). `/tmp/claude-{uid}` também guarda entradas
 *  INTERNAS DO HARNESS que não são projeto nenhum — `bundled-skills/`,
 *  `bash-edit-diff/` (achado ao vivo no self-review desta unidade: sem este
 *  filtro, `bash-edit-diff/<hash>/` seria tratado como "sessão" de um
 *  "projeto" `bash-edit-diff`, e podado como sessão morta se envelhecesse —
 *  apagando estado do harness compartilhado por TODAS as sessões, não
 *  código deste projeto). Restringir a slugs que começam com `-` evita
 *  descer nesses diretórios internos. */
export function looksLikeProjectSlug(name: string): boolean {
  return name.startsWith("-");
}

export function collectSessionDirs(claudeDir: string, now: number = Date.now()): SessionDirCandidate[] {
  const out: SessionDirCandidate[] = [];
  if (!existsSync(claudeDir)) return out;
  let projectSlugs: string[];
  try {
    projectSlugs = readdirSync(claudeDir);
  } catch {
    return out;
  }
  for (const slug of projectSlugs) {
    if (!looksLikeProjectSlug(slug)) continue;
    const projectDir = join(claudeDir, slug);
    let stat;
    try {
      stat = statSync(projectDir);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) continue; // arquivos soltos direto em claudeDir (ex: cache-break-state-*.json) não são sessão
    let sessionIds: string[];
    try {
      sessionIds = readdirSync(projectDir);
    } catch {
      continue;
    }
    for (const sessionId of sessionIds) {
      const sessionPath = join(projectDir, sessionId);
      let sStat;
      try {
        sStat = statSync(sessionPath);
      } catch {
        continue;
      }
      if (!sStat.isDirectory()) continue;
      // Parar no limiar de idade: acima dele o plano já classifica como
      // "recente" e o valor exato não muda a decisão (#10063).
      out.push({ sessionId, path: sessionPath, mtimeMs: newestMtimeMs(sessionPath, now - SESSION_DIR_MIN_AGE_MS) });
    }
  }
  return out;
}

export function collectOutputFiles(sessionDirs: readonly SessionDirCandidate[]): OutputFileCandidate[] {
  const out: OutputFileCandidate[] = [];
  for (const dir of sessionDirs) {
    const tasksDir = join(dir.path, "tasks");
    if (!existsSync(tasksDir)) continue;
    let files: string[];
    try {
      files = readdirSync(tasksDir);
    } catch {
      continue;
    }
    for (const f of files) {
      if (!f.endsWith(".output")) continue;
      const p = join(tasksDir, f);
      try {
        const st = statSync(p);
        out.push({ path: p, sizeBytes: st.size, mtimeMs: st.mtimeMs });
      } catch {
        // arquivo removido entre o readdir e o stat — ignora.
      }
    }
  }
  return out;
}

/** Prefixos usados em `test/` (recursivo), mais os dos runners. */
export function collectTestPrefixes(testDir: string): Set<string> {
  const prefixes = new Set<string>([RUN_TMPDIR_PREFIX, "run-tests-workers-"]);
  let files: string[] = [];
  try {
    files = readdirSync(testDir, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts"));
  } catch (err) {
    console.error(`${LOG_PREFIX} não li ${testDir}:`, err);
  }
  for (const f of files) {
    try {
      for (const p of extractTmpPrefixes(readFileSync(join(testDir, f), "utf8"))) prefixes.add(p);
    } catch {
      // diretório com nome `.ts` ou arquivo removido — ignora.
    }
  }
  return prefixes;
}

/**
 * Alvos, dentro de `root`, de cwd e arquivos abertos de processos vivos
 * (`/proc`). `null` quando a verificação não aconteceu: `/proc` ilegível ou
 * nenhum link lido (o próprio processo sempre tem um cwd legível).
 */
export function readPathsInUse(root: string, procDir: string = "/proc"): string[] | null {
  const out: string[] = [];
  let readAny = false;
  const add = (link: string): void => {
    try {
      const target = readlinkSync(link);
      readAny = true;
      if (target.startsWith(`${root}/`)) out.push(target);
    } catch {
      // processo encerrou, ou é de outro usuário.
    }
  };
  let pids: string[];
  try {
    pids = readdirSync(procDir).filter((n) => /^\d+$/.test(n));
  } catch {
    return null;
  }
  for (const pid of pids) {
    add(join(procDir, pid, "cwd"));
    try {
      for (const fd of readdirSync(join(procDir, pid, "fd"))) add(join(procDir, pid, "fd", fd));
    } catch {
      // idem.
    }
  }
  return readAny ? out : null;
}

/** Como `readPathsInUse`, para quem aceita só a idade quando não há `/proc`. */
export function pathsInUse(root: string, procDir: string = "/proc"): string[] {
  return readPathsInUse(root, procDir) ?? [];
}

/** `true` se algum de `paths` é `dir` ou está dentro dele. `separator` entra por parâmetro para o teste do Windows. */
export function hasPathAtOrUnder(paths: readonly string[], dir: string, separator: string = sep): boolean {
  return paths.some((p) => p === dir || p.startsWith(dir + separator));
}

export interface ShortDirInspection {
  /** mtime mais recente dentro da pasta (do próprio link, nunca do alvo). */
  newestMs: number;
  /** Uso em disco (blocos alocados), sem seguir symlink. */
  bytes: number;
  /** Há qualquer `.git` dentro (lido também pelo alarme de ocupação). */
  hasGit: boolean;
  /** Raízes de clone comum (pasta que contém um diretório `.git`). */
  repos: string[];
  /** Há git que depende de outro repositório, ou de que outro dependa: worktree,
   *  submódulo, bare, `--separate-git-dir`, `--shared`/`--reference`. */
  unusualGit: boolean;
  /** Repositórios de onde clones daqui leem objetos (`objects/info/alternates`). */
  alternates: string[];
  /** `false` se algo não pôde ser lido: a pasta não é apagável. */
  complete: boolean;
}

export function inspectShortDir(dir: string): ShortDirInspection {
  const result: ShortDirInspection = { newestMs: 0, bytes: 0, hasGit: false, repos: [], unusualGit: false, alternates: [], complete: true };
  const visit = (path: string): boolean => {
    try {
      const st = lstatSync(path);
      if (st.mtimeMs > result.newestMs) result.newestMs = st.mtimeMs;
      result.bytes += (st.blocks ?? 0) * 512;
      return st.isDirectory();
    } catch {
      result.complete = false;
      return false;
    }
  };
  const stack = visit(dir) ? [dir] : [];
  while (stack.length > 0) {
    const current = stack.pop() as string;
    let names: string[];
    try {
      names = readdirSync(current);
    } catch {
      result.complete = false;
      continue;
    }
    const insideGitDir = basename(current) === ".git";
    if (!insideGitDir && ["HEAD", "objects", "refs"].every((n) => names.includes(n))) result.unusualGit = true;
    if (basename(current) === "info" && names.includes("alternates")) {
      result.unusualGit = true;
      try {
        const lines = readFileSync(join(current, "alternates"), "utf8").split("\n").filter(Boolean);
        // Caminho relativo parte da pasta `objects`.
        result.alternates.push(...lines.map((l) => resolve(current, "..", l)));
      } catch {
        result.complete = false;
      }
    }
    if (insideGitDir && names.includes("worktrees")) result.unusualGit = true;
    for (const name of names) {
      const full = join(current, name);
      const isDir = visit(full);
      if (isDir) stack.push(full);
      if (name === ".git") {
        result.hasGit = true;
        if (isDir) result.repos.push(current);
        else result.unusualGit = true;
      }
    }
  }
  return result;
}

export interface ShortDirEntry {
  path: string;
  bytes: number;
}

export interface ShortDirPlan {
  remove: ShortDirEntry[];
  active: ShortDirEntry[];
  young: ShortDirEntry[];
  inUse: ShortDirEntry[];
  /** Paradas em que `keep` fica (repositório com trabalho só ali, ou a pasta toda). */
  git: (ShortDirEntry & { keep: string[] })[];
  /** Paradas, mas sem como conferir (processos ou conteúdo ilegível). */
  unverified: ShortDirEntry[];
}

/** Pastas `claude-{uid}/s/{número}` reais (nem `s` nem a entrada podem ser symlink). */
export function listShortDirs(claudeDir: string): string[] {
  const base = join(claudeDir, "s");
  try {
    if (!lstatSync(base).isDirectory()) return [];
    return readdirSync(base, { withFileTypes: true })
      .filter((e) => e.isDirectory() && /^\d+$/.test(e.name))
      .map((e) => join(base, e.name));
  } catch {
    return [];
  }
}

/** Ignorado pelo git que se refaz sozinho; qualquer outro ignorado (`data/`, `.env`) conta como trabalho. */
const REGENERABLE_IGNORED: ReadonlySet<string> = new Set(["node_modules", ".wrangler", "dist", "coverage", ".cache", ".venv", "__pycache__"]);

/**
 * `true` se apagar o clone comum `repo` perderia trabalho: alteração não
 * commitada, não rastreada ou escondida (`assume-unchanged`, `skip-worktree`),
 * arquivo ignorado que não se refaz, stash, ou commit fora de qualquer remoto.
 * Erro ou timeout do git também dá `true`. Commit só no reflog NÃO conta. Só
 * lê: sem os locks opcionais o `status` regravaria o índice e rejuvenesceria a
 * pasta. Worktree ligado, submódulo e afins não chegam aqui (`unusualGit`).
 */
export function repoHasLocalWork(repo: string): boolean {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: "0" };
  // Herdados de um hook, apontariam o git para outro repositório.
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"]) delete env[k];
  const git = (...args: string[]): string | null => {
    const r = spawnSync("git", ["-c", "core.fsmonitor=false", "-C", repo, ...args], { env, encoding: "utf8", timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
    return r.status === 0 && !r.error ? r.stdout : null;
  };
  // `.git` inválido faria o git subir até um repositório pai.
  const top = git("rev-parse", "--show-toplevel");
  try {
    if (top === null || realpathSync(top.trim()) !== realpathSync(repo)) return true;
  } catch {
    return true;
  }
  const status = git("status", "--porcelain", "-z", "--untracked-files=all", "--ignored=matching");
  if (status === null) return true;
  const onlyRegenerable = status
    .split("\0")
    .filter(Boolean)
    .every((line) => line.startsWith("!! ") && REGENERABLE_IGNORED.has(basename(line.slice(3))));
  if (!onlyRegenerable) return true;
  const files = git("ls-files", "-v");
  if (files === null || /^[a-zS] /m.test(files)) return true;
  // `--all` inclui o stash.
  return git("rev-list", "-n1", "--all", "--not", "--remotes") !== "";
}

/** Caminhos a apagar em `dir` para sobrar só `keep` (e as pastas até eles). */
export function pathsExcept(dir: string, keep: readonly string[]): string[] {
  if (keep.some((k) => k === dir || dir.startsWith(k + sep))) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (keep.includes(full)) return [];
    return keep.some((k) => k.startsWith(full + sep)) ? pathsExcept(full, keep) : [full];
  });
}

/** Decide o destino de cada pasta `s/{número}` (#17384). `claudeDir` já resolvido (realpath). */
export function planShortDirs(
  paths: readonly string[],
  activeNames: ReadonlySet<string>,
  inUse: readonly string[] | null,
  now: number = Date.now(),
  hasLocalWork: (repo: string) => boolean = repoHasLocalWork,
): ShortDirPlan {
  const plan: ShortDirPlan = { remove: [], active: [], young: [], inUse: [], git: [], unverified: [] };
  const inspected = paths.map((path) => ({ path, info: inspectShortDir(path) }));
  const alternates = inspected.flatMap(({ info }) => info.alternates);
  for (const { path, info } of inspected) {
    const entry = { path, bytes: info.bytes };
    if (activeNames.has(basename(path))) plan.active.push(entry);
    else if (info.newestMs > now - SESSION_DIR_MIN_AGE_MS) plan.young.push(entry);
    else if (inUse && hasPathAtOrUnder(inUse, path)) plan.inUse.push(entry);
    else if (inUse === null || !info.complete) plan.unverified.push(entry);
    else {
      // Fora do clone comum, preserva a pasta inteira: apagar um lado quebra o outro.
      const lender = alternates.some((a) => a.startsWith(path + sep));
      const keep = info.unusualGit || lender ? [path] : info.repos.filter(hasLocalWork);
      if (keep.length > 0) plan.git.push({ ...entry, keep });
      else plan.remove.push(entry);
    }
  }
  return plan;
}

const gb = (entries: readonly ShortDirEntry[]): string =>
  `${(entries.reduce((sum, e) => sum + e.bytes, 0) / 1024 ** 3).toFixed(2)} GB`;

export function describeShortDirPlan(plan: ShortDirPlan): string[] {
  const part = (label: string, entries: readonly ShortDirEntry[]): string => `${entries.length} ${label} (${gb(entries)})`;
  return [
    `${LOG_PREFIX} pastas s/: ${part("candidatas a remoção", plan.remove)}, ${part("de sessão ativa", plan.active)}, ` +
      `${part("recentes", plan.young)}, ${part("com processo vivo", plan.inUse)}, ${part("com git só local", plan.git)}, ` +
      `${part("sem verificação", plan.unverified)}.`,
    ...plan.git.flatMap((e) => e.keep.map((r) => `${LOG_PREFIX} preservado (git com trabalho só local ou ligado a outro): ${r}`)),
    ...plan.unverified.map((e) => `${LOG_PREFIX} preservada (não deu para conferir, ${gb([e])}): ${e.path}`),
  ];
}

/** `true` se nada lá dentro foi tocado desde `cutoffMs` e (com `checkGit`) não há `.git`. Não segue symlink. */
function isAbandoned(dir: string, cutoffMs: number, checkGit: boolean): boolean {
  const stack = [dir];
  try {
    if (lstatSync(dir).mtimeMs >= cutoffMs) return false;
    while (stack.length > 0) {
      const current = stack.pop() as string;
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        if (checkGit && entry.name === ".git") return false;
        const full = join(current, entry.name);
        if (lstatSync(full).mtimeMs >= cutoffMs) return false;
        if (entry.isDirectory()) stack.push(full);
      }
    }
  } catch {
    return false; // não deu pra olhar tudo: fica.
  }
  return true;
}

export function collectStaleTestDirs(
  tmpRoot: string,
  prefixes: ReadonlySet<string>,
  inUse: readonly string[],
  now: number = Date.now(),
): string[] {
  const uid = process.getuid?.();
  let entries: Dirent[];
  try {
    entries = readdirSync(tmpRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((entry) => {
    const prefix = entry.isDirectory() ? matchTmpPrefix(entry.name, prefixes) : null;
    if (!prefix) return [];
    const path = join(tmpRoot, entry.name);
    try {
      if (uid !== undefined && lstatSync(path).uid !== uid) return [];
    } catch {
      return [];
    }
    if (hasPathAtOrUnder(inUse, path)) return [];
    // O TMPDIR de uma execução de teste contém repos git de fixture.
    return isAbandoned(path, now - TEST_TMP_MIN_AGE_MS, prefix !== RUN_TMPDIR_PREFIX) ? [path] : [];
  });
}

/** Sobras paradas da reserva de TMPDIR das tasks (#17453), mesma idade das de teste. */
export function collectStaleFallback(dir: string, now: number, inUse: readonly string[] | null): string[] {
  if (inUse === null) return [];
  const cutoff = now - TEST_TMP_MIN_AGE_MS;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return []; // a reserva só existe se a cota já estourou alguma vez.
  }
  return names.map((name) => join(dir, name)).filter((path) => {
    if (hasPathAtOrUnder(inUse, path)) return false;
    try {
      const st = lstatSync(path);
      return st.isDirectory() ? isAbandoned(path, cutoff, true) : st.mtimeMs < cutoff;
    } catch {
      return false;
    }
  });
}

/** Arquivos comuns do cache do tsx parados há 1 dia (os pipes de IPC ficam). */
export function collectStaleTsxCache(cacheDir: string, now: number = Date.now()): string[] {
  let entries: Dirent[];
  try {
    if (!lstatSync(cacheDir).isDirectory()) return [];
    entries = readdirSync(cacheDir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((entry) => {
    const path = join(cacheDir, entry.name);
    try {
      return entry.isFile() && now - lstatSync(path).mtimeMs >= TEST_TMP_MIN_AGE_MS ? [path] : [];
    } catch {
      return [];
    }
  });
}

/** Apaga cada diretório e loga o caminho do que saiu (#17278). Devolve quantos saíram. */
export function removeDirs(paths: readonly string[], log: (line: string) => void = console.log): number {
  let removed = 0;
  for (const path of paths) {
    try {
      rmSync(path, { recursive: true, force: true });
      removed += 1;
      log(`${LOG_PREFIX} removido diretório ${path}`);
    } catch (err) {
      console.error(`${LOG_PREFIX} falha ao remover ${path}:`, err);
    }
  }
  return removed;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const isDryRun = hasFlag(argv, "dry-run");
  const claudeDir = getArg(argv, "claude-dir") || defaultClaudeDir();
  const repoRoot = resolveRepoRoot();

  // #17900: sem o registro inteiro, "sessão ativa" é desconhecido. Depois de
  // bloqueado, fica bloqueado até o fim da execução.
  let blocked = false;
  const sessionsBlocked = (): boolean => {
    if (!blocked) {
      const reason = sessionsRegistryUnverifiableReason(repoRoot) ?? skippedSessionFilesReason(repoRoot);
      if (reason) {
        blocked = true;
        console.log(`${LOG_PREFIX} preservando pastas de sessão, .output e pastas s/ nesta execução: ${reason}`);
      }
    }
    return blocked;
  };

  const now = Date.now();
  const sessionDirs = collectSessionDirs(claudeDir, now);
  const outputFiles = collectOutputFiles(sessionDirs);
  const activeSessionIds = new Set(listActiveSessions(repoRoot).map((s) => s.sessionId));

  const plan = planTmpCleanup(sessionDirs, outputFiles, activeSessionIds, now);
  const realClaudeDir = existsSync(claudeDir) ? realpathSync(claudeDir) : claudeDir;
  const activeNames = new Set([...activeSessionIds].map(shortSessionDirName));
  const shortPlan = planShortDirs(listShortDirs(realClaudeDir), activeNames, readPathsInUse(realClaudeDir), now);
  if (sessionsBlocked()) {
    plan.sessionDirsToRemove = [];
    plan.outputFilesToRemove = [];
    shortPlan.remove = [];
    shortPlan.git = [];
  }
  let freedBytes = planFreedOutputBytes(plan);

  const tmpRoot = resolve(getArg(argv, "tmp-root") || "/tmp");
  const testDirs = collectStaleTestDirs(tmpRoot, collectTestPrefixes(join(repoRoot, "test")), pathsInUse(tmpRoot), now);
  const tsxFiles = collectStaleTsxCache(join(tmpRoot, `tsx-${process.getuid?.() ?? 1000}`), now);
  console.log(`${LOG_PREFIX} tmpRoot=${tmpRoot} diretórios de teste parados: ${testDirs.length}; arquivos do cache tsx: ${tsxFiles.length}.`);

  // Bloqueado, as contagens sairiam zeradas e enganariam.
  if (!blocked) {
    console.log(
      `${LOG_PREFIX} claudeDir=${claudeDir} sessões: ${plan.sessionDirsToRemove.length} candidatas a remoção, ` +
        `${plan.sessionDirsSkippedActive.length} ativas (protegidas), ${plan.sessionDirsSkippedYoung.length} recentes (protegidas). ` +
        `.output: ${plan.outputFilesToRemove.length} candidatos (${Math.round(freedBytes / 1024 / 1024)} MB), ` +
        `${plan.outputFilesSkipped.length} abaixo do limiar.`,
    );
    for (const line of describeShortDirPlan(shortPlan)) console.log(line);
  }

  // Caminho de teste na linha de comando não alcança a reserva real.
  const isolated = Boolean(getArg(argv, "claude-dir") || getArg(argv, "tmp-root"));
  const staleFallback = (): string[] =>
    isolated ? [] : collectStaleFallback(fallbackTmpDir(), Date.now(), readPathsInUse(fallbackTmpDir()));

  if (isDryRun) {
    for (const p of staleFallback()) console.log(`${LOG_PREFIX} --dry-run: removeria da reserva ${p}`);
    for (const d of shortPlan.remove) console.log(`${LOG_PREFIX} --dry-run: removeria diretório ${d.path} (${gb([d])})`);
    for (const d of shortPlan.git) console.log(`${LOG_PREFIX} --dry-run: limparia ${d.path} (${gb([d])}), menos ${d.keep.join(", ")}`);
    for (const d of plan.sessionDirsToRemove) console.log(`${LOG_PREFIX} --dry-run: removeria diretório ${d.path}`);
    for (const f of plan.outputFilesToRemove) console.log(`${LOG_PREFIX} --dry-run: removeria arquivo ${f.path} (${Math.round(f.sizeBytes / 1024 / 1024)} MB)`);
    for (const d of testDirs) console.log(`${LOG_PREFIX} --dry-run: removeria diretório de teste ${d}`);
    console.log(`${LOG_PREFIX} --dry-run: nada foi removido.`);
    return;
  }

  let removedDirs = sessionsBlocked() ? 0 : removeDirs(plan.sessionDirsToRemove.map((d) => d.path));
  // A varredura leva tempo: cada pasta é reconferida logo antes de sair, para
  // ver a sessão retomada no meio dela.
  for (const { path } of [...shortPlan.remove, ...shortPlan.git.filter((d) => !d.keep.includes(d.path))]) {
    try {
      const names = new Set(listActiveSessions(repoRoot).map((s) => shortSessionDirName(s.sessionId)));
      const now2 = planShortDirs([path], names, readPathsInUse(realClaudeDir));
      // Depois do replanejamento, que roda git e demora.
      if (sessionsBlocked()) break;
      removedDirs += removeDirs([...now2.remove.map((d) => d.path), ...now2.git.flatMap((d) => pathsExcept(d.path, d.keep))]);
    } catch (err) {
      console.error(`${LOG_PREFIX} falha ao limpar ${path}:`, err);
    }
  }
  removeDirs(staleFallback());
  let removedFiles = 0;
  if (sessionsBlocked()) freedBytes = 0;
  for (const f of blocked ? [] : plan.outputFilesToRemove) {
    try {
      rmSync(f.path, { force: true });
      removedFiles += 1;
    } catch (err) {
      console.error(`${LOG_PREFIX} falha ao remover ${f.path}:`, err);
    }
  }
  // Os arquivos do cache tsx são milhares e não entram no log.
  let removedTmp = removeDirs(testDirs);
  for (const path of tsxFiles) {
    try {
      rmSync(path, { force: true });
      removedTmp += 1;
    } catch (err) {
      console.error(`${LOG_PREFIX} falha ao remover ${path}:`, err);
    }
  }
  console.log(`${LOG_PREFIX} removidos de ${tmpRoot}: ${removedTmp} entrada(s) de teste/cache tsx.`);
  console.log(`${LOG_PREFIX} removidos: ${removedDirs} diretório(s) de sessão, ${removedFiles} arquivo(s) .output (~${Math.round(freedBytes / 1024 / 1024)} MB).`);
}

if (isMainModule(import.meta.url)) {
  // #17443: `--help` e flag desconhecida param aqui, antes de qualquer remoção.
  const exit = applyCliAction(process.argv.slice(2), {
    script: "scripts/cleanup-tmp-300.ts",
    booleans: ["dry-run"],
    values: ["claude-dir", "tmp-root"],
    usage: [
      "uso: npx tsx scripts/cleanup-tmp-300.ts [--dry-run] [--claude-dir <dir>] [--tmp-root <dir>] [--help | -h]",
      "Sem --dry-run REMOVE as sobras paradas em /tmp (é o que a task Diaria-Tmp-Cleanup faz).",
    ].join("\n"),
  });
  if (exit !== null) process.exitCode = exit;
  else
    main().catch((e) => {
      console.error(`${LOG_PREFIX} erro:`, e);
      process.exitCode = 1;
    });
}
