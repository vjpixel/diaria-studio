#!/usr/bin/env npx tsx
/**
 * scripts/round-diff-stats-report.ts (#7113)
 *
 * Lê a série `round_diff_stats` persistida em `data/run-log.jsonl` (por
 * `measure-round-diff-stats.ts`), agrega nas janelas 7d/30d/90d e imprime a
 * tabela markdown pronta pra colar no relatório de fim de rodada — mesma
 * proeminência que a seção de issues fechadas (#7113 escopo item 3), mesmo
 * padrão de `check-overnight-token-instrumentation.ts` (output colado
 * verbatim na seção do relatório).
 *
 * `--check-alarm`: também avalia a razão da janela de 7 dias contra o
 * limiar (`ROUND_DIFF_RATIO_ALARM_THRESHOLD`, hoje 10:1) e, se cruzado,
 * reconcilia uma issue de alarme via `scripts/lib/alarm-issues.ts` — o
 * MESMO mecanismo genérico usado pelos demais alarmes da camada
 * (`home-meta-check.ts` e afins), não um banner solto (#7113 escopo item
 * 4). `--dry-run` planeja e imprime sem chamar `gh`.
 *
 * Fail-soft (#738): `data/run-log.jsonl` ausente (sessão nova, clone
 * fresco, ainda nenhuma rodada mediu) não é erro — imprime "sem dados
 * suficientes" e sai 0. Dado do repo local (não depende de rede/API
 * externa), então uma leitura malformada é tratada como "0 eventos", nunca
 * como falha bloqueante.
 *
 * Uso:
 *   npx tsx scripts/round-diff-stats-report.ts
 *   npx tsx scripts/round-diff-stats-report.ts --check-alarm
 *   npx tsx scripts/round-diff-stats-report.ts --check-alarm --dry-run
 *
 * Flag desconhecida ou argumento solto sai 1 antes de qualquer I/O; `--help`
 * sai 0 (#12528). Antes, `--check-alarm --dryrun` reconciliava a issue de
 * alarme de verdade.
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { writeFileAtomic } from "./lib/atomic-write.ts";
import { applyCliAction, type CliSpec, hasFlag, isMainModule } from "./lib/cli-args.ts";
import { resolveRunLogPath } from "./lib/run-log.ts";
import {
  computeAllRoundDiffStatsWindows,
  dedupeRoundDiffStatsByRound,
  evaluateRoundDiffAlarm,
  excludeInvalidatedRoundDiffStats,
  findRoundDiffStatsInvalidation,
  formatRoundDiffStatsReport,
  parseRoundDiffStatsEvents,
  ROUND_DIFF_RATIO_ALARM_THRESHOLD,
  type RoundDiffStatsRecord,
  type WindowedRoundDiffStats,
} from "./lib/round-diff-stats.ts";
import {
  applyAlarmReconciliation,
  emptyAlarmIssuesState,
  planAlarmReconciliation,
  type AlarmFinding,
  type AlarmIssuesState,
} from "./lib/alarm-issues.ts";
import { formatRatio } from "./lib/diff-line-stats.ts";
import { readRunLogText, runLogExists } from "./lib/run-log-segments.ts";
import { resolveMainCheckoutRoot } from "./lib/main-checkout-root.ts";

const LOG_PREFIX = "[round-diff-stats-report]";
// #17819: de um worktree, `data/` é o do checkout principal.
const ROOT = resolveMainCheckoutRoot(resolve(dirname(fileURLToPath(import.meta.url)), ".."));
const ALARM_STATE_PATH = resolve(ROOT, "data", ".round-diff-stats-alarm-issues.json");
const ALARM_CHECK = "round-diff-ratio";
const ALARM_FINGERPRINT = "round-diff-ratio-7d-threshold";
/** Mesmo default usado pelos outros alarmes de "estado" do repo — 2
 * execuções limpas seguidas antes de fechar a issue sozinho. */
const CLOSE_ALARM_ISSUE_AFTER_RUNS = 2;

/** Lê e parseia `data/run-log.jsonl`, já sem os eventos sabidamente
 * inválidos (`INVALIDATED_ROUND_DIFF_STATS`, #10422) — fail-soft: arquivo
 * ausente ou ilegível vira lista vazia, nunca lança. */
export function readRoundDiffStatsRecords(rootDir: string = ROOT): RoundDiffStatsRecord[] {
  return excludeInvalidatedRoundDiffStats(readAllRoundDiffStatsRecords(rootDir)).valid;
}

