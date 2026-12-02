#!/usr/bin/env npx tsx
/**
 * report-stage4-timing.ts (#8123 residual)
 *
 * CLI fino sobre `scripts/lib/stage4-timing-report.ts` — lê
 * `data/run-log.jsonl` e imprime a tabela de tempo do loop "ajustar" do
 * Stage 4, que é o critério de aceite "antes/depois medido numa edição
 * real" da issue.
 *
 * Uso:
 *   npx tsx scripts/report-stage4-timing.ts                  # todas as edições
 *   npx tsx scripts/report-stage4-timing.ts --edition 260918
 *   npx tsx scripts/report-stage4-timing.ts --json
 *
 * Só LÊ. Nunca escreve no run-log nem em lugar nenhum — é relatório.
 */

import { resolve } from "node:path";

import { parseArgs as parseCliArgs, isMainModule } from "./lib/cli-args.ts";
import { resolveRunLogPath } from "./lib/run-log.ts";
import { buildStage4TimingReport, renderStage4TimingReport, type RunLogEntry } from "./lib/stage4-timing-report.ts";
import { readRunLogLines, runLogExists } from "./lib/run-log-segments.ts";

/** Lê o run-log linha a linha. Linha inválida é pulada em silêncio: o
 *  arquivo é append-only e escrito por dezenas de produtores concorrentes,
 *  então uma linha meio-escrita (leitura durante um append) não pode
 *  derrubar um relatório de leitura. */
export function readRunLog(path: string): RunLogEntry[] {
  if (!runLogExists(path)) return [];
  const out: RunLogEntry[] = [];
  for (const line of readRunLogLines(path)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed) as RunLogEntry);
    } catch {
      // linha parcial/corrompida — ignora
    }
  }
  return out;
}

function main(): void {
  const { values, flags } = parseCliArgs(process.argv.slice(2));
  const rootDir = values["root-dir"] ?? process.cwd();
  // `resolveRunLogPath`, nunca o caminho fixo (#8313 review): o ESCRITOR
  // (`logEvent`) resolve via `logging.path` do platform.config.json. Hoje os
  // dois coincidem, então um caminho fixo aqui estaria certo por acidente —
  // e no dia em que a config mudasse, este relatório leria um arquivo vazio
  // e diria "nenhuma medição" em vez de falhar.
  const logPath = resolveRunLogPath(rootDir);
  const edition = values["edition"] ?? null;

  const report = buildStage4TimingReport(readRunLog(logPath), edition);

  if (flags.has("json")) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  console.log(renderStage4TimingReport(report));
}

if (isMainModule(import.meta.url)) {
  main();
}
