#!/usr/bin/env npx tsx
/**
 * scripts/check-calibration-regression.ts (#7978, Camada 5 da #7972,
 * ponto 8: monitoramento pós-merge)
 *
 * Roda DEPOIS que uma calibração de verdade foi mergeada — nunca antes.
 * Dois sinais independentes, nenhum decide sozinho:
 *
 * 1. **Suíte de testes completa** (CI do GitHub ou, na falta dela,
 *    `npx tsx scripts/run-tests.ts`) — não
 *    só o teste da feature que disparou a calibração; uma calibração de
 *    peso pode ter efeito colateral em qualquer teste que dependa do
 *    rubrico do scorer (ex: fixtures de `test/calibration-power-report.test.ts`
 *    que hardcodam o valor antigo).
 * 2. **Contra-sinal de leitor** (`scripts/lib/calibration-reader-signal.ts`)
 *    — CTR real médio na janela antes/depois de `--applied-at`, via
 *    `data/link-ctr-table.csv`.
 *
 * **PENDÊNCIA NOMEADA (#7978):** o gatilho de auto-revert descrito no
 * design original ("se a issue P1 não for reconhecida em 3 edições,
 * revert-calibration.ts dispara automaticamente") precisa de estado
 * PERSISTIDO entre rodadas (contar "3 edições consecutivas sem
 * reconhecimento" exige lembrar rodadas anteriores) — este script hoje
 * roda STATELESS, uma leitura por invocação, e só REPORTA o veredito de
 * cada sinal; não conta rodadas nem decide sozinho quando acionar
 * `revert-calibration.ts`. Nenhuma calibração real passou por este
 * mecanismo ainda pra justificar desenhar o armazenamento de estado sem
 * dado real pra validar o formato — implementar quando a 1ª calibração
 * real (#7990 em diante) chegar a este ponto.
 *
 * Uso:
 *   npx tsx scripts/check-calibration-regression.ts --applied-at 2026-09-11 [--pr N | --commit SHA | --skip-tests] [--editions-dir DIR]
 *
 * `--pr`/`--commit` (#17975): consulta a CI do squash em `master` (qual commit
 * e qual run: `lib/calibration-ci-evidence.ts`). Verde dispensa a suíte local;
 * vermelha conta como regressão de teste; sem CI, pendente ou erro do `gh`
 * roda a suíte local, com o motivo no output; o mesmo para `--commit` fora da
 * `master` do remoto (#18016). `--skip-tests` não consulta nada
 * e não combina com os dois.
 *
 * Exit: 0 sem regressão; 1 regressão (teste ou leitor); 2 uso inválido;
 * 3 a suíte não rodou (não vale como verde).
 */
