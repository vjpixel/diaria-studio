/** Persist the round boundary when its report is registered (#15965). */
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { writePlanJsonAtomic } from "./plan-local-shadow.ts";

export function closeOvernightPlan(reportPath: string): void {
  const dir = dirname(reportPath);
  if (basename(reportPath) !== "report.md" || basename(dirname(dir)) !== "overnight") return;
  const planPath = join(dir, "plan.json");
  // Early halts may produce only a report; never invent a plan.
  if (!existsSync(planPath) || !existsSync(reportPath)) return;
  const plan = JSON.parse(readFileSync(planPath, "utf8"));
  if (plan.ended_at) return;
  const start = Date.parse(plan.started_at);
  if (!Number.isFinite(start)) throw new Error(`started_at inválido: ${planPath}`);
  const end = statSync(reportPath).mtimeMs;
  if (end < start) throw new Error(`report.md anterior ao início: ${planPath}`);
  writePlanJsonAtomic(planPath, JSON.stringify({
    ...plan,
    ended_at: new Date(end).toISOString(),
    duration_minutes: (end - start) / 60_000,
  }, null, 2) + "\n");
}
