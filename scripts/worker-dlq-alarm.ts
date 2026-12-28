#!/usr/bin/env node
/**
 * scripts/worker-dlq-alarm.ts (#14862)
 *
 * Alarme da DLQ do Worker social `diaria-linkedin-cron`: lê `GET /dlq` (só
 * leitura) e abre uma issue por entry nova via `scripts/lib/alarm-issues.ts`,
 * de qualquer `destaque` (diária, `um`, `weekly-*`, `especial-*`). Lógica e
 * porquê em `scripts/lib/worker-dlq-alarm.ts`.
 *
 * Roda como 2º passo da task `Diaria-Worker-Drift-Check` (a cada 6 h,
 * `scripts/lib/scheduled-tasks-table.ts`).
 *
 * Uso:
 *   npx tsx scripts/worker-dlq-alarm.ts                       # lê a DLQ + cria/reusa issues
 *   npx tsx scripts/worker-dlq-alarm.ts --dry-run             # lê a DLQ + imprime, sem gh
 *   npx tsx scripts/worker-dlq-alarm.ts --lookback-days 14    # janela maior (default 7)
 *
 * Requer `DIARIA_LINKEDIN_CRON_TOKEN` (e a URL do Worker no env ou no
 * `platform.config.json`). Sem credencial ou com o Worker inacessível, sai 1
 * sem tocar issue nenhuma: um alarme que não consegue olhar não pode calar.
 *
 * #16388: também acusa o teto diário de links mágicos do Worker `poll`
 * (`lib/magic-link-limit-alarm.ts`, lê o KV com o `wrangler`).
 * #17248: e o teto global de links de acesso do Worker `retrospectiva`
 * (`lib/retrospectiva-entrada-limit-alarm.ts`).
 *
 * Estado: `data/worker-dlq-alarm/alarm-issues.json`.
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { applyCliAction, type CliSpec, getArg, hasFlag, isMainModule } from "./lib/cli-args.ts";
import { runCli } from "./lib/cli-exit.ts";
import { loadProjectEnv } from "./lib/env-loader.ts";
import {
  type AlarmFinding,
  applyAlarmReconciliation,
  loadAlarmIssuesState,
  planAlarmReconciliation,
  saveAlarmIssuesState,
} from "./lib/alarm-issues.ts";
import { resolveSocialWorkerToken, resolveSocialWorkerUrlFromRoot } from "./lib/worker-queue-client.ts";
import { fetchWorkerDlq, fetchWorkerVideoFallbacks } from "./verify-social-worker-dispatch.ts";
import { wranglerKvGet, wranglerKvGetFrom } from "./lib/poll-kv.ts";
import {
  buildEntradaLimitFindings,
  EntradaLimitAlarmError,
  RETROSPECTIVA_RATE_LIMIT_KV_ID,
} from "./lib/retrospectiva-entrada-limit-alarm.ts";
import { buildMagicLinkLimitFindings, MagicLinkAlarmError } from "./lib/magic-link-limit-alarm.ts";
import { DLQ_ALARM_LOOKBACK_DAYS, buildDlqAlarmFindings, buildVideoFallbackFindings, type DlqAlarmItem } from "./lib/worker-dlq-alarm.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const STATE_PATH = resolve(ROOT, "data", "worker-dlq-alarm", "alarm-issues.json");
const LOG_PREFIX = "[worker-dlq-alarm]";
/** Achados `evento` nunca fecham sozinhos; o valor só cumpre o contrato da API. */
export const CLOSE_AFTER_RUNS = 1;

/** Flags aceitas; o resto sai 1 antes de qualquer I/O, `--help` sai 0 (#12503). */
export const CLI_SPEC: CliSpec = {
  script: "scripts/worker-dlq-alarm.ts",
  booleans: ["dry-run"],
  values: ["lookback-days"],
  numeric: ["lookback-days"],
};

/** Leituras e registro de `main`, trocáveis no teste (#17248). */
export interface MainDeps {
  argv?: string[];
  worker?: { url: string; token: string };
  fetchDlq?: typeof fetchWorkerDlq;
  fetchFallbacks?: typeof fetchWorkerVideoFallbacks;
  pollGet?: (key: string) => string | null;
  retroGet?: (key: string) => string | null;
  register?: (f: AlarmFinding[]) => boolean;
}