/** Como `readRoundDiffStatsRecords`, mas SEM filtrar invalidados. */
export function readAllRoundDiffStatsRecords(rootDir: string = ROOT): RoundDiffStatsRecord[] {
  const logPath = resolveRunLogPath(rootDir);
  if (!runLogExists(logPath)) return [];
  let raw: string;
  try {
    raw = readRunLogText(logPath);
  } catch {
    return [];
  }
  const entries: unknown[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      entries.push(JSON.parse(trimmed));
    } catch {
      continue;
    }
  }
  return dedupeRoundDiffStatsByRound(parseRoundDiffStatsEvents(entries));
}

function loadAlarmState(statePath: string = ALARM_STATE_PATH): AlarmIssuesState {
  if (!existsSync(statePath)) return emptyAlarmIssuesState();
  try {
    const raw = JSON.parse(readFileSync(statePath, "utf8"));
    if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as AlarmIssuesState;
    return emptyAlarmIssuesState();
  } catch {
    return emptyAlarmIssuesState();
  }
}

function saveAlarmState(state: AlarmIssuesState, statePath: string = ALARM_STATE_PATH): void {
  mkdirSync(dirname(statePath), { recursive: true });
  writeFileAtomic(statePath, JSON.stringify(state, null, 2) + "\n");
}

/**
 * #7292: com `rounds < 2` (achado ao vivo: a "janela de 7 dias" que abriu a
 * #7292 era, na prática, UMA rodada só — `n=1` — e "janela" e "última
 * rodada" coincidiam por acidente, não por desenho). O texto não promete
 * mais "janela" (que sugere tendência/agregação) quando não há tendência
 * nenhuma pra medir — declara `n` explicitamente sempre, e troca a moldura
 * pra "rodada" no singular quando `n=1`.
 */
export function buildRoundDiffRatioFinding(
  ratio: number | null,
  added: number,
  netPerDay: number,
  rounds: number,
): AlarmFinding {
  const ratioLabel = formatRatio(ratio, added);
  const periodLabel =
    rounds < 2
      ? `numa única rodada nos últimos 7 dias (n=1 — não é tendência, é um ponto)`
      : `na janela dos últimos 7 dias (n=${rounds} rodadas)`;
  return {
    check: ALARM_CHECK,
    fingerprint: ALARM_FINGERPRINT,
    title: `razão adição:remoção ${rounds < 2 ? "de uma rodada" : "da janela de 7 dias"} cruzou o limiar (${ratioLabel})`,
    body:
      `A razão adição:remoção medida ${periodLabel} (\`round_diff_stats\`, ` +
      `\`data/run-log.jsonl\`) é **${ratioLabel}** — igual ou acima do limiar de ` +
      `${ROUND_DIFF_RATIO_ALARM_THRESHOLD}:1 (líquido ~${Math.round(netPerDay).toLocaleString("pt-BR")} linhas/dia).\n\n` +
      `Fora de escopo desta issue (#7113): recusar PR, impor cota de remoção, bloquear rodada. ` +
      `Rodar \`npx tsx scripts/round-diff-stats-report.ts\` pra ver a série completa (7d/30d/90d) ` +
      `antes de decidir qualquer ação.`,
    family: "estado",
    labels: ["enhancement"],
    priority: "P2",
  };
}

export type CheckAlarmState = "no-data" | "healthy" | "alarming";

export interface CheckAlarmClassification {
  state: CheckAlarmState;
  message: string;
}

/**
 * #7292: pura — decide qual das 3 mensagens de `--check-alarm` mostrar,
 * separada de `main()` pra ser testável sem mockar `console.log`/argv. Antes
 * desta issue, "sem dado" (`rounds === 0`) e "razão saudável" caíam na MESMA
 * frase de saída ("sem alarme") — ver docstring no call site.
 */
export function classifyCheckAlarmState(
  window7d: WindowedRoundDiffStats,
  threshold: number = ROUND_DIFF_RATIO_ALARM_THRESHOLD,
): CheckAlarmClassification {
  if (window7d.rounds === 0) {
    return {
      state: "no-data",
      message: `${LOG_PREFIX} 0 rodadas medidas na janela de 7 dias — sem dado pra avaliar (nunca leia isso como "razão saudável"; há registros mais antigos na série, ver tabela acima).`,
    };
  }
  const evaluation = evaluateRoundDiffAlarm(window7d, threshold);
  if (!evaluation.alarming) {
    return {
      state: "healthy",
      message: `${LOG_PREFIX} razão de 7d (n=${window7d.rounds}) dentro do limiar (${threshold}:1) — sem alarme.`,
    };
  }
  return { state: "alarming", message: "" };
}

