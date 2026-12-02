/** Stage runners only: write ordinary log events without starting Node (#14525).
 * Other CLI calls (especially overnight/develop timeline events) keep their CLI.
 */
import { parseArgs } from "./cli-args.ts";
import { logEvent } from "./run-log.ts";

export function tryStageRunLog(script: string, argv: string[], rootDir: string):
  { code: number; stdout: string; stderr: string } | undefined {
  if (script !== "scripts/log-event.ts") return undefined;
  const { values, flags } = parseArgs(argv);
  const agent = values.agent;
  if (agent !== "orchestrator" && agent !== "stage-2-run") return undefined;
  // Limit this optimization to the exact contract used by the stage runners.
  if (Object.keys(values).some((key) => !["edition", "stage", "agent", "level", "message", "details"].includes(key)) ||
      [...flags].some((key) => key !== "informational")) return undefined;
  const level = values.level ?? "info";
  if (!["info", "warn", "error"].includes(level) || !values.message) return undefined;
  let details: unknown = null;
  if (values.details) {
    try { details = JSON.parse(values.details); } catch { details = values.details; }
  }
  if (flags.has("informational")) {
    details = details && typeof details === "object" && !Array.isArray(details)
      ? { ...details, informational: true } : { informational: true };
  }
  const ok = logEvent({ edition: values.edition ?? null, stage: values.stage ? Number(values.stage) : null,
    agent, level: level as "info" | "warn" | "error", message: values.message, details }, rootDir);
  // Logging is fail-soft, as in log-event.ts; stderr from logEvent remains visible.
  return { code: 0, stdout: "", stderr: ok ? "" : "[log-event] evento perdido (não bloqueia stage)" };
}
