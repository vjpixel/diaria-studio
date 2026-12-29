/**
 * scripts/triage-preserved-worktrees.ts (#12374)
 *
 * Irmão de `cleanup-merged-worktrees.ts`: aquele remove o que é seguro e
 * PRESERVA todo worktree com trabalho não commitado (#7304); este faz a
 * triagem do que ficou preservado e oferece uma rota de descarte com resgate.
 *
 * Modo padrão = RELATÓRIO, somente leitura: lista cada worktree com arquivo
 * sujo ou commit não enviado, com idade, contagem de sujos, commits fora do
 * remoto, estado da PR da branch, lock e uso por sessão viva, e o veredito
 * (`descartavel`/`manter`, regra em `scripts/lib/worktree-triage.ts`).
 *
 * `--discard` = descarte com resgate, só dos `descartavel` (e, com `--only`,
 * só dos nomes listados). Para cada um, ANTES de remover, grava em
 * `{rescue-dir}/{AAAA-MM-DD}/{nome}/` (já existindo, `{nome}-2`, `-3`...):
 *   - `tracked.diff`            — `git diff --binary HEAD` (rastreados, staged + unstaged);
 *   - `untracked.txt`           — lista dos arquivos untracked (não ignorados);
 *   - `untracked/`              — CÓPIA do conteúdo desses untracked, caminho preservado
 *                                 (symlink não é seguido: alvo em `untracked-symlinks.json`);
 *   - `tracked-raw/`            — só quando há rastreado sujo e o `git diff` sai vazio
 *                                 (sujeira só de fim de linha com `core.autocrlf`, #14336):
 *                                 CÓPIA crua desses arquivos, caminho preservado;
 *   - `unpushed-commits.patch`  — `git format-patch --stdout HEAD --not --remotes`;
 *   - `meta.json`               — os fatos da triagem, HEAD e data.
 * Confere que os arquivos foram gravados (tamanho no disco = bytes gerados;
 * cópia dos untracked por tamanho + sha256) e só então remove. Untracked acima
 * do teto (`--rescue-max-files`, default 2000; `--rescue-max-mb`, default 100)
 * deixam o worktree `manter`, com o motivo no relatório. Logo antes de
 * remover, reconfere a PR aberta da branch (em detached HEAD, #12394: que o
 * HEAD segue detached e sem commit fora do remoto). Se a remoção falhar depois do
 * unlock, o lock volta com a razão original.
 * Nunca remove worktree em uso por sessão viva, com lock ativo/recente ou com
 * PR aberta (a regra completa está na lib). `rescue-dir` default é
 * `{checkout principal}/data/worktree-rescue`; sem esse `data/`, o descarte recusa.
 *
 * Uso:
 *   npx tsx scripts/triage-preserved-worktrees.ts [--root <repo>] [--json]
 *       [--all] [--min-idle-days N] [--session-id <id>]
 *       [--rescue-max-files N] [--rescue-max-mb N]
 *       [--discard [--only nome1,nome2] [--rescue-dir <dir>]]
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { gitEnv } from "./lib/git-env.ts";
import { resolveMainCheckoutRoot } from "./lib/main-checkout-root.ts"; // #17864
import { requireSessionRegistryRoot, skippedSessionFilesReason } from "./lib/shared-session-guard.ts"; // #17864
import { parseArgsWithTrueDefault as parseArgs, isMainModule, refuseDryRun } from "./lib/cli-args.ts";
import { listActiveSessions, type SessionRecord } from "./lib/session-registry.ts";
import { annotateLiveSessions } from "./lib/worktree-cwd-guard.ts";
import {
  excludeMainWorktree,
  filterOutInUseWorktrees,
  getWorktreeLastActivityMsSafe,
  parseWorktreePorcelain,
  removeWorktreeSafe,
  selectInUseWorktreeNames,
  worktreeNameFromPath,
  type WorktreeEntry,
} from "./cleanup-merged-worktrees.ts";
import {
  buildPreservedSection,
  classifyForDiscard,
  DEFAULT_MIN_IDLE_MS,
  DEFAULT_RESCUE_LIMITS,
  nextFreeRescueDir,
  parseLockPid,
  parseLockReasons,
  renderTriageReport,
  rescueSubdirFor,
  summarizePorcelainStatus,
  summarizePrState,
  untrackedOverLimit,
  upsertPreservedSection,
  type PrSummary,
  type RescueLimits,
  type TriageDecision,
  type TriageFacts,
  type UntrackedSize,
} from "./lib/worktree-triage.ts";
import { isSameRepoPr } from "./lib/trusted-item-author.ts";

const GIT_TIMEOUT_MS = 60_000;
const MAX_BUFFER = 512 * 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface TriageDeps {
  /** `gh pr list --head B --state all`; `null` quando a consulta falha. */
  prsForBranch: (branch: string) => PrSummary[] | null;
  listActiveSessions: () => { sessions: SessionRecord[]; readable: boolean };
  /** `true` vivo, `false` morto, `null` sem como conferir. */
  isPidAlive: (pid: number) => boolean | null;
  removeWorktree: (path: string) => { ok: boolean; error?: string };
  nowMs: number;
  log: (line: string) => void;
}