export async function main(deps: MainDeps = {}): Promise<number> {
  const argv = deps.argv ?? process.argv.slice(2);
  const cliExit = applyCliAction(argv, CLI_SPEC);
  if (cliExit !== null) return cliExit;
  if (!deps.worker) loadProjectEnv(ROOT);

  const workerUrl = deps.worker?.url ?? resolveSocialWorkerUrlFromRoot(ROOT, { emptyEnvFallsThrough: true });
  const token = deps.worker?.token ?? resolveSocialWorkerToken();
  if (!workerUrl || !token) {
    console.error(`${LOG_PREFIX} DIARIA_LINKEDIN_CRON_URL/TOKEN ausente: a DLQ NÃO foi lida, nenhuma falha de post pode ser acusada.`);
    return 1;
  }

  let items: DlqAlarmItem[];
  try {
    const resp = await (deps.fetchDlq ?? fetchWorkerDlq)(workerUrl, token);
    items = Array.isArray(resp.items) ? (resp.items as DlqAlarmItem[]) : [];
  } catch (e) {
    console.error(`${LOG_PREFIX} GET /dlq falhou: ${(e as Error).message}`);
    return 1;
  }

  const lookbackArg = getArg(argv, "lookback-days");
  const lookbackDays = lookbackArg ? Number(lookbackArg) : DLQ_ALARM_LOOKBACK_DAYS;
  const findings = buildDlqAlarmFindings(items, { now: new Date(), lookbackDays });
  // #16273: falha aqui não cala a DLQ, mas a rodada sai 1.
  let failed = false;
  let fallbacks: ReturnType<typeof buildVideoFallbackFindings> = [];
  try {
    fallbacks = buildVideoFallbackFindings(await (deps.fetchFallbacks ?? fetchWorkerVideoFallbacks)(workerUrl, token), { now: new Date(), lookbackDays });
  } catch (e) {
    failed = true;
    console.error(`${LOG_PREFIX} GET /video-fallbacks falhou: ${(e as Error).message}`);
  }
  console.log(
    `${LOG_PREFIX} DLQ com ${items.length} entry(s); ${findings.length} nos últimos ${lookbackDays} dia(s)` +
      (findings.length > 0 ? `: ${findings.map((f) => f.fingerprint).join(", ")}` : "."),
  );

  if (fallbacks.length > 0) console.log(`${LOG_PREFIX} ${fallbacks.length} carrossel(éis) com vídeo saíram parados.`);
  findings.push(...fallbacks);
  // #16388: teto global de links mágicos (KV do Worker `poll`), lido só depois
  // de registrar os achados da DLQ.
  const register = deps.register ?? (hasFlag(argv, "dry-run") ? printDryRun : applyFindings);
  const pollGet = deps.pollGet ?? wranglerKvGet;
  const ok = registerThenReadExtra(findings, () => buildMagicLinkLimitFindings(pollGet, new Date()), register);
  const retroGet = deps.retroGet ?? wranglerKvGetFrom(RETROSPECTIVA_RATE_LIMIT_KV_ID);
  const retroOk = readThenRegister(() => buildEntradaLimitFindings(retroGet, new Date()), register);
  return failed || !ok || !retroOk ? 1 : 0;
}

/**
 * Registra os achados da DLQ e só então lê a fonte extra (leitura lenta ou com
 * falha não atrasa nem cala a DLQ). `false` se algo falhou; achados válidos de
 * uma leitura parcial (`MagicLinkAlarmError`) ainda são registrados.
 */
export function registerThenReadExtra(
  findings: AlarmFinding[],
  readExtra: () => AlarmFinding[],
  register: (f: AlarmFinding[]) => boolean,
): boolean {
  const ok = register(findings);
  return readThenRegister(readExtra, register) && ok;
}

/** Lê uma fonte extra e registra o que achar; `false` se algo falhou. */
export function readThenRegister(readExtra: () => AlarmFinding[], register: (f: AlarmFinding[]) => boolean): boolean {
  let ok = true;
  let extra: AlarmFinding[];
  try {
    extra = readExtra();
  } catch (e) {
    console.error(`${LOG_PREFIX} leitura de teto de links mágicos falhou: ${(e as Error).message}`);
    ok = false;
    extra = e instanceof MagicLinkAlarmError || e instanceof EntradaLimitAlarmError ? e.findings : [];
  }
  return extra.length > 0 ? register(extra) && ok : ok;
}

function printDryRun(findings: AlarmFinding[]): boolean {
  const state = loadAlarmIssuesState(STATE_PATH);
  const actions = planAlarmReconciliation(findings, state, CLOSE_AFTER_RUNS);
  for (const f of findings) console.log(`${LOG_PREFIX} --dry-run: ${f.title}`);
  console.log(`${LOG_PREFIX} --dry-run: ${actions.map((a) => a.kind).join(", ") || "nenhuma ação"}; gh NÃO foi chamado.`);
  return true;
}

function applyFindings(findings: AlarmFinding[]): boolean {
  const state = loadAlarmIssuesState(STATE_PATH);
  let ok = true;
  const { nextState, findingOutcomes } = applyAlarmReconciliation(findings, state, { cwd: ROOT, closeAfterRuns: CLOSE_AFTER_RUNS });
  saveAlarmIssuesState(nextState, STATE_PATH);
  for (const o of findingOutcomes) {
    if (o.action === "failed") {
      ok = false;
      console.error(`${LOG_PREFIX} issue não criada/reusada (${o.fingerprint}): ${o.error}`);
    } else if (o.action !== "reused") {
      console.log(`${LOG_PREFIX} issue #${o.issueNumber} (${o.action}): ${o.url}`);
    }
  }
  return ok;
}

if (isMainModule(import.meta.url)) {
  // #9911: exitCode, não process.exit — no Windows o exit logo após o fetch sai 127.
  runCli(() => main(), { onError: (e) => console.error(`${LOG_PREFIX} erro: ${(e as Error).message}`) });
}