import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import Papa from "papaparse";
import { parseArgs, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { checkCiEvidence, defaultGhRunner, type CalibrationTarget, type GhRunner } from "./lib/calibration-ci-evidence.ts";
import { computeReaderSignalDelta, isReaderRegression, type CtrRow, type ReaderSignalDelta } from "./lib/calibration-reader-signal.ts";
refuseDryRunEntrypoint(import.meta.url, "check-calibration-regression.ts"); // #17821

const ROOT = resolve(import.meta.dirname, "..");

export interface RegressionCheckResult {
  tests: { ran: boolean; passed: boolean | null; summary: string };
  reader_signal: ReaderSignalDelta | null;
  /**
   * `null` = "não avaliado", nunca confundido com `false` ("avaliado, sem
   * regressão"): ausência de dado não é evidência de ausência de regressão.
   * Vale para tabela vazia (`reader_signal` `null`, #7978) e para
   * `delta_pp` `null`, quando uma das janelas não tem linha ou aberturas
   * (#17954).
   */
  reader_regression: boolean | null;
}

export function loadCtrRows(csvPath: string): CtrRow[] {
  if (!existsSync(csvPath)) return [];
  const csv = readFileSync(csvPath, "utf8");
  const { data } = Papa.parse<Record<string, string>>(csv, { header: true, skipEmptyLines: true });
  return data.map((rec) => ({
    date: (rec.date ?? "").trim(),
    unique_opens: Number.parseInt(rec.unique_opens ?? "0", 10) || 0,
    unique_verified_clicks: Number.parseInt(rec.unique_verified_clicks ?? "0", 10) || 0,
  }));
}

/** `spawnFn` injetável (mesmo padrão de check-pr-bugfix.ts) — achado de review do #7978: sem isso, o branch de falha de spawn (`r.error`, ex: `npx`/`tsx` ausente) não tinha como ser testado sem rodar a suíte real inteira. */
export function runFullTestSuite(cwd: string, spawnFn: typeof spawnSync = spawnSync): { ran: boolean; passed: boolean | null; summary: string } {
  // Sem `npx`: no Windows ele é .cmd e o spawn sem shell dá ENOENT. Saída
  // herdada: capturada, a suíte inteira estoura o maxBuffer.
  const r = spawnFn(process.execPath, ["--import", "tsx", "scripts/run-tests.ts"], { cwd, stdio: "inherit" });
  if (r.error || r.status === null) {
    const why = r.error ? r.error.message : `processo encerrado por ${r.signal}`;
    return { ran: false, passed: null, summary: `INFRA: não foi possível rodar a suíte de testes: ${why}` };
  }
  return { ran: true, passed: r.status === 0, summary: r.status === 0 ? "suíte completa verde" : `suíte completa com falha(s), exit ${r.status}` };
}

/** #17975: a suíte local só é pulada quando a CI do commit deu veredito (verde ou vermelha). */
export function resolveTestsResult(
  target: CalibrationTarget | null,
  gh: GhRunner,
  runSuite: () => RegressionCheckResult["tests"],
  log: (line: string) => void = console.log,
): RegressionCheckResult["tests"] {
  if (!target) {
    log("  CI não consultada (sem --pr/--commit): rodando a suíte local");
    return runSuite();
  }
  const ci = checkCiEvidence(target, gh);
  if (ci.state === "unavailable") {
    log(`  CI não vale como evidência (${ci.reason}): rodando a suíte local`);
    return runSuite();
  }
  return { ran: true, passed: ci.state === "green", summary: `${ci.reason}; suíte local não repetida` };
}

/** `null` = nenhum alvo; `{ error }` = uso inválido (exit 2). */
export function parseCiTarget(values: Record<string, string>, flags: Set<string>): CalibrationTarget | null | { error: string } {
  if (flags.has("pr") || flags.has("commit")) return { error: "--pr e --commit exigem valor" };
  const { pr, commit } = values;
  if (pr === undefined && commit === undefined) return null;
  if (pr !== undefined && commit !== undefined) return { error: "use --pr OU --commit" };
  if (flags.has("skip-tests")) return { error: "--skip-tests não combina com --pr/--commit" };
  if (pr !== undefined) return /^[1-9]\d*$/.test(pr) ? { pr: Number(pr) } : { error: `--pr inválido: ${pr}` };
  return /^[0-9a-f]{7,40}$/i.test(commit) ? { commit } : { error: `--commit inválido: ${commit}` };
}

/** `skippedTests`: `--skip-tests` é escolha de quem chama; suíte que não rodou sem ele é falha. */
export function exitCodeFor(result: RegressionCheckResult, skippedTests: boolean): 0 | 1 | 3 {
  if (result.tests.passed === false || result.reader_regression === true) return 1;
  return !skippedTests && !result.tests.ran ? 3 : 0;
}

export function evaluateCalibrationRegression(ctrRows: CtrRow[], appliedAtIso: string, testsResult: { ran: boolean; passed: boolean | null; summary: string }): RegressionCheckResult {
  const readerSignal = ctrRows.length > 0 ? computeReaderSignalDelta(ctrRows, appliedAtIso) : null;
  return {
    tests: testsResult,
    reader_signal: readerSignal,
    reader_regression: readerSignal !== null && readerSignal.delta_pp !== null ? isReaderRegression(readerSignal) : null,
  };
}

export function readerRegressionLabel(readerRegression: boolean | null): string {
  if (readerRegression === null) return "NÃO AVALIADA (sem dado de CTR suficiente — ausência de dado não é evidência de ausência de regressão)";
  return readerRegression ? "SIM (≥1pp de queda) — revisar manualmente antes de considerar revert-calibration.ts" : "não detectada";
}

if (isMainModule(import.meta.url)) {
  const { values, flags } = parseArgs(process.argv.slice(2));
  const appliedAt = values["applied-at"];
  if (!appliedAt) {
    console.error("Uso: check-calibration-regression.ts --applied-at YYYY-MM-DD [--pr N | --commit SHA | --skip-tests] [--editions-dir DIR]");
    process.exit(2);
  }
  const target = parseCiTarget(values, flags);
  if (target && "error" in target) {
    console.error(`[check-calibration-regression] ${target.error}`);
    process.exit(2);
  }

  const testsResult = flags.has("skip-tests")
    ? { ran: false, passed: null, summary: "pulado via --skip-tests (uso: iteração local rápida, nunca em monitoramento real)" }
    : resolveTestsResult(target, defaultGhRunner(ROOT), () => runFullTestSuite(ROOT));

  const ctrRows = loadCtrRows(resolve(ROOT, "data", "link-ctr-table.csv"));
  const result = evaluateCalibrationRegression(ctrRows, appliedAt, testsResult);

  console.log(`[check-calibration-regression] aplicada em ${appliedAt}`);
  console.log(`  testes: ${result.tests.summary}`);
  if (result.reader_signal) {
    const rs = result.reader_signal;
    console.log(
      `  CTR médio antes=${rs.before.avg_ctr_pct?.toFixed(2) ?? "n/d"}% (${rs.before.row_count} linhas) depois=${rs.after.avg_ctr_pct?.toFixed(2) ?? "n/d"}% (${rs.after.row_count} linhas) delta=${rs.delta_pp?.toFixed(2) ?? "n/d"}pp`,
    );
  } else {
    console.log("  CTR: sem dado suficiente em data/link-ctr-table.csv pra calcular o sinal");
  }
  console.log(`  regressão de leitor: ${readerRegressionLabel(result.reader_regression)}`);
  console.log("  Ver docstring deste script — o gatilho de auto-revert por '3 edições sem reconhecimento' é pendência nomeada, não implementada.");

  process.exit(exitCodeFor(result, flags.has("skip-tests")));
}
