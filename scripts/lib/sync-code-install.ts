/**
 * sync-code-install.ts (#16251)
 *
 * No Neo, instala as dependências quando o `package-lock.json` deixa de bater
 * com o `node_modules` (um worker novo entra pelo sync e ninguém instalava: o
 * check de prontidão marcava o failover como impossível).
 *
 * O gatilho é o ESTADO (mesma comparação do check de prontidão,
 * `evaluateNodeModules`), não o diff do sync: cobre o lockfile trazido por
 * outro pull e re-tenta depois de uma instalação que falhou.
 *
 * `npm install --no-save`, nunca `npm ci`: o `ci` apaga o `node_modules` do
 * checkout principal, que outras sessões e o Studio server estão usando; o
 * `--no-save` impede que o npm reescreva o lockfile e suje o checkout (o que
 * faria o próximo ff-only recusar).
 *
 * Fail-soft: nada aqui lança nem bloqueia a edição.
 *
 * #17555: antes de instalar, `node_modules/node_modules` que aponta para o
 * próprio `node_modules` sai com `unlink` (avisado no `detail`); diretório real
 * ou link para outro lugar ali faz a instalação ser recusada. Quando o sync não
 * vai instalar, só avisa (`anomaly`), sem remover.
 *
 * #16658: `anyMachine` (flag `--install-deps` do sync) instala também fora do
 * Neo, para a `/diaria-desbloqueia`; as demais guardas continuam valendo.
 *
 * #17434: fora do Neo não instala, mas compara e marca `stale`, para o sync
 * avisar que o pull subiu uma dependência que o `node_modules` não tem.
 */
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, lstatSync, openSync, readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { evaluateNodeModules } from "./failover/neo-readiness.ts";
import { createFileLock, isAgentWorktreeCheckout, type SyncLock } from "./git-sync.ts";
import { isNeoMachine } from "./machine-id.ts";
import { checkNestedNodeModules, checkNodeModulesSymlink } from "./worktree-node-modules-guard.ts";

/**
 * O Passo 0 chama o sync com timeout de 570s no Bash: a instalação usa o que
 * sobrou, para o JSON ainda sair antes de o harness matar o processo.
 */
export const SYNC_TOTAL_BUDGET_MS = 540_000;
export const INSTALL_MAX_TIMEOUT_MS = 300_000;
export const INSTALL_MIN_TIMEOUT_MS = 60_000;

export type DependencyInstallStatus =
  /** Não instalou: fora do Neo, worktree, `node_modules` por link, outra instalação em curso. */
  | "skipped"
  | "up_to_date"
  | "installed"
  | "failed";

export interface DependencyInstallResult {
  status: DependencyInstallStatus;
  detail: string;
  /** #16418: o `skipped` veio do lock, com o `node_modules` defasado. */
  blockedByLock?: boolean;
  /** Diretório do lock ocupado, quando `blockedByLock`. */
  lockPath?: string;
  /** #17434: `skipped` de máquina que não instala sozinha, com o `node_modules` defasado. */
  stale?: boolean;
  /** #17555: há algo em `node_modules/node_modules` a resolver antes de qualquer `npm install`; o `detail` diz o quê. */
  anomaly?: boolean;
}

export interface NpmRun {
  status: number | null;
  detail: string;
}

export interface DependencyInstallDeps {
  isNeo?: () => boolean;
  /** #16658: instala em qualquer máquina, não só no Neo. */
  anyMachine?: boolean;
  runInstall?: (root: string, timeoutMs: number) => NpmRun;
  lock?: SyncLock;
  unlink?: (path: string) => void;
  /** Tempo que o processo já gastou (o fetch pode levar minutos). */
  elapsedMs?: number;
}

function readJson(path: string, ifCorrupt: unknown): unknown {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return ifCorrupt;
  }
}

/** Compara `package-lock.json` com o instalado; `status: "fail"` = defasado. */
export function compareNodeModules(root: string) {
  const r = evaluateNodeModules(
    readJson(join(root, "package-lock.json"), null),
    readJson(join(root, "node_modules", ".package-lock.json"), {}),
  );
  // O texto do check manda `npm ci`, que aqui não se aplica.
  return { status: r.status, detail: r.detail.replace(" (rode npm ci)", "") };
}

/** `.git` diretório = checkout próprio; worktree vinculado tem `.git` arquivo. */
function isLinkedWorktree(root: string): boolean {
  if (isAgentWorktreeCheckout(root)) return true;
  try {
    return !lstatSync(join(root, ".git")).isDirectory();
  } catch {
    return true; // sem como afirmar que é o checkout principal: não instala
  }
}

/**
 * `npm-cli.js` ao lado do node em uso. Windows: `<dir>/node_modules/npm/…`;
 * Linux/Mac: `<prefix>/bin/node` e `<prefix>/lib/node_modules/npm/…` (#16658).
 */