function git(args: string[], cwd: string): { ok: boolean; stdout: Buffer; stderr: string } {
  try {
    const r = spawnSync("git", args, { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: MAX_BUFFER, env: gitEnv() });
    return { ok: r.status === 0, stdout: r.stdout ?? Buffer.alloc(0), stderr: (r.stderr ?? Buffer.alloc(0)).toString("utf8") };
  } catch (e) {
    return { ok: false, stdout: Buffer.alloc(0), stderr: (e as Error).message };
  }
}

export function prsForBranchViaGh(branch: string, cwd: string): PrSummary[] | null {
  try {
    const r = spawnSync(
      "gh",
      ["pr", "list", "--head", branch, "--state", "all", "--json", "number,state,isCrossRepository,headRefOid", "--limit", "20"],
      { cwd, encoding: "utf8", timeout: 15_000 },
    );
    if (r.status !== 0) return null;
    const parsed = JSON.parse(r.stdout ?? "") as unknown;
    if (!Array.isArray(parsed)) return null;
    // #16481: `--head` casa só o nome; PR de fork (ou sem os campos) não prova
    // que a branch já teve PR, senão liberaria o descarte do worktree.
    return parsed.filter(
      (p): p is PrSummary =>
        typeof p === "object" && p !== null && typeof (p as PrSummary).number === "number" &&
        isSameRepoPr(p) && typeof (p as { headRefOid?: unknown }).headRefOid === "string",
    );
  } catch {
    return null;
  }
}

export function isPidAliveSafe(pid: number): boolean | null {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    // EPERM = existe, mas é de outro usuário: vivo.
    if (code === "EPERM") return true;
    return null;
  }
}

function dirtySummary(path: string): TriageFacts["dirty"] {
  if (!existsSync(path)) return { tracked: 0, untracked: 0, total: 0 };
  const r = git(["status", "--porcelain"], path);
  return r.ok ? summarizePorcelainStatus(r.stdout.toString("utf8")) : null;
}

export interface UntrackedEntry {
  rel: string;
  kind: "file" | "symlink";
  size: number;
}

/**
 * Untracked não ignorados (respeita `.gitignore`), com tipo e tamanho.
 * `null` quando o git falha ou aparece algo que o resgate não sabe copiar
 * (repo aninhado, socket): fail-safe, vira bloqueio.
 */
function listUntracked(path: string): UntrackedEntry[] | null {
  if (!existsSync(path)) return [];
  const r = git(["ls-files", "--others", "--exclude-standard", "-z"], path);
  if (!r.ok) return null;
  const out: UntrackedEntry[] = [];
  for (const rel of r.stdout.toString("utf8").split("\0")) {
    if (rel === "") continue;
    try {
      const st = lstatSync(join(path, rel));
      if (st.isSymbolicLink()) out.push({ rel, kind: "symlink", size: 0 });
      else if (st.isFile()) out.push({ rel, kind: "file", size: st.size });
      else return null;
    } catch {
      return null;
    }
  }
  return out;
}

