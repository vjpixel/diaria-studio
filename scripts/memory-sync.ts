#!/usr/bin/env tsx
/**
 * memory-sync.ts (#7533 item 5, #16525)
 *
 * CLI do sync do repo git dedicado de `memory/` (sequência e invariantes em
 * `scripts/lib/memory-sync.ts`). Conectar o repo numa máquina é manual, 1x
 * (`MANUAL_SETUP_INSTRUCTIONS`).
 *
 * Quem chama: a task `Diaria-Backlog-Reconcile` no `300` (`--auto --alarm`) e,
 * nas demais máquinas, o hook `session-start-memory-sync-guard.mjs`, em
 * segundo plano.
 *
 * Uso:
 *   npx tsx scripts/memory-sync.ts --memory-dir <dir>   # ou env MEMORY_DIR
 *   npx tsx scripts/memory-sync.ts --auto [--alarm]     # diretório deste checkout
 *
 * `--auto`: sem repo de memória nesta máquina sai 0.
 * `--alarm` (a task): falha abre/atualiza issue de alarme (sem nome de arquivo
 * nem conteúdo, o repo é público) e sucesso fecha. O exit code passa a dizer só
 * se a falha ficou registrada.
 *
 * Exit codes sem `--alarm`:
 *   0 — sincronizado, ou outra execução em andamento
 *   1 — falhou (inclusive sem remote)
 *   2 — argumento inválido ou repo git não inicializado
 * Com `--alarm`: 0 — sem falha, ou falha registrada no alarme (ou de rede,
 * ainda no prazo); 1 — falha sem registro, e a task aparece como falha.
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { applyCliAction, parseArgs, isMainModule, type CliSpec } from "./lib/cli-args.ts";
import {
  runMemorySync,
  MANUAL_SETUP_INSTRUCTIONS,
  type GitCommandResult,
  type MemorySyncOutcome,
  type SecretScanner,
  type Spawner,
} from "./lib/memory-sync.ts";
import {
  acquireMemorySyncLock,
  nextMemorySyncStatus,
  readMemorySyncStatus,
  shouldAlarmMemorySync,
  writeMemorySyncStatus,
  type MemorySyncStatus,
} from "./lib/memory-sync-state.ts";
import { resolveMemoryDir } from "./lib/memory-sync-guard.ts";
import { closeSupersededAlarmIssues } from "./lib/alarm-issues.ts";
import { notifyEditor } from "./lib/editor-notify.ts";
import { findSecrets } from "../.claude/hooks/lib/secret-patterns.mjs";
import { loadEnvSecrets } from "../.claude/hooks/lib/env-secrets.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const MEMORY_SYNC_CHECK = "memory-sync";
export const CLI_SPEC: CliSpec = {
  script: "scripts/memory-sync.ts",
  booleans: ["auto", "alarm"],
  values: ["memory-dir"],
};
/** Teto de uma execução inteira; cada comando recebe o que sobrar. */
const BUDGET_MS = 120_000;
const ABORT_TIMEOUT_MS = 30_000;

function budgetedSpawner(deadline: number): Spawner {
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes",
  };
  // Herdadas, fariam o git agir sobre outro repo.
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"] as const) delete (env as NodeJS.ProcessEnv)[k];
  return (cmd, args, cwd): GitCommandResult => {
    // O abort não disputa o orçamento: repo com rebase pela metade é pior que atraso.
    const timeout = args.includes("--abort") ? ABORT_TIMEOUT_MS : Math.max(1_000, deadline - Date.now());
    const r = spawnSync(cmd, args, { cwd, env, encoding: "utf8", timeout, maxBuffer: 64 * 1024 * 1024, windowsHide: true });
    const stderr = r.error ? `${r.error.message}` : (r.stderr ?? "");
    return { status: r.error ? null : r.status, stdout: r.stdout ?? "", stderr };
  };
}

/** `.env` presente e ilegível = valores não comparados: não dá pra afirmar que está limpo. */
function defaultScanner(envFiles?: string[]): SecretScanner {
  const unreadable: string[] = [];
  const envSecrets = loadEnvSecrets(envFiles, { onUnreadable: (f: string) => unreadable.push(f) });
  return (text) => (unreadable.length > 0 ? null : findSecrets(text, envSecrets));
}

export interface MemorySyncCliDeps {
  spawner?: Spawner;
  scan?: SecretScanner;
  /** `.env` lidos pelo scanner padrão (teste). */
  envFiles?: string[];
  now?: () => Date;
  cwd?: string;
  home?: string;
  notify?: typeof notifyEditor;
  closeAlarm?: (check: string, keep: string | null) => void;
}

