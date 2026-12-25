/**
 * scripts/prune-logs.ts (#16392)
 *
 * Aplica a retenção de `scripts/lib/log-retention.ts` aos logs das tasks do
 * registro e aos segmentos do run-log. Roda toda semana com `--apply`, como
 * passo da task `Diaria-Gc-Data-Dir-Weekly` (#16887).
 *
 * Uso: npx tsx scripts/prune-logs.ts [--apply] [--data-root <path>]
 * Sem `--apply` só lista. A saída leva caminho e tamanho, nunca conteúdo.
 */
import { existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { applyCliAction, getArg, hasFlag, isMainModule } from "./lib/cli-args.ts";
import { LOG_RETENTION_DAYS, trimTaskLog } from "./lib/log-retention.ts";
import { listRunLogSegments, segmentRotatedAtMs } from "./lib/run-log-segments.ts";
import { SCHEDULED_TASKS } from "./lib/scheduled-tasks.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export interface PruneLogsResult {
  trimmed: { path: string; bytesRemoved: number }[];
  deleted: string[];
  errors: string[];
}

export function pruneLogs(
  dataRoot: string,
  opts: { apply: boolean; nowMs?: number; logPaths?: readonly string[] },
): PruneLogsResult {
  const cutoff = (opts.nowMs ?? Date.now()) - LOG_RETENTION_DAYS * 86_400_000;
  const logPaths = opts.logPaths ?? SCHEDULED_TASKS.map((t) => t.logPath);
  const result: PruneLogsResult = { trimmed: [], deleted: [], errors: [] };
  const attempt = (path: string, fn: () => void): void => {
    try {
      fn();
    } catch (e) {
      result.errors.push(`${path}: ${(e as Error).message}`);
    }
  };

  for (const rel of new Set(logPaths)) {
    const file = join(dataRoot, ...rel.split("/"));
    if (!existsSync(file)) continue;
    attempt(rel, () => {
      const size = statSync(file).size;
      // latin1 preserva os bytes de log antigo que não seja UTF-8.
      const before = readFileSync(file, "latin1");
      const after = trimTaskLog(before, cutoff);
      if (after === before) return;
      if (opts.apply) {
        const tmp = `${file}.prune-tmp`;
        writeFileSync(tmp, after, "latin1");
        // Rodada que anexou durante a poda: fica para a próxima.
        if (statSync(file).size !== size) {
          rmSync(tmp, { force: true });
          return;
        }
        renameSync(tmp, file);
      }
      result.trimmed.push({ path: rel, bytesRemoved: before.length - after.length });
    });
  }

  const runLog = join(dataRoot, "run-log.jsonl");
  for (const segment of listRunLogSegments(runLog)) {
    const at = segmentRotatedAtMs(runLog, segment.slice(dirname(segment).length + 1));
    if (at === null || at >= cutoff) continue;
    const rel = relative(dataRoot, segment);
    attempt(rel, () => {
      if (opts.apply) rmSync(segment, { force: true });
      result.deleted.push(rel);
    });
  }
  return result;
}

function main(argv: string[]): void {
  const exit = applyCliAction(argv, { script: "scripts/prune-logs.ts", booleans: ["apply"], values: ["data-root"] });
  if (exit !== null) {
    process.exitCode = exit;
    return;
  }
  const apply = hasFlag(argv, "apply");
  const { trimmed, deleted, errors } = pruneLogs(getArg(argv, "data-root") || resolve(ROOT, "data"), { apply });
  const prefix = apply ? "" : "[dry-run] ";
  for (const t of trimmed) console.log(`${prefix}aparado ${t.path} (${t.bytesRemoved} bytes)`);
  for (const d of deleted) console.log(`${prefix}apagado ${d}`);
  for (const e of errors) console.error(`falha: ${e}`);
  console.log(`${prefix}retenção ${LOG_RETENTION_DAYS} dias: ${trimmed.length} log(s) aparado(s), ${deleted.length} segmento(s) apagado(s)`);
  if (errors.length > 0) process.exitCode = 1;
}

if (isMainModule(import.meta.url)) main(process.argv.slice(2));