/**
 * Caminhos rastreados que o `git status` dá como sujos (tudo menos `??`), do
 * worktree atual. Em rename/cópia, só o destino (o `-z` traz a origem no campo
 * seguinte). `null` quando o git falha.
 */
export function listTrackedDirtyPaths(path: string): string[] | null {
  const r = git(["status", "--porcelain=v1", "-z"], path);
  if (!r.ok) return null;
  const tokens = r.stdout.toString("utf8").split("\0");
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.length < 4) continue;
    const xy = t.slice(0, 2);
    if (xy === "??" || xy === "!!") continue;
    out.push(t.slice(3));
    if (xy[0] === "R" || xy[0] === "C") i++;
  }
  return out;
}

/**
 * Sujeira rastreada sem conteúdo no `git diff` (#14336): com `core.autocrlf`, o
 * arquivo que só mudou de fim de linha aparece `M` no status e o diff sai
 * vazio, então o patch não guarda nada. O resgate copia o arquivo cru, como
 * está no disco, para `tracked-raw/`, conferido por tamanho + sha256. Lança
 * se algum caminho sujo não for arquivo regular presente (deleção ou symlink
 * apareceriam no diff; aqui seriam um caso que o resgate não sabe guardar).
 */
function copyTrackedRawVerified(srcRoot: string, destRoot: string): string[] {
  const rels = listTrackedDirtyPaths(srcRoot);
  if (rels === null) throw new Error("não deu para listar os rastreados sujos");
  if (rels.length === 0) throw new Error("há arquivo rastreado sujo e o git diff saiu vazio");
  const entries: UntrackedEntry[] = [];
  for (const rel of rels) {
    let st;
    try {
      st = lstatSync(join(srcRoot, rel));
    } catch {
      throw new Error(`rastreado sujo ${rel} sumiu do disco e o git diff saiu vazio`);
    }
    if (!st.isFile()) throw new Error(`rastreado sujo ${rel} não é arquivo regular e o git diff saiu vazio`);
    entries.push({ rel, kind: "file", size: st.size });
  }
  copyUntrackedVerified(srcRoot, destRoot, entries);
  return rels;
}

function sizeOf(entries: UntrackedEntry[] | null): UntrackedSize | null {
  if (entries === null) return null;
  return { files: entries.length, bytes: entries.reduce((s, e) => s + e.size, 0) };
}

