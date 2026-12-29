/**
 * Leva ao relatório do orquestrador os avisos que o subprocesso só imprimiu no
 * stderr (#7042, #17767): só as linhas com prefixo nomeado, e cada linha uma
 * vez por relatório (o `--create` e o `--schedule` repetem o mesmo aviso).
 */
import { SCHEDULE_AT_WARNING_PREFIX } from "./schedule-guard.ts";

/** Prefixo dos avisos sobre o registro de campanhas e as cópias de conflito dele (#17767). */
export const CONFLICT_COPY_WARNING_PREFIX = "⚠ GROUP-CAMPAIGNS:";

/** Início da linha de recusa do `--create` (key só na cópia): é o que distingue a recusa de um aviso comum. */
export const CREATE_REFUSED_MARKER = `${CONFLICT_COPY_WARNING_PREFIX} --create RECUSADO:`;

const PREFIXES = [SCHEDULE_AT_WARNING_PREFIX, CONFLICT_COPY_WARNING_PREFIX];
const noted = new WeakMap<object, Set<string>>();

export function noteSubprocessWarnings(report: { note(line: string): void }, stderr: string): void {
  const seen = noted.get(report) ?? new Set<string>();
  noted.set(report, seen);
  for (const line of stderr.split("\n")) {
    const trimmed = line.trim();
    if (!PREFIXES.some((p) => trimmed.startsWith(p)) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    report.note(trimmed);
  }
}
