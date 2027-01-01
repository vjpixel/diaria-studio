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

/** Nome do arquivo (sem extensão) da máquina. */
export function roundDiffStatsMachineKey(machineId: string = getMachineId()): string {
  return machineId.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-") || "desconhecida";
}

export function sharedRoundDiffStatsPath(rootDir: string, machineId: string = getMachineId()): string {
  return resolve(rootDir, SHARED_ROUND_DIFF_STATS_DIR, `${roundDiffStatsMachineKey(machineId)}.jsonl`);
}

/** Medição com a máquina de origem (só em memória, nunca gravada). */
export type SourcedRoundDiffStats = RoundDiffStatsRecord & { machine?: string };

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
  records: SourcedRoundDiffStats[];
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
      // Cópia `.conflictN` é da mesma máquina do arquivo original.
      const machine = name.slice(0, name.indexOf(".jsonl"));
      const parsed = parseRoundDiffStatsEvents(parseLines(readFileSync(join(dir, name), "utf8")));
      result.records.push(...parsed.map((r) => ({ ...r, machine })));
    } catch (e) {
      result.errors.push(`${name}: ${(e as Error).message}`);
    }
  }
  return result;
}

/**
 * Dedupe determinístico, em três passos:
 * 1. cópia exata (run-log local e arquivo compartilhado) conta uma vez; passe
 *    as fontes compartilhadas primeiro, para a atribuição de máquina ser a do
 *    arquivo em qualquer máquina que leia;
 * 2. `dedupeRoundDiffStatsByRound` dentro de cada máquina;
 * 3. entre máquinas, só se fundem medições com `ownShas`. Sem eles, `base`
 *    igual não prova que é a mesma rodada.
 */
export function mergeRoundDiffStats(...sources: readonly SourcedRoundDiffStats[][]): RoundDiffStatsRecord[] {
  const byTime = (a: RoundDiffStatsRecord, b: RoundDiffStatsRecord) => a.capturedAt.localeCompare(b.capturedAt);
  const seen = new Set<string>();
  const byMachine = new Map<string, RoundDiffStatsRecord[]>();
  for (const { machine = "", ...record } of sources.flat().sort(byTime)) {
    const key = JSON.stringify([record.sessionKind, record.base, record.head, record.capturedAt]);
    if (seen.has(key)) continue;
    seen.add(key);
    const group = byMachine.get(machine);
    if (group) group.push(record);
    else byMachine.set(machine, [record]);
  }
  const perMachine = [...byMachine.keys()].sort().flatMap((m) => dedupeRoundDiffStatsByRound(byMachine.get(m)!));
  perMachine.sort(byTime);
  const identified = perMachine.filter((r) => r.ownShas?.length);
  const anonymous = perMachine.filter((r) => !r.ownShas?.length);
  return [...dedupeRoundDiffStatsByRound(identified), ...anonymous].sort(byTime);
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