function sha256File(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function unpushedCount(path: string): number | null {
  if (!existsSync(path)) return null;
  const r = git(["rev-list", "--count", "HEAD", "--not", "--remotes"], path);
  if (!r.ok) return null;
  const n = Number(r.stdout.toString("utf8").trim());
  return Number.isFinite(n) ? n : null;
}

export interface TriageRow {
  facts: TriageFacts;
  decision: TriageDecision;
}

/** Coleta os fatos de cada worktree (exceto o principal) e classifica. Somente leitura. */
export function collectTriage(
  repoRoot: string,
  deps: Pick<TriageDeps, "prsForBranch" | "listActiveSessions" | "isPidAlive" | "nowMs">,
  opts: { includeClean: boolean; minIdleMs: number; ownSessionId?: string; limits?: RescueLimits },
): TriageRow[] {
  const limits = opts.limits ?? DEFAULT_RESCUE_LIMITS;
  const list = git(["worktree", "list", "--porcelain"], repoRoot);
  if (!list.ok) throw new Error(`git worktree list falhou: ${list.stderr.trim()}`);
  const porcelain = list.stdout.toString("utf8");
  const entries: WorktreeEntry[] = excludeMainWorktree(parseWorktreePorcelain(porcelain));
  const lockReasons = parseLockReasons(porcelain);
  const probe = deps.listActiveSessions();
  const inUseSets = selectInUseWorktreeNames(probe.sessions, opts.ownSessionId);
  const notInUse = new Set(filterOutInUseWorktrees(entries, inUseSets).map((e) => e.path));

  const rows: TriageRow[] = [];
  for (const e of entries) {
    const dirty = dirtySummary(e.path);
    const unpushed = unpushedCount(e.path);
    const hasWork = dirty === null || dirty.total > 0 || unpushed === null || unpushed > 0;
    if (!opts.includeClean && !hasWork) continue;
    const lockReason = lockReasons.get(e.path) ?? null;
    const pid = e.locked ? parseLockPid(lockReason) : null;
    const facts: TriageFacts = {
      path: e.path,
      name: worktreeNameFromPath(e.path),
      branch: e.branch,
      locked: e.locked,
      lockReason,
      lockPidAlive: pid === null ? null : deps.isPidAlive(pid),
      lastActivityMs: getWorktreeLastActivityMsSafe(e.path),
      dirty,
      unpushedCommits: unpushed,
      untrackedSize: sizeOf(listUntracked(e.path)),
      pr: e.branch === null ? { state: "unknown", prNumbers: [] } : summarizePrState(deps.prsForBranch(e.branch)),
      inUse: !notInUse.has(e.path),
      registryReadable: probe.readable,
    };
    rows.push({ facts, decision: classifyForDiscard(facts, deps.nowMs, opts.minIdleMs, limits) });
  }
  return rows;
}

function writeChecked(file: string, content: Buffer | string): void {
  const buf = typeof content === "string" ? Buffer.from(content, "utf8") : content;
  writeFileSync(file, buf);
  const size = statSync(file).size;
  if (size !== buf.length) throw new Error(`${file}: gravou ${size} de ${buf.length} bytes`);
}

/**
 * Copia o conteúdo dos untracked para `destRoot`, mantendo o caminho relativo,
 * e confere cada cópia (tamanho + sha256 contra a origem). Symlink não é
 * seguido: o alvo vai no mapa devolvido. Lança na primeira divergência.
 */
export function copyUntrackedVerified(srcRoot: string, destRoot: string, entries: UntrackedEntry[]): Record<string, string> {
  const symlinks: Record<string, string> = {};
  const base = resolve(destRoot);
  for (const e of entries) {
    const src = join(srcRoot, e.rel);
    if (e.kind === "symlink") {
      symlinks[e.rel] = readlinkSync(src);
      continue;
    }
    const dest = resolve(base, e.rel);
    const rel = relative(base, dest);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) throw new Error(`caminho untracked fora do resgate: ${e.rel}`);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(src, dest);
    const srcSize = statSync(src).size;
    const destSize = statSync(dest).size;
    if (srcSize !== destSize || sha256File(src) !== sha256File(dest)) {
      throw new Error(`cópia do untracked ${e.rel} não confere com a origem`);
    }
  }
  return symlinks;
}

/**
 * Grava o resgate de um worktree e devolve o diretório. Lança se qualquer
 * leitura do git falhar ou a gravação não conferir: sem resgate íntegro, o
 * chamador não remove.
 */
