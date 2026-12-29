/**
 * clock-shift-suite-alarm.ts (#17822)
 *
 * Lê os logs do `npm test` rodado com o relógio adiantado
 * (`.github/workflows/weekly-clock-shift.yml`) e abre/atualiza UMA issue com os
 * testes que falharam. Só vira "teste vencido" a falha que o `node:test` mediu
 * (`fail N` do RESUMO AGREGADO). Shard sem log ou sem resumo, teste cancelado e
 * batch morto abrem OUTRA issue, "a suíte não terminou": pode ser runner ou npm.
 *
 * Uso: npx tsx scripts/clock-shift-suite-alarm.ts --logs DIR --shards 4 --offset 30 --run-url URL [--dry-run]
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { applyCliAction, getArg, getIntArg, hasFlag, isMainModule, type CliSpec } from "./lib/cli-args.ts";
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
  /** Por que o shard não terminou; ausente = terminou. */
  incomplete?: string;
  /** `arquivo: nome do teste`. */
  tests: string[];
}

export function parseShardLog(log: string): ShardResult {
  const text = log.replace(/\u001b\[[0-9;]*m/g, "");
  const summaries = [...text.matchAll(/^run-tests: RESUMO AGREGADO .*— pass \d+, fail (\d+)/gm)];
  const tests = [...text.matchAll(/^test at (.+?):\d+:\d+\r?\n✖ (.+?)(?: \([\d.]+ms\))?\r?$/gm)].map(
    ([, file, name]) => `${file.replace(/^.*?(?=test\/)/, "")}: ${name}`,
  ).filter((t) => t.startsWith("test/")); // fora disso é fixture temporária de teste do run-tests
  // Só o ÚLTIMO resumo e o que vem depois: teste do run-tests imprime resumos próprios.
  const last = summaries.at(-1);
  const fail = last ? Number(last[1]) : null;
  const cancelled = [...text.matchAll(/^(?:ℹ|#) cancelled (\d+)/gm)].reduce((sum, m) => sum + Number(m[1]), 0);
  const tail = last ? text.slice(last.index) : "";
  const incomplete = !last
    ? "log sem o RESUMO AGREGADO"
    : cancelled > 0
      ? `${cancelled} teste(s) cancelado(s)`
      : /^run-tests: cobertura incompleta/m.test(tail) || (fail === 0 && /^.*batch\(es\) FALHARAM/.test(tail))
        ? "batch falhou sem falha de teste medida"
        : undefined;
  return { fail, tests: [...new Set(tests)], ...(incomplete ? { incomplete } : {}) };
}

/** Uma issue própria para "não terminou"; `null` quando os `shards` terminaram. */
export function buildIncompleteFinding(
  results: ShardResult[],
  shards: number,
  runUrl: string,
): AlarmFinding | null {
  const reasons = results.flatMap((r) => (r.incomplete ? [r.incomplete] : []));
  if (results.length < shards) reasons.push(`${shards - results.length} shard(s) sem log (parou antes ou durante o npm test)`);
  if (reasons.length === 0) return null;
  return {
    check: CHECK,
    fingerprint: `${CHECK}:incompleta`,
    title: "Suíte com relógio adiantado não terminou",
    body: [
      "A suíte não terminou, então esta semana não foi conferida por inteiro. Pode ser o runner, o npm ou um teste travado: ver o log antes de concluir.",
      "",
      ...reasons.map((r) => `- ${r}`),
      "",
      `Run: ${runUrl} (#17822).`,
    ].join("\n"),
    family: "estado",
    labels: ["bug", ALARM_ACTION_LABEL],
    priority: "P2",
  };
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

export const CLI_SPEC: CliSpec = {
  script: "scripts/clock-shift-suite-alarm.ts",
  booleans: ["dry-run"],
  values: ["logs", "offset", "run-url", "shards"],
  numeric: ["shards"],
};

function main(): number {
  const argv = process.argv.slice(2);
  const cliExit = applyCliAction(argv, CLI_SPEC);
  if (cliExit !== null) return cliExit;
  const results = readShardLogs(getArg(argv, "logs") || "logs");
  const runUrl = getArg(argv, "run-url") || "(run local)";
  const findings = [
    buildFinding(results, getArg(argv, "offset") || "30", runUrl),
    buildIncompleteFinding(results, getIntArg(argv, "shards", { min: 1 }) ?? 4, runUrl),
  ].filter((f) => f !== null);
  console.log(`[clock-shift] ${results.length} log(s), ${findings.length} achado(s)`);
  if (hasFlag(argv, "dry-run")) {
    for (const f of findings) console.log(`${f.title}\n\n${f.body}`);
    return 0;
  }
  // As duas issues são tentadas mesmo se a primeira falhar.
  return findings.map((f) => raiseAlarm(f, process.cwd())).some((code) => code !== 0) ? 1 : 0;
}

if (isMainModule(import.meta.url)) process.exitCode = main();
