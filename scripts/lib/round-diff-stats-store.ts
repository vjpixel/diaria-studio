/**
 * scripts/lib/round-diff-stats-store.ts (#18194)
 *
 * I/O da série `round_diff_stats` COMPARTILHADA entre máquinas.
 *
 * `data/run-log.jsonl` (e os segmentos rotacionados) é local de cada máquina:
 * `run-log*.jsonl` está em `DATA_LOCAL_ONLY_PATTERNS`
 * (`data-sync-exclusions.ts`) e fica fora do sync de `data/`. Por isso cada
 * medição também vai para `data/round-diff-stats/{máquina}.jsonl`, que
 * sincroniza. Um escritor por arquivo: o sync não gera cópia de conflito.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { writeFileAtomic } from "./atomic-write.ts";
import { getMachineId } from "./machine-id.ts";
import { buildLogEvent, resolveRunLogPath } from "./run-log.ts";
import { readRunLogText, runLogExists } from "./run-log-segments.ts";
import { appendFileWithRetry } from "./source-runs.ts";
import { isRcloneConflictName } from "./sync-conflict-copy.ts";
import {
  buildRoundDiffStatsRunLogEvent,
  dedupeRoundDiffStatsByRound,
  parseRoundDiffStatsEvents,
  type RoundDiffStatsRecord,
} from "./round-diff-stats.ts";

export const SHARED_ROUND_DIFF_STATS_DIR = "data/round-diff-stats";

export function sharedRoundDiffStatsPath(rootDir: string, machineId: string = getMachineId()): string {
  const name = machineId.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-") || "desconhecida";
  return resolve(rootDir, SHARED_ROUND_DIFF_STATS_DIR, `${name}.jsonl`);
}

function parseLines(text: string): unknown[] {
  const out: unknown[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      continue;
    }
  }
  return out;
}

/** Medições do run-log DESTA máquina (ativo + segmentos). Ilegível vira vazio. */
export function readLocalRoundDiffStats(rootDir: string): RoundDiffStatsRecord[] {
  const logPath = resolveRunLogPath(rootDir);
  if (!runLogExists(logPath)) return [];
  try {
    return parseRoundDiffStatsEvents(parseLines(readRunLogText(logPath)));
  } catch {
    return [];
  }
}

export interface SharedRoundDiffStats {
  records: RoundDiffStatsRecord[];
  /** Arquivos/pasta que não deu para ler: a série está incompleta. */
  errors: string[];
}

/** Medições de TODAS as máquinas, sem dedupe. Inclui cópia `.conflictN`. */
export function readSharedRoundDiffStats(rootDir: string): SharedRoundDiffStats {
  const dir = resolve(rootDir, SHARED_ROUND_DIFF_STATS_DIR);
  const result: SharedRoundDiffStats = { records: [], errors: [] };
  if (!existsSync(dir)) return result;
  let names: string[];
  try {
    names = readdirSync(dir).sort();
  } catch (e) {
    result.errors.push(`${dir}: ${(e as Error).message}`);
    return result;
  }
  for (const name of names) {
    if (!name.endsWith(".jsonl") && !(name.includes(".jsonl.") && isRcloneConflictName(name))) continue;
    try {
      result.records.push(...parseRoundDiffStatsEvents(parseLines(readFileSync(join(dir, name), "utf8"))));
    } catch (e) {
      result.errors.push(`${name}: ${(e as Error).message}`);
    }
  }
  return result;
}

/**
 * Dedupe determinístico: ordena por `capturedAt` antes, para duas máquinas
 * com os mesmos registros chegarem ao mesmo conjunto.
 */
export function mergeRoundDiffStats(...sources: readonly RoundDiffStatsRecord[][]): RoundDiffStatsRecord[] {
  const all = sources.flat().sort((a, b) => a.capturedAt.localeCompare(b.capturedAt));
  return dedupeRoundDiffStatsByRound(all);
}

/**
 * Grava a medição no arquivo desta máquina. Na 1ª vez, semeia o arquivo com o
 * histórico do run-log local, para as janelas de 30d/90d das outras máquinas
 * o enxergarem. Lança se a gravação falhar (o caller decide).
 */
export function appendSharedRoundDiffStats(
  record: RoundDiffStatsRecord,
  edition: string | null,
  rootDir: string,
  machineId: string = getMachineId(),
): string {
  const path = sharedRoundDiffStatsPath(rootDir, machineId);
  const toLine = (r: RoundDiffStatsRecord, ed: string | null) =>
    JSON.stringify(buildLogEvent(buildRoundDiffStatsRunLogEvent(r, ed), new Date(r.capturedAt))) + "\n";
  mkdirSync(resolve(rootDir, SHARED_ROUND_DIFF_STATS_DIR), { recursive: true });
  if (existsSync(path)) {
    appendFileWithRetry(path, toLine(record, edition));
    return path;
  }
  // O run-log pode já conter esta mesma medição (`logEvent` roda antes).
  const history = readLocalRoundDiffStats(rootDir).filter(
    (r) => !(r.base === record.base && r.head === record.head && r.sessionKind === record.sessionKind),
  );
  writeFileAtomic(path, history.map((r) => toLine(r, null)).join("") + toLine(record, edition));
  return path;
}