export function saveRescueBundle(
  facts: TriageFacts,
  rescueRoot: string,
  nowMs: number,
  limits: RescueLimits = DEFAULT_RESCUE_LIMITS,
): string {
  // Reaproveita nunca: um resgate anterior (2º descarte no mesmo dia, depois de
  // uma remoção que falhou) fica intacto e este vai para `{nome}-2`, `-3`...
  const dir = nextFreeRescueDir(join(rescueRoot, rescueSubdirFor(facts.name, nowMs)), existsSync);
  mkdirSync(dir, { recursive: true });

  const head = git(["rev-parse", "HEAD"], facts.path);
  if (!head.ok) throw new Error(`git rev-parse HEAD falhou: ${head.stderr.trim()}`);
  const diff = git(["diff", "--binary", "HEAD"], facts.path);
  if (!diff.ok) throw new Error(`git diff falhou: ${diff.stderr.trim()}`);
  // Diff vazio com rastreado sujo = sujeira só de fim de linha/stat (#14336):
  // o patch não guarda nada, então vai a cópia crua (gravada mais abaixo).
  const rawTracked = (facts.dirty?.tracked ?? 0) > 0 && diff.stdout.length === 0;
  // Remede na hora: o worktree pode ter mudado desde o relatório.
  const untrackedEntries = listUntracked(facts.path);
  if (untrackedEntries === null) throw new Error("não deu para listar/medir os untracked");
  const over = untrackedOverLimit(sizeOf(untrackedEntries)!, limits);
  if (over !== null) throw new Error(over);
  const untrackedList = untrackedEntries.map((e) => e.rel);
  const commits = git(["format-patch", "--stdout", "HEAD", "--not", "--remotes"], facts.path);
  if (!commits.ok) throw new Error(`git format-patch falhou: ${commits.stderr.trim()}`);
  if ((facts.unpushedCommits ?? 0) > 0 && commits.stdout.length === 0) {
    throw new Error("há commit não enviado e o format-patch saiu vazio");
  }

  writeChecked(join(dir, "tracked.diff"), diff.stdout);
  writeChecked(join(dir, "untracked.txt"), untrackedList.join("\n") + (untrackedList.length > 0 ? "\n" : ""));
  writeChecked(join(dir, "unpushed-commits.patch"), commits.stdout);
  const symlinks = copyUntrackedVerified(facts.path, join(dir, "untracked"), untrackedEntries);
  if (Object.keys(symlinks).length > 0) {
    writeChecked(join(dir, "untracked-symlinks.json"), JSON.stringify(symlinks, null, 2) + "\n");
  }
  const trackedRaw = rawTracked ? copyTrackedRawVerified(facts.path, join(dir, "tracked-raw")) : [];
  writeChecked(
    join(dir, "meta.json"),
    JSON.stringify(
      {
        issue: 12374,
        saved_at: new Date(nowMs).toISOString(),
        head: head.stdout.toString("utf8").trim(),
        untracked_count: untrackedList.length,
        ...(trackedRaw.length > 0 ? { tracked_raw: trackedRaw, tracked_raw_reason: "git diff vazio com rastreado sujo (fim de linha, #14336)" } : {}),
        ...facts,
      },
      null,
      2,
    ) + "\n",
  );
  return dir;
}

