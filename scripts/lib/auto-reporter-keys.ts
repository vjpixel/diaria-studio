/**
 * auto-reporter-keys.ts (#16737)
 *
 * Identidade de CADA sinal no relatório (`issues-reported.json`) e no marcador
 * público: edição de origem + hash do sinal bruto do draft (antes de
 * consolidar ou sanitizar). Não depende do conjunto de edições do `plan`.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const ERROR_LOG_KIND = "editor_error_log";

export function signalKey(edition: string, rawSignal: unknown): string {
  return `${edition}/${createHash("sha256").update(JSON.stringify(rawSignal)).digest("hex").slice(0, 16)}`;
}

/** `error.md` da edição, sem espaços nas pontas; "" se não há. */
export function readErrorLog(editionDir: string): string {
  const path = join(editionDir, "error.md");
  return existsSync(path) ? readFileSync(path, "utf8").trim() : "";
}

export function errorLogKey(edition: string, content: string): string {
  return signalKey(edition, { kind: ERROR_LOG_KIND, content });
}

export interface ReportedEntry {
  signal_kind?: string;
  kind?: string;
  signal_keys?: string[];
  issue_url?: string;
  comment_url?: string;
  action?: string;
  reason?: string;
}

/** Relatório em disco, inclusive os formatos que o agent gravava antes do
 *  #16737 (#4346): entradas sem `signal_keys`, em arrays de nomes variados. */
export interface ReportFile {
  dismissed?: boolean;
  reported?: ReportedEntry[];
  skipped?: ReportedEntry[];
  failed?: ReportedEntry[];
  error_md?: ReportedEntry[];
  reports?: ReportedEntry[];
  signals_processed?: ReportedEntry[];
  signals?: ReportedEntry[];
  results?: ReportedEntry[];
}

/** Entradas que provam envio ou descarte (`failed` não conta). */
export function handledEntries(report: ReportFile): ReportedEntry[] {
  return [
    report.reported,
    report.skipped,
    report.error_md,
    report.reports,
    report.signals_processed,
    report.signals,
    report.results,
  ]
    .flatMap((list) => (Array.isArray(list) ? list : []))
    .filter((e) => e.action !== "failed");
}

/** O `error.md` atual já consta no relatório? Entrada antiga (sem chave) conta. */
export function errorLogHandled(report: ReportFile, key: string): boolean {
  if (report.dismissed) return true;
  return handledEntries(report).some((e) =>
    e.signal_keys ? e.signal_keys.includes(key) : (e.signal_kind ?? e.kind) === ERROR_LOG_KIND,
  );
}
