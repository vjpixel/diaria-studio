/**
 * scripts/lib/linkedin-document-alarm.ts (#16351) — fechamento dos alarmes de
 * "LinkedIn saiu sem o documento PDF" (diária e semanal).
 */
import { resolve } from "node:path";
import { closeSupersededAlarmIssues, defaultAlarmGhRun, type GhRunFn } from "./alarm-issues.ts";
import { isNodeTestContext } from "./test-context-guard.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");

/**
 * Fecha as issues abertas do alarme depois de uma publicação que saiu com o
 * documento. Sob o test runner sem `run` injetado, não faz nada (#8290). Falha
 * de listagem/fechamento não fecha nada e nunca lança.
 */
export function closeLinkedInDocumentFallbackAlarm(
  check: string,
  run: GhRunFn | null = isNodeTestContext() ? null : defaultAlarmGhRun,
): void {
  if (!run) return;
  try {
    const res = closeSupersededAlarmIssues(check, null, ROOT, run);
    if (res.closed.length > 0) console.log(`linkedin: alarme do documento fechado (#${res.closed.join(", #")}).`);
    if (!res.listed || res.failed.length > 0) {
      console.error(`AVISO linkedin: alarme do documento (${check}) não pôde ser conferido/fechado — segue aberto.`);
    }
  } catch (e) {
    console.error(`AVISO linkedin: fechamento do alarme do documento falhou (${(e as Error).message}).`);
  }
}