export function resolveNpmCli(
  execPath: string,
  exists: (path: string) => boolean = existsSync,
): { cli: string | null; tried: string[] } {
  const dir = dirname(execPath);
  const tried = [
    join(dir, "node_modules", "npm", "bin", "npm-cli.js"),
    join(dir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ];
  return { cli: tried.find(exists) ?? null, tried };
}

export function runNpmInstall(root: string, timeoutMs: number): NpmRun {
  // npm-cli.js pelo próprio node: `npm` no Windows é .cmd, e o timeout mataria só o cmd.exe.
  const { cli, tried } = resolveNpmCli(process.execPath);
  if (!cli) return { status: null, detail: `npm-cli.js não encontrado em ${tried.join(" nem em ")}` };
  const logPath = join(tmpdir(), "diaria-sync-npm-install.log");
  // Saída em arquivo, não em pipe: o stdout do sync é JSON, e um neto do npm
  // segurando o pipe travaria o spawnSync além do timeout.
  const fd = openSync(logPath, "w");
  try {
    const r = spawnSync(process.execPath, [cli, "install", "--no-save", "--no-audit", "--no-fund"], {
      cwd: root,
      stdio: ["ignore", fd, fd],
      timeout: timeoutMs,
      windowsHide: true,
    });
    const why = r.error ? r.error.message : `exit ${r.status ?? r.signal}`;
    return { status: r.status, detail: `${why}, log em ${logPath}` };
  } finally {
    closeSync(fd);
  }
}

/** #17555: caminho sem instalação. Só lê, e acrescenta o aviso ao `detail`. */
function withNestedWarning(root: string, result: DependencyInstallResult): DependencyInstallResult {
  const nested = checkNestedNodeModules(root);
  if (nested.kind === "none") return result;
  const warning =
    nested.kind === "self-link"
      ? `há um link para o próprio node_modules em ${nested.path}: antes de qualquer npm install, remova só o link, numa chamada separada, com unlink "${nested.path}"`
      : `antes de qualquer npm install, confira: ${nested.reason}`;
  return { ...result, anomaly: true, detail: `${result.detail}; ${warning}` };
}

export function installDependenciesIfStale(root: string, deps: DependencyInstallDeps = {}): DependencyInstallResult {
  try {
    // Worktree e link antes da comparação: o `node_modules` ali não é o do checkout.
    if (isLinkedWorktree(root)) return { status: "skipped", detail: "worktree: nunca instala fora do checkout principal" };
    const link = checkNodeModulesSymlink(root);
    if (link.blocked) return { status: "skipped", detail: link.reason };

    const before = compareNodeModules(root);
    if (before.status !== "fail") return withNestedWarning(root, { status: "up_to_date", detail: before.detail });
    if (!deps.anyMachine && !(deps.isNeo ?? isNeoMachine)()) {
      return withNestedWarning(root, { status: "skipped", stale: true, detail: `só instala no Neo; ${before.detail}` });
    }

    const timeoutMs = Math.min(INSTALL_MAX_TIMEOUT_MS, SYNC_TOTAL_BUDGET_MS - (deps.elapsedMs ?? 0));
    if (timeoutMs < INSTALL_MIN_TIMEOUT_MS) {
      return withNestedWarning(root, { status: "failed", detail: `sem tempo para instalar depois do sync; ${before.detail}` });
    }

    const lock = deps.lock ?? createFileLock(join(root, ".git", "diaria-npm-install.lock"));
    // #16418: não retomamos o lock por pid morto. O npm é filho do sync e pode
    // sobreviver a ele; um segundo `npm install` no mesmo node_modules o corrompe.
    if (!lock.acquire()) {
      // #17555: sem aviso de anomalia aqui. A outra instalação pode estar em curso; a próxima sem lock a acusa.
      return { status: "skipped", blockedByLock: true, lockPath: lock.path, detail: `lock de instalação ocupado (${lock.path}); ${before.detail}` };
    }
    try {
      const nested = checkNestedNodeModules(root);
      if (nested.kind === "unsafe") {
        return { status: "failed", anomaly: true, detail: `não instala: ${nested.reason}; ${before.detail}` };
      }
      let note = "";
      if (nested.kind === "self-link") {
        try {
          (deps.unlink ?? unlinkSync)(nested.path); // só o link
        } catch (e) {
          return {
            status: "failed",
            anomaly: true,
            detail: `não instala: unlink de ${nested.path} falhou (${(e as Error).message}); ${before.detail}`,
          };
        }
        note = `; removido o link para si mesmo ${nested.path}`;
      }
      const run = (deps.runInstall ?? runNpmInstall)(root, timeoutMs);
      if (run.status !== 0) return { status: "failed", detail: `npm install falhou (${run.detail}); ${before.detail}${note}` };
      const after = compareNodeModules(root);
      if (after.status === "fail") return { status: "failed", detail: `npm install terminou, mas ${after.detail}${note}` };
      return { status: "installed", detail: `npm install rodou porque ${before.detail}${note}` };
    } finally {
      lock.release();
    }
  } catch (e) {
    return { status: "failed", detail: `erro ao conferir/instalar dependências: ${(e as Error).message}` };
  }
}
