/**
 * scripts/lib/weekly-worker-dispatch.ts (#8310)
 *
 * Caminho do registro dos posts sociais da retrospectiva SEMANAL.
 *
 * Nenhum conciliador contra o Worker `diaria-linkedin-cron` lê esse registro
 * (#18214): falha na DLQ é avisada por `scripts/worker-dlq-alarm.ts` (#14862),
 * e o status é conferido no feed por `scripts/reconcile-social-permalinks.ts
 * --extra-stores` (Stage 0).
 */

import { resolve } from "node:path";

/**
 * `data/weekly/{saturday}/06-weekly-published.json`, na raiz da pasta da semana
 * (sem o fallback `_internal/` da diária). `saturday` é `AAMMDD`.
 */
export function resolveWeeklyPublishedPath(rootDir: string, saturday: string): string {
  return resolve(rootDir, "data", "weekly", saturday, "06-weekly-published.json");
}
