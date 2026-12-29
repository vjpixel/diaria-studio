/**
 * clock-shift-suite-alarm.ts (#17822)
 *
 * Lê os logs do `npm test` rodado com o relógio adiantado
 * (`.github/workflows/weekly-clock-shift.yml`) e abre/atualiza UMA issue com os
 * testes que falharam. Só conta falha que o `node:test` mediu (`fail N` do
 * RESUMO AGREGADO): shard sem resumo é problema de runner, npm ou travamento,
 * deixa o workflow vermelho e não vira issue de teste vencido.
 *
 * Uso: npx tsx scripts/clock-shift-suite-alarm.ts --logs DIR --offset 30 --run-url URL [--dry-run]
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { applyCliAction, getArg, hasFlag, isMainModule, type CliSpec } from "./lib/cli-args.ts";
import {
  ALARM_ACTION_LABEL,
  defaultAlarmGhRun,
  ensureAlarmIssue,
  maskingGhRun,
  type AlarmFinding,
  type GhRunFn,
} from "./lib/alarm-issues.ts";

export const CHECK = "suite-relogio-adiantado";
export const PLANTED_FILE = "test/clock-shift-planted-17822.test.ts";
const MAX_LISTED = 60;

export interface ShardResult {
  /** `null`: o log não tem o RESUMO AGREGADO. */
  fail: number | null;
  /** `arquivo: nome do teste`. */
  tests: string[];
}

export function parseShardLog(log: string): ShardResult {
  const text = log.replace(/\u001b\[[0-9;]*m/g, "");
  const summaries = [...text.matchAll(/^run-tests: RESUMO AGREGADO .*— pass \d+, fail (\d+)/gm)];
  const tests = [...text.matchAll(/^test at (.+?):\d+:\d+\r?\n✖ (.+?)(?: \([\d.]+ms\))?\r?$/gm)].map(
    ([, file, name]) => `${file.replace(/^.*?(?=test\/)/, "")}: ${name}`,
  );
  const last = summaries.at(-1);
  return { fail: last ? Number(last[1]) : null, tests: [...new Set(tests)] };
}

/** `null` = nenhuma falha de teste medida. */
export function buildFinding(results: ShardResult[], offsetDays: string, runUrl: string): AlarmFinding | null {
  const fail = results.reduce((sum, r) => sum + (r.fail ?? 0), 0);
  if (fail === 0) return null;
  const tests = [...new Set(results.flatMap((r) => r.tests))].sort();
  const planted = tests.length > 0 && tests.every((t) => t.startsWith(`${PLANTED_FILE}:`));
  const list = tests.slice(0, MAX_LISTED).map((t) => `- \`${t.replace(/`/g, "'")}\``);
  if (tests.length > MAX_LISTED) list.push(`- e mais ${tests.length - MAX_LISTED}`);
  return {
    check: CHECK,
    fingerprint: `${CHECK}:${planted ? "ensaio" : "falha"}`,
    title: planted
      ? "Ensaio do alarme: falha plantada na suíte com relógio adiantado"
      : `Suíte falha com o relógio ${offsetDays} dias à frente`,
    body: [
      planted
        ? "Falha plantada de propósito (`workflow_dispatch` com `plant_failure`). Pode fechar."
        : `${fail} teste(s) falham com o relógio ${offsetDays} dias à frente: vão quebrar a CI sozinhos se ninguém corrigir.`,
      "",
      list.length ? list.join("\n") : "Nomes não extraídos; ver o log da run.",
      "",
      `Run: ${runUrl}`,
      `Reproduzir: \`DIARIA_TEST_CLOCK_OFFSET_DAYS=${offsetDays} npm run test:file -- <arquivo>\` (#17822).`,
    ].join("\n"),
    family: "estado",
    // `alarm-acao`: só some com correção de código, então vai para o overnight.
    labels: ["bug", ALARM_ACTION_LABEL],
    priority: "P2",
  };
}

export function readShardLogs(dir: string): ShardResult[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".log"))
    .map((f) => parseShardLog(readFileSync(join(dir, f), "utf8")));
}

/** Abre ou atualiza a issue. `ensureAlarmIssue` cuida das labels e da reabertura. */
export function raiseAlarm(finding: AlarmFinding, cwd: string, run: GhRunFn = defaultAlarmGhRun): number {
  const result = ensureAlarmIssue(finding, undefined, cwd, run);
  if (result.action === "failed") {
    console.error(`[clock-shift] issue não registrada: ${result.error}`);
    return 1;
  }
  // Issue já aberta: sem estado entre runs, o comentário leva a lista da semana.
  if (result.action === "reused") {
    const res = maskingGhRun(run)(["issue", "comment", String(result.issueNumber), "--body", finding.body], cwd);
    if (res.status !== 0) {
      console.error(`[clock-shift] comentário falhou em #${result.issueNumber}: ${res.stderr.trim()}`);
      return 1;
    }
  }
  console.log(`[clock-shift] issue ${result.action}: ${result.url}`);
  return 0;
}

const CLI_SPEC: CliSpec = {
  script: "scripts/clock-shift-suite-alarm.ts",
  booleans: ["dry-run"],
  values: ["logs", "offset", "run-url"],
};

function main(): number {
  const argv = process.argv.slice(2);
  const cliExit = applyCliAction(argv, CLI_SPEC);
  if (cliExit !== null) return cliExit;
  const results = readShardLogs(getArg(argv, "logs") || "logs");
  const unmeasured = results.filter((r) => r.fail === null).length;
  console.log(`[clock-shift] ${results.length} log(s), ${unmeasured} sem resumo da suíte`);
  const finding = buildFinding(results, getArg(argv, "offset") || "30", getArg(argv, "run-url") || "(run local)");
  if (!finding) {
    console.log("[clock-shift] nenhuma falha de teste medida; sem issue (vermelho sem resumo é infraestrutura)");
    return 0;
  }
  if (hasFlag(argv, "dry-run")) {
    console.log(`${finding.title}\n\n${finding.body}`);
    return 0;
  }
  return raiseAlarm(finding, process.cwd());
}

if (isMainModule(import.meta.url)) process.exitCode = main();
