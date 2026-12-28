#!/usr/bin/env node
/**
 * scripts/github-settings-drift-alarm.ts (#16376)
 *
 * Lê pela API as configurações de segurança do repo e abre uma issue quando
 * alguma volta atrás. Só GET: nunca altera nada no GitHub.
 *
 * Roda no `300` (task `Diaria-Github-Settings-Drift-Alarm`), não em Actions:
 * o `GITHUB_TOKEN` de um workflow não tem admin para ler estas configurações.
 *
 * Uso:
 *   npx tsx scripts/github-settings-drift-alarm.ts [--dry-run]
 *
 * Exit 1 quando alguma leitura falha (429/5xx/rede só depois de 3 tentativas) ou uma issue não pôde ser criada, para a
 * falha aparecer em `Diaria-Systemd-Failed-Units-Alarm`.
 */
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { applyCliAction, type CliSpec, hasFlag, isMainModule } from "./lib/cli-args.ts";
import { CHECK_NAME, defaultGhRead, evaluateGithubSettings, readGithubSettings, SETTINGS_REPO, type GhRead } from "./lib/github-settings-drift.ts";
import {
  alarmIssueStateKey,
  applyAlarmReconciliation,
  loadAlarmIssuesState,
  planAlarmReconciliation,
  saveAlarmIssuesState,
  type GhRunFn,
} from "./lib/alarm-issues.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const STATE_PATH = resolve(ROOT, "data", "github-settings", "alarm-issues.json");
const LOG_PREFIX = "[github-settings-drift-alarm]";
/** Task diária: 2 leituras boas seguidas fecham a issue. */
const CLOSE_AFTER_RUNS = 2;

export const CLI_SPEC: CliSpec = {
  script: "scripts/github-settings-drift-alarm.ts",
  booleans: ["dry-run"],
};

export interface Deps {
  ghRead?: GhRead;
  alarmRun?: GhRunFn;
  statePath?: string;
  sleep?: (ms: number) => void;
}

export function main(argv = process.argv.slice(2), deps: Deps = {}): number {
  const cliExit = applyCliAction(argv, CLI_SPEC);
  if (cliExit !== null) return cliExit;
  loadProjectEnv(ROOT);

  const { reading, errors } = readGithubSettings(deps.ghRead ?? defaultGhRead, SETTINGS_REPO, deps.sleep);
  for (const e of errors) console.error(`${LOG_PREFIX} leitura falhou: ${e}`);
  const { findings, unmeasured, pending } = evaluateGithubSettings(reading);
  for (const [id, value] of Object.entries(reading)) {
    console.log(`${LOG_PREFIX} ${id}: ${value === null ? "não medido" : value ? "ok" : "fora"}`);
  }
  if (pending.length > 0) console.log(`${LOG_PREFIX} decididos e ainda não aplicados: ${pending.join(", ")}`);
  let code = errors.length > 0 ? 1 : 0;

  const unmeasuredKeys = new Set(unmeasured.map((f) => alarmIssueStateKey(CHECK_NAME, f)));
  const isAbsenceUnmeasured = (key: string) => unmeasuredKeys.has(key);
  const statePath = deps.statePath ?? STATE_PATH;
  const state = loadAlarmIssuesState(statePath);

  if (hasFlag(argv, "dry-run")) {
    const actions = planAlarmReconciliation(findings, state, CLOSE_AFTER_RUNS, [], isAbsenceUnmeasured);
    console.log(`${LOG_PREFIX} --dry-run: ${actions.map((a) => a.kind).join(", ") || "nenhuma ação"}`);
    return code;
  }

  const { nextState, findingOutcomes } = applyAlarmReconciliation(findings, state, {
    cwd: ROOT,
    closeAfterRuns: CLOSE_AFTER_RUNS,
    isAbsenceUnmeasured,
    run: deps.alarmRun,
  });
  saveAlarmIssuesState(nextState, statePath);
  for (const o of findingOutcomes) {
    if (o.action === "failed") {
      console.error(`${LOG_PREFIX} issue não criada/reusada: ${o.error}`);
      code = 1;
    } else {
      console.log(`${LOG_PREFIX} issue #${o.issueNumber} (${o.action}): ${o.url}`);
    }
  }
  return code;
}

if (isMainModule(import.meta.url)) {
  try {
    process.exitCode = main();
  } catch (e) {
    console.error(`${LOG_PREFIX} erro fatal: ${(e as Error).message}`);
    process.exitCode = 1;
  }
}