export function runTriage(args: Record<string, string>, repoRoot: string, deps: TriageDeps): number {
  const discard = args.discard === "true";
  const minIdleDays = args["min-idle-days"] !== undefined ? Number(args["min-idle-days"]) : NaN;
  const minIdleMs = Number.isFinite(minIdleDays) && minIdleDays >= 0 ? minIdleDays * DAY_MS : DEFAULT_MIN_IDLE_MS;
  const ownSessionId = args["session-id"] ? String(args["session-id"]) : undefined;
  const only = args.only ? new Set(String(args.only).split(",").map((s) => s.trim()).filter(Boolean)) : null;
  const maxFiles = args["rescue-max-files"] !== undefined ? Number(args["rescue-max-files"]) : NaN;
  const maxMb = args["rescue-max-mb"] !== undefined ? Number(args["rescue-max-mb"]) : NaN;
  const limits: RescueLimits = {
    maxFiles: Number.isFinite(maxFiles) && maxFiles >= 0 ? Math.floor(maxFiles) : DEFAULT_RESCUE_LIMITS.maxFiles,
    maxBytes: Number.isFinite(maxMb) && maxMb >= 0 ? Math.floor(maxMb * 1024 * 1024) : DEFAULT_RESCUE_LIMITS.maxBytes,
  };

  let rows: TriageRow[];
  try {
    rows = collectTriage(repoRoot, deps, { includeClean: args.all === "true", minIdleMs, ownSessionId, limits });
  } catch (e) {
    deps.log(`[triage-preserved-worktrees] ${(e as Error).message}`);
    return 2;
  }

  if (args.json === "true") deps.log(JSON.stringify(rows, null, 2));
  else deps.log(renderTriageReport(rows));

  if (!discard) return 0;

  const explicitRescue = args["rescue-dir"] !== undefined && args["rescue-dir"] !== "true";
  // #17864: o resgate vai para o `data/` do checkout principal, mesmo com `repoRoot` num worktree.
  const dataDir = join(resolveMainCheckoutRoot(repoRoot), "data");
  const rescueRoot = explicitRescue ? resolve(String(args["rescue-dir"])) : join(dataDir, "worktree-rescue");
  if (!explicitRescue && !existsSync(dataDir)) {
    deps.log(`[triage-preserved-worktrees] --discard recusado: ${dataDir} não existe para guardar o resgate.`);
    return 1;
  }

  let removed = 0;
  let failed = 0;
  for (const { facts, decision } of rows) {
    if (decision.verdict !== "descartavel") continue;
    if (only !== null && !only.has(facts.name)) continue;
    // Reconfere logo antes de remover. Branch: uma PR aberta no meio do caminho
    // manda manter. Detached HEAD (#12394): continua detached e sem commit fora
    // do remoto (um commit novo ou um checkout de branch manda manter).
    if (facts.branch === null) {
      // `symbolic-ref -q` falha também se o git falhar; aí `unpushedCount`
      // devolve null e o worktree fica do mesmo jeito.
      const stillDetached = !git(["symbolic-ref", "-q", "HEAD"], facts.path).ok;
      const unpushedNow = unpushedCount(facts.path);
      if (!stillDetached || unpushedNow !== 0) {
        deps.log(
          `[triage-preserved-worktrees] mantido ${facts.name}: ` +
            (stillDetached ? `detached HEAD agora com ${unpushedNow ?? "?"} commit(s) fora do remoto.` : "HEAD saiu do detached."),
        );
        continue;
      }
    } else {
      const fresh = summarizePrState(deps.prsForBranch(facts.branch));
      if (fresh.state !== "merged" && fresh.state !== "closed") {
        deps.log(`[triage-preserved-worktrees] mantido ${facts.name}: estado da PR mudou para ${fresh.state}.`);
        continue;
      }
    }
    let dir: string;
    try {
      dir = saveRescueBundle(facts, rescueRoot, deps.nowMs, limits);
    } catch (e) {
      failed++;
      deps.log(`[triage-preserved-worktrees] resgate falhou, ${facts.name} mantido: ${(e as Error).message}`);
      continue;
    }
    if (facts.locked) {
      const unlock = git(["worktree", "unlock", facts.path], repoRoot);
      if (!unlock.ok) {
        failed++;
        deps.log(`[triage-preserved-worktrees] unlock falhou, ${facts.name} mantido (resgate em ${dir}): ${unlock.stderr.trim()}`);
        continue;
      }
    }
    const result = deps.removeWorktree(facts.path);
    if (result.ok) {
      removed++;
      deps.log(`[triage-preserved-worktrees] removido ${facts.name} (resgate em ${dir}).`);
    } else {
      failed++;
      deps.log(`[triage-preserved-worktrees] remoção falhou, ${facts.name} mantido (resgate em ${dir}): ${result.error}`);
      // Devolve o lock que tiramos, com a razão original: sem isso o worktree
      // ficaria destravado e elegível ao próximo cleanup comum.
      if (facts.locked && existsSync(facts.path)) {
        const relock = git(
          ["worktree", "lock", ...(facts.lockReason ? ["--reason", facts.lockReason] : []), facts.path],
          repoRoot,
        );
        if (!relock.ok) {
          deps.log(`[triage-preserved-worktrees] ATENÇÃO: não deu para restaurar o lock de ${facts.name}: ${relock.stderr.trim()}`);
        }
      }
    }
  }
  deps.log(`[triage-preserved-worktrees] descarte: ${removed} removido(s), ${failed} falha(s).`);
  return failed > 0 ? 1 : 0;
}

export interface ReportIo {
  exists: (path: string) => boolean;
  read: (path: string) => string;
  write: (path: string, content: string) => void;
}

const realReportIo: ReportIo = {
  exists: existsSync,
  read: (p) => readFileSync(p, "utf8"),
  write: (p, c) => writeFileSync(p, c, "utf8"),
};

/**
 * #15651 — grava (ou substitui) a seção `## Worktrees preservados` no
 * `report.md` da rodada. Fail-soft: nunca lança; devolve `ok: false` com o
 * motivo para o chamador imprimir como aviso. Relatório ausente NÃO é criado:
 * um `report.md` que só tem esta seção faria a rodada parecer ter gravado
 * relatório (o runner da cadeia usa a existência dele como sinal, #10808).
 */
