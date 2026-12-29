/**
 * develop-thread-read.ts (#17883) — issue `develop` só fica `pulada` com a
 * thread lida NESTA sessão. Triagem herdada de outro plano ou relatório não
 * conta, e o campo `source` não serve de sinal: no caso que originou a issue
 * as entradas saíram como `fresh-scan`.
 *
 * O registro é `plan.threads_lidas["owner/repo#N"] = { at, session_id }`,
 * gravado por `read-issue-thread.ts --plan` (nunca à mão). Fica no topo do
 * plano, e não na entrada, para valer antes de a entrada existir e não viajar
 * junto quando uma entrada é copiada de outro plano.
 *
 * Plano legado (`started_at` anterior a `THREAD_READ_SINCE` e sem
 * `threads_lidas`) sai `legacy`: não reprova, mas também não sai `ok`.
 *
 * Pura — nenhum I/O.
 */

import { formatIssueRef, parseIssueRef } from "./issue-repos.ts";
import { planEntryKey } from "./plan-issue-ref.ts";
import { normalizeIssues, type IssuesBearing } from "./plan-issues-normalize.ts";
import { extractIssueKeys } from "./state-changed-tracker.ts";
import { planEntryLabel, type DevelopPlanIssueLike } from "./develop-plan-motivo.ts";

export const THREAD_READ_SINCE = "2026-12-30T00:00:00-03:00";

/**
 * Motivos de `pulada` que não dependem de reler a thread: claim e PR em voo são
 * conferidos ao vivo pelo `check-block-staleness.ts`, a fechada exige
 * `fechada_evidencia`, e `deixado-para-o-300` em track develop já é recusado
 * pelo `validate-develop-plan-motivo.ts`.
 */
const EXEMPT_MOTIVOS: ReadonlySet<string> = new Set([
  "claimed-por-outra-sessao",
  "pr-em-voo",
  "fechada-durante-a-sessao",
  "deixado-para-o-300",
  "deixado-para-o-helios",
]);

export interface ThreadReadRecord {
  at: string;
  session_id: string | null;
}

export interface PlanWithThreadReads {
  started_at?: unknown;
  session_id?: unknown;
  threads_lidas?: unknown;
  goal?: { target_set?: unknown; [key: string]: unknown };
  issues?: unknown;
  [key: string]: unknown;
}

export type ThreadReadResult =
  | { status: "ok" }
  | { status: "legacy" }
  | { status: "missing"; issues: string[] };

/** Grava a leitura no plano (muta o objeto recebido). `repo` ausente = repo default. */
export function recordThreadRead(plan: PlanWithThreadReads, issue: number, repo: string | undefined, at: string): string {
  const ref = parseIssueRef(issue, repo);
  if (!ref) throw new Error(`identidade ilegível: ${repo ?? ""}#${issue}`);
  const key = formatIssueRef(ref);
  const reads = (plan.threads_lidas ?? {}) as Record<string, ThreadReadRecord>;
  const session_id = typeof plan.session_id === "string" ? plan.session_id : null;
  plan.threads_lidas = { ...reads, [key]: { at, session_id } };
  return key;
}

/** Registro vale se é da sessão do plano; sem `session_id` no plano, se é posterior ao `started_at`. */
function readInThisSession(plan: PlanWithThreadReads, record: unknown): boolean {
  if (!record || typeof record !== "object") return false;
  const r = record as Partial<ThreadReadRecord>;
  const at = typeof r.at === "string" ? Date.parse(r.at) : NaN;
  if (Number.isNaN(at)) return false;
  if (typeof plan.session_id === "string" && plan.session_id !== "") return r.session_id === plan.session_id;
  return typeof plan.started_at === "string" && at >= Date.parse(plan.started_at);
}

export function checkThreadReadFromPlan(plan: PlanWithThreadReads): ThreadReadResult {
  const started = typeof plan.started_at === "string" ? Date.parse(plan.started_at) : NaN;
  // Sem `started_at` legível não é legado: cobra.
  if (plan.threads_lidas === undefined && started < Date.parse(THREAD_READ_SINCE)) return { status: "legacy" };
  const reads = (plan.threads_lidas ?? {}) as Record<string, unknown>;
  // Sem `target_set`, todas as entradas contam.
  const target = new Set(extractIssueKeys(plan.goal?.target_set));
  const missing: string[] = [];
  for (const entry of normalizeIssues<DevelopPlanIssueLike>(plan as IssuesBearing<DevelopPlanIssueLike>)) {
    if (entry?.status !== "pulada") continue;
    // Track ausente conta como develop (o gate de exec-track cobra o campo à parte).
    const track = (entry as { exec_track_painel?: unknown }).exec_track_painel;
    if (track === "overnight" || track === "agendada" || track === "bloqueada" || track === "fora-de-rodada") continue;
    if (typeof entry.motivo === "string" && EXEMPT_MOTIVOS.has(entry.motivo)) continue;
    const key = planEntryKey(entry);
    if (key && target.size > 0 && !target.has(key)) continue;
    if (key && readInThisSession(plan, reads[key])) continue;
    missing.push(planEntryLabel(entry));
  }
  return missing.length === 0 ? { status: "ok" } : { status: "missing", issues: missing };
}