/**
 * #10062 item 1: pura — quais achados entram em `applyAlarmReconciliation`
 * nesta execução. `null` = não reconciliar (sem dado não é ausência do
 * achado: nunca pode contar pro streak de fechamento). `[]` = execução
 * SAUDÁVEL, que precisa passar pela reconciliação justamente pra contar
 * como ausência — antes do #10062 o caminho saudável dava `return` antes,
 * então o close de família "estado" (2 execuções limpas) era código morto
 * e a issue de alarme nunca fechava sozinha.
 */
export function pendingFindingsForCheckAlarm(
  classification: CheckAlarmClassification,
  window7d: WindowedRoundDiffStats,
): AlarmFinding[] | null {
  if (classification.state === "no-data") return null;
  if (classification.state === "healthy") return [];
  return [buildRoundDiffRatioFinding(window7d.ratio, window7d.added, window7d.netPerDay, window7d.rounds)];
}

/** Flags aceitas; o resto sai 1 antes de qualquer I/O, `--help` sai 0 (#12528). */
export const CLI_SPEC: CliSpec = {
  script: "scripts/round-diff-stats-report.ts",
  booleans: ["check-alarm", "dry-run"],
};

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const cliExit = applyCliAction(argv, CLI_SPEC);
  if (cliExit !== null) {
    process.exitCode = cliExit;
    return;
  }
  const checkAlarm = hasFlag(argv, "check-alarm");
  const dryRun = hasFlag(argv, "dry-run");

  const { valid: records, excluded } = excludeInvalidatedRoundDiffStats(readAllRoundDiffStatsRecords());
  for (const r of excluded) {
    const inv = findRoundDiffStatsInvalidation(r);
    console.log(`${LOG_PREFIX} ignorado (${r.sessionKind} base ${r.base}, ${r.capturedAt}): ${inv?.reason ?? "invalidado"}`);
  }
  if (records.length === 0) {
    console.log(`${LOG_PREFIX} sem dados suficientes — nenhum evento round_diff_stats em data/run-log.jsonl ainda.`);
    return;
  }

  const windows = computeAllRoundDiffStatsWindows(records);
  console.log(formatRoundDiffStatsReport(windows));

  if (!checkAlarm) return;

  const window7d = windows.find((w) => w.windowDays === 7)!;
  // #7292: achado ao vivo rodando isto na máquina errada (run-log.jsonl não
  // é o mesmo arquivo em todo ambiente que escreve nele, ver docstring do
  // módulo) — "sem dado" (`rounds === 0`) e "razão saudável" terminavam na
  // MESMA frase de saída, silêncio verde nos dois casos que escondia
  // justamente a diferença que importa pra confiar (ou não) no "sem alarme".
  const classification = classifyCheckAlarmState(window7d);
  const pending = pendingFindingsForCheckAlarm(classification, window7d);
  if (pending === null) {
    console.log(classification.message);
    return;
  }
  if (pending.length === 0) {
    // #10062 item 1: saudável segue para a reconciliação com `[]` — é o que
    // avança o streak de ausência e fecha a issue de alarme já aberta.
    console.log(classification.message);
  } else {
    console.warn(`${LOG_PREFIX} ALARME: razão de 7d cruzou o limiar (${formatRatio(window7d.ratio, window7d.added)}).`);
  }

  const state = loadAlarmState();
  if (dryRun) {
    const actions = planAlarmReconciliation(pending, state, CLOSE_ALARM_ISSUE_AFTER_RUNS);
    console.log(`${LOG_PREFIX} --dry-run: ${actions.length} ação(ões) de issue seriam tomadas (${actions.map((a) => a.kind).join(", ") || "nenhuma"}) — gh NÃO foi chamado.`);
    return;
  }

  const { nextState, findingOutcomes } = applyAlarmReconciliation(pending, state, {
    cwd: ROOT,
    closeAfterRuns: CLOSE_ALARM_ISSUE_AFTER_RUNS,
  });
  saveAlarmState(nextState);
  for (const o of findingOutcomes) {
    if (o.action === "failed") {
      console.error(`${LOG_PREFIX} issue não criada/reusada: ${o.error}`);
    } else {
      console.log(`${LOG_PREFIX} issue #${o.issueNumber} (${o.action}): ${o.url}`);
    }
  }
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error(`${LOG_PREFIX} erro inesperado: ${(e as Error).message}`);
    process.exit(1);
  });
}