export function writePreservedSectionToReport(
  reportPath: string,
  triageOutput: string | null,
  opts: { nowIso: string; warning?: string; extra?: string },
  io: ReportIo = realReportIo,
): { ok: boolean; message: string } {
  try {
    if (!io.exists(reportPath)) {
      return { ok: false, message: `relatório ${reportPath} não existe; seção de preservados não gravada` };
    }
    const before = io.read(reportPath);
    const after = upsertPreservedSection(before, buildPreservedSection(triageOutput, opts.nowIso, opts.warning, opts.extra));
    if (after !== before) io.write(reportPath, after);
    return { ok: true, message: `seção "Worktrees preservados" gravada em ${reportPath}` };
  } catch (e) {
    return { ok: false, message: `falha ao gravar a seção de preservados em ${reportPath}: ${(e as Error).message}` };
  }
}

/**
 * #15651 — a triagem somente leitura que o cleanup roda no fim (#15004) e,
 * com `reportPath`, a gravação da seção no `report.md`. O que a triagem
 * imprime continua indo para `deps.log`; a mesma saída alimenta a seção.
 * Triagem que falha (exit ≠ 0) vira a linha de aviso da seção. Nunca lança;
 * devolve o exit da triagem (a gravação do relatório não muda esse código).
 */
export function runTriageWithReport(
  args: Record<string, string>,
  repoRoot: string,
  deps: TriageDeps,
  reportPath: string | undefined,
  io: ReportIo = realReportIo,
  /** #16107 — texto extra (tabela dos travados que o cleanup preservou) anexado à saída da seção. */
  extraOutput?: string,
): number {
  const captured: string[] = [];
  const tee: TriageDeps = { ...deps, log: (line) => { captured.push(line); deps.log(line); } };
  let code: number;
  let thrown: string | undefined;
  try {
    // Nunca descarte por aqui: o relatório é só da triagem somente leitura.
    const { discard: _discard, ...readOnly } = args;
    code = runTriage(readOnly, repoRoot, tee);
  } catch (e) {
    code = 2;
    thrown = (e as Error).message;
    deps.log(`[triage-preserved-worktrees] triagem lançou: ${thrown}`);
  }
  if (reportPath !== undefined) {
    const warning = code === 0 ? undefined : `triagem dos preservados falhou (exit ${code}): ${thrown ?? (captured.join(" ").trim() || "sem mensagem")}`;
    const r = writePreservedSectionToReport(
      reportPath,
      code === 0 ? [captured.join("\n"), extraOutput ?? ""].join("\n").trimEnd() : null,
      { nowIso: new Date(deps.nowMs).toISOString(), warning, extra: extraOutput },
      io,
    );
    deps.log(r.ok ? `[triage-preserved-worktrees] ${r.message}.` : `[triage-preserved-worktrees] aviso: ${r.message}.`);
  }
  return code;
}

export function realTriageDeps(repoRoot: string): TriageDeps {
  return {
    prsForBranch: (branch) => prsForBranchViaGh(branch, repoRoot),
    listActiveSessions: () => {
      try {
        // #17815: mesmo critério do cleanup (sessão com processo vivo conta como em uso).
        const root = requireSessionRegistryRoot(repoRoot); // #17864
        const readable = skippedSessionFilesReason(root) === null; // #17878
        return { sessions: annotateLiveSessions(listActiveSessions(root, Date.now(), Infinity)), readable };
      } catch {
        return { sessions: [], readable: false };
      }
    },
    isPidAlive: isPidAliveSafe,
    removeWorktree: (path) => removeWorktreeSafe(path, repoRoot),
    nowMs: Date.now(),
    log: (line) => console.log(line),
  };
}

function main(): void {
  const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const args = parseArgs(process.argv.slice(2));
  const repoRoot = args.root ? resolve(String(args.root)) : ROOT;
  process.exitCode = runTriage(args, repoRoot, realTriageDeps(repoRoot));
}

if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "triage-preserved-worktrees.ts", ["discard"])) process.exitCode = 2; // #17747
else if (isMainModule(import.meta.url)) {
  main();
}
