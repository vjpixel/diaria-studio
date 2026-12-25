/**
 * scripts/lib/plan-inflight.ts (#16804)
 *
 * Unidades em voo lidas do `plan.json` de OUTRA sessão overnight/develop: o
 * quarto sinal do `check-pre-dispatch-claim.ts`. Existe porque os outros três
 * caem juntos quando o registro da sessão é encerrado com o trabalho por fazer
 * (#16804: processo morto por OOM, registro encerrado, sessão retomada depois).
 * O `end` remove as claims locais, solta o marcador do GitHub e, pelo log de
 * lifecycle, faz o marcador que sobrar ser ignorado. O plano continua em disco.
 * Por isso o evento `ended` NÃO é consultado aqui.
 *
 * Em voo = issue despachada (numa onda de `plan.waves[]` ou com timeline de
 * dispatch), sem status terminal. O plano deixa de contar quando a rodada
 * fechou (`report.md` no diretório ou `preempted_by`) ou quando a última
 * atividade passa de `PLAN_INFLIGHT_WINDOW_MS` (sessão morta não segura a
 * issue para sempre).
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { issueKeyOfPlanEntry, type IssueKey } from "./issue-key.ts";
import { normalizeIssues } from "./plan-issues-normalize.ts";

/** Janela sem atividade no plano depois da qual as unidades dele são livres. */
export const PLAN_INFLIGHT_WINDOW_MS = 6 * 60 * 60 * 1000;

/** Status de issue que não é mais trabalho em curso. Status fora desta lista
 * (inclusive ausente) conta como em voo. */
const DONE_STATUSES = new Set([
  "mergeada",
  "draft-ci-vermelho",
  "pulada",
  "retida-para-editor",
  "elegivel_especial",
  "fora-da-rodada-por-track",
  "nao-tentada",
  "escopo-residual",
  "entregue-fora-de-codigo",
  "deixado-para-o-300",
]);

const DISPATCH_TIMELINE_KEYS = ["dispatch", "started", "pr_opened"];

interface PlanIssue {
  status?: unknown;
  timeline?: Record<string, unknown> | null;
  [key: string]: unknown;
}

interface Plan {
  session_id?: unknown;
  preempted_by?: unknown;
  issues?: unknown;
  waves?: unknown;
}

export interface PlanInflightHit {
  /** Caminho do plano, relativo à raiz do repo. */
  plan: string;
  /** `null` = plano sem `session_id` (tratado como alheio). */
  sessionId: string | null;
  lastActivity: string;
}

function waveKeys(plan: Plan): Set<IssueKey> {
  const keys = new Set<IssueKey>();
  for (const wave of Array.isArray(plan.waves) ? plan.waves : []) {
    for (const unit of Array.isArray(wave?.units) ? wave.units : []) {
      for (const id of Array.isArray(unit?.issues) ? unit.issues : []) {
        const key = issueKeyOfPlanEntry(id);
        if (key) keys.add(key);
      }
    }
  }
  return keys;
}

/** Issues em voo num plano. Pura. */
export function inflightKeys(plan: Plan): Set<IssueKey> {
  const dispatched = waveKeys(plan);
  const done = new Set<IssueKey>();
  for (const issue of normalizeIssues<PlanIssue>(plan as never)) {
    const key = issueKeyOfPlanEntry(issue);
    if (!key) continue;
    const timeline = issue.timeline ?? {};
    if (DISPATCH_TIMELINE_KEYS.some((k) => timeline[k])) dispatched.add(key);
    if (timeline.merged || (typeof issue.status === "string" && DONE_STATUSES.has(issue.status))) done.add(key);
  }
  for (const key of done) dispatched.delete(key);
  return dispatched;
}

/** Último instante gravado dentro do plano (ondas e timelines); `null` se nenhum. */
function lastRecordedMs(plan: Plan): number | null {
  const stamps: unknown[] = [];
  for (const wave of Array.isArray(plan.waves) ? plan.waves : []) stamps.push(wave?.composed_at);
  for (const issue of normalizeIssues<PlanIssue>(plan as never)) stamps.push(...Object.values(issue.timeline ?? {}));
  const times = stamps.map((s) => (typeof s === "string" ? Date.parse(s) : NaN)).filter(Number.isFinite);
  return times.length > 0 ? Math.max(...times) : null;
}

/**
 * Mapa issue → plano de outra sessão que a tem em voo. LANÇA quando um plano
 * recente não pode ser lido: o chamador trata como não verificável, nunca
 * como livre. `data/` ou subpasta ausente = nenhum plano.
 */
export function findForeignInflight(
  repoRoot: string,
  opts: { excludeSessionIds: ReadonlySet<string>; now: number; windowMs?: number },
): Map<IssueKey, PlanInflightHit> {
  const windowMs = opts.windowMs ?? PLAN_INFLIGHT_WINDOW_MS;
  const out = new Map<IssueKey, PlanInflightHit>();
  for (const kind of ["overnight", "develop"]) {
    const base = join(repoRoot, "data", kind);
    if (!existsSync(base)) continue;
    for (const dir of readdirSync(base)) {
      const path = join(base, dir, "plan.json");
      if (!existsSync(path)) continue;
      // Filtro barato antes do parse: plano não reescrito na janela não conta.
      const mtimeMs = statSync(path).mtimeMs;
      if (opts.now - mtimeMs > windowMs) continue;
      if (existsSync(join(base, dir, "report.md"))) continue;
      let plan: Plan;
      try {
        plan = JSON.parse(readFileSync(path, "utf8")) as Plan;
        if (!plan || typeof plan !== "object") throw new Error("não é um objeto");
      } catch (e) {
        throw new Error(`plano ilegível data/${kind}/${dir}/plan.json: ${(e as Error).message}`);
      }
      const sessionId = typeof plan.session_id === "string" && plan.session_id.trim() ? plan.session_id.trim() : null;
      if (sessionId && opts.excludeSessionIds.has(sessionId)) continue;
      if (plan.preempted_by) continue;
      const activityMs = lastRecordedMs(plan) ?? mtimeMs;
      if (opts.now - activityMs > windowMs) continue;
      for (const key of inflightKeys(plan)) {
        out.set(key, { plan: `data/${kind}/${dir}/plan.json`, sessionId, lastActivity: new Date(activityMs).toISOString() });
      }
    }
  }
  return out;
}