/** `false` = há falha a avisar e ela não ficou registrada. */
async function reportAlarm(status: MemorySyncStatus, now: Date, deps: MemorySyncCliDeps): Promise<boolean> {
  const close = deps.closeAlarm ?? ((c, keep) => void closeSupersededAlarmIssues(c, keep, ROOT));
  if (status.ok) {
    close(MEMORY_SYNC_CHECK, null);
    return true;
  }
  if (!shouldAlarmMemorySync(status, now)) return true;
  const sent = await (deps.notify ?? notifyEditor)(
    {
      check: MEMORY_SYNC_CHECK,
      fingerprint: status.step,
      severity: "acao",
      family: "estado",
      priority: "P2",
      subject: "A sincronização da memória está falhando",
      body: [
        `\`scripts/memory-sync.ts\` parou em \`${status.step}\` (#16525). Nada local foi descartado.`,
        "",
        "Ver o motivo na máquina: `npx tsx scripts/memory-sync.ts --auto`, no checkout principal.",
        "O que fazer em cada estado: `docs/claude-config-sync.md`, tabela da sincronização da memória.",
      ].join("\n"),
    },
    { cwd: ROOT },
  );
  if (!sent.issue || sent.issue.action === "failed") {
    console.error(`[memory-sync] alarme não registrado: ${sent.issue?.error ?? "sem issue"}`);
    return false;
  }
  close(MEMORY_SYNC_CHECK, status.step); // alarme de uma etapa anterior
  return true;
}

export async function runCli(argv: string[], deps: MemorySyncCliDeps = {}): Promise<number> {
  const cliExit = applyCliAction(argv, CLI_SPEC);
  if (cliExit !== null) return cliExit;
  const { values, flags } = parseArgs(argv);
  const auto = flags.has("auto");
  const alarm = flags.has("alarm");
  const memoryDir =
    values["memory-dir"] ?? process.env.MEMORY_DIR ?? (auto ? resolveMemoryDir(deps.cwd ?? ROOT, deps.home) : undefined);
  if (!memoryDir) {
    console.error("Uso: memory-sync.ts --memory-dir <dir> | --auto [--alarm] (ou env MEMORY_DIR)");
    return 2;
  }

  const now = deps.now ?? (() => new Date());
  const report = async (status: MemorySyncStatus): Promise<number> => {
    try {
      return (await reportAlarm(status, now(), deps)) ? 0 : 1;
    } catch (e) {
      console.error(`[memory-sync] alarme não registrado: ${(e as Error).message}`);
      return 1;
    }
  };

  if (!existsSync(join(memoryDir, ".git"))) {
    if (auto && !alarm) return 0;
    console.log("[memory-sync] not-a-git-repo");
    if (alarm) return report({ at: now().toISOString(), step: "not-a-git-repo", ok: false });
    console.error("\nO diretório de memória ainda não é um repo git. Setup manual (1x por máquina, ver #7533):");
    for (const line of MANUAL_SETUP_INSTRUCTIONS) console.error(`  ${line}`);
    return 2;
  }

  let outcomes: MemorySyncOutcome[] = [];
  try {
    const release = acquireMemorySyncLock(memoryDir);
    if (!release) {
      console.log("[memory-sync] locked: outra execução em andamento");
      return 0;
    }
    try {
      const spawner = deps.spawner ?? budgetedSpawner(Date.now() + BUDGET_MS);
      outcomes = runMemorySync(memoryDir, spawner, deps.scan ?? defaultScanner(deps.envFiles), now);
    } finally {
      release();
    }
  } catch (e) {
    outcomes.push({ step: "state-unavailable", detail: (e as Error).message });
  }
  for (const o of outcomes) console.log(`[memory-sync] ${o.step}${o.detail ? `: ${o.detail}` : ""}`);

  const last = outcomes[outcomes.length - 1];
  let status = nextMemorySyncStatus(readMemorySyncStatus(memoryDir), last, now());
  try {
    writeMemorySyncStatus(memoryDir, status);
  } catch (e) {
    console.error(`[memory-sync] state-unavailable: ${(e as Error).message}`);
    status = { at: status.at, step: "state-unavailable", ok: false };
  }

  if (alarm) return report(status);
  if (status.step === "not-a-git-repo") return 2;
  return status.ok ? 0 : 1;
}

if (isMainModule(import.meta.url)) {
  runCli(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(`[memory-sync] erro: ${(e as Error).message}`);
      process.exit(1);
    },
  );
}
