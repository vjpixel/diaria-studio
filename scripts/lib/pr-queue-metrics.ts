/**
 * scripts/lib/pr-queue-metrics.ts (#16838)
 *
 * Critério da fila de PRs, medido numa janela móvel de 14 dias: nenhuma PR
 * aberta por mais de 12 h, no máximo 2% por mais de 4 h, nunca mais de 10
 * abertas e 8 ou mais por no máximo 2 h seguidas. A janela só vale com média de
 * 20 merges por dia, e PR fechada sem merge só conta se o trabalho entrou por
 * outra PR ou a issue voltou à fila. PRs do Dependabot e `retido-para-editor`
 * ficam fora (vale a retenção de HOJE: label tirada depois conta o tempo todo).
 * `bots` (#17368) conta PR de bot com prazo de 48 h e não muda `met`; o critério
 * segue excluindo só o Dependabot (`inScope`).
 *
 * Puro (sem I/O). CLI: `scripts/measure-pr-queue.ts`.
 */
import { isBotPr } from "./bot-pr.ts";
import { extractClosingIssueNumbers } from "./continuo-superseded-check.ts";
import { OPEN_PR_CAP } from "./open-pr-cap.ts";
import { prClaimIssues } from "./pr-create-claim-check.ts";
import { evaluatePrRetido } from "./pr-retido-para-editor.ts";

export const WINDOW_DAYS = 14;
export const MAX_AGE_HOURS = 12;
export const SLOW_AGE_HOURS = 4;
export const SLOW_MAX_RATIO = 0.02;
export const CROWDED_AT = 8;
export const CROWDED_MAX_HOURS = 2;
export const MIN_MERGES_PER_DAY = 20;
export const BOT_MAX_AGE_HOURS = 48;
const HOUR = 3_600_000;

export interface QueuePr {
  number: number;
  title: string;
  body: string | null;
  headRefName: string;
  createdAt: string;
  closedAt: string | null;
  mergedAt: string | null;
  labels: string[];
  author: { login?: string; is_bot?: boolean } | null;
  fork: boolean;
}

/** Estado da issue de uma PR fechada sem merge; `null` = a issue não existe. Falha de leitura lança. */
export type IssueStateLookup = (issue: number) => { state: string; stateReason: string | null } | null;

export interface PrQueueReport {
  windowStart: string;
  windowEnd: string;
  over12h: number[];
  over4h: { count: number; total: number; ratio: number; prs: number[] };
  maxOpen: number;
  longestCrowdedHours: number;
  mergesPerDay: number;
  closedWithoutDestination: number[];
  windowValid: boolean;
  met: boolean;
  bots: BotPrReport;
}

export interface BotPrReport {
  open: number;
  /** Abertas agora há mais de 48 h: o alarme. */
  openOverdue: number[];
  /** Abertas agora ou fechadas na janela que passaram de 48 h (2 ciclos semanais). */
  windowOverdue: number[];
}

/** Pura: a linha das PRs de bot (#17368), separada do critério da fila. */
export function measureBotPrs(prs: readonly QueuePr[], now: number): BotPrReport {
  const start = now - WINDOW_DAYS * 24 * HOUR;
  const bots = prs.filter(
    (pr) => !pr.fork && isBotPr(pr) && Date.parse(pr.createdAt) <= now && (!pr.closedAt || Date.parse(pr.closedAt) > start),
  );
  const overdue = (pr: QueuePr) =>
    (pr.closedAt ? Date.parse(pr.closedAt) : now) - Date.parse(pr.createdAt) > BOT_MAX_AGE_HOURS * HOUR;
  const open = bots.filter((pr) => !pr.closedAt);
  return {
    open: open.length,
    openOverdue: open.filter(overdue).map((pr) => pr.number),
    windowOverdue: bots.filter(overdue).map((pr) => pr.number),
  };
}

/** Branch do trem de merge: a PR do lote não conta como merge, as unidades sim. */
const isTrain = (pr: QueuePr): boolean => pr.headRefName.startsWith("merge-train/");

/** Pura: unidades listadas no título da PR do trem (`[trem] lote de N: #a, #b`). */
export function trainUnits(title: string): number[] {
  const list = /lote de \d+[^:]*:(.*)$/.exec(title)?.[1] ?? "";
  return [...list.matchAll(/#(\d+)/g)].map((m) => Number(m[1]));
}

export function inScope(pr: QueuePr): boolean {
  if (pr.fork) return false;
  if (pr.headRefName.startsWith("dependabot/") || (pr.author?.login ?? "").startsWith("dependabot")) return false;
  return evaluatePrRetido({ labels: pr.labels.map((name) => ({ name })), body: pr.body }).retido !== true;
}

/** Pura: pico de PRs abertas e a maior sequência contínua com `CROWDED_AT` ou mais. */
export function concurrency(intervals: readonly (readonly [number, number])[]): { max: number; longestCrowdedMs: number } {
  // No mesmo instante, o fechamento vem antes da abertura.
  const events = intervals.flatMap(([a, b]) => [[a, 1], [b, -1]]).sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  let open = 0;
  let max = 0;
  let crowdedSince: number | null = null;
  let longestCrowdedMs = 0;
  for (const [at, delta] of events) {
    open += delta;
    max = Math.max(max, open);
    if (open >= CROWDED_AT) crowdedSince ??= at;
    else if (crowdedSince !== null) {
      longestCrowdedMs = Math.max(longestCrowdedMs, at - crowdedSince);
      crowdedSince = null;
    }
  }
  return { max, longestCrowdedMs };
}

export function measurePrQueue(prs: readonly QueuePr[], now: number, issueState: IssueStateLookup): PrQueueReport {
  const start = now - WINDOW_DAYS * 24 * HOUR;
  const end = (pr: QueuePr) => (pr.closedAt ? Date.parse(pr.closedAt) : now);
  const scoped = prs.filter((pr) => inScope(pr) && end(pr) > start && Date.parse(pr.createdAt) <= now);
  const age = (pr: QueuePr) => end(pr) - Date.parse(pr.createdAt);

  const over12h = scoped.filter((pr) => age(pr) > MAX_AGE_HOURS * HOUR).map((pr) => pr.number);
  const slow = scoped.filter((pr) => age(pr) > SLOW_AGE_HOURS * HOUR);
  // Aberta há menos de 4 h ainda não tem resposta: fica fora do denominador.
  const decided = scoped.filter((pr) => pr.closedAt !== null || age(pr) > SLOW_AGE_HOURS * HOUR);
  const ratio = decided.length ? slow.length / decided.length : 0;

  const { max, longestCrowdedMs } = concurrency(
    scoped.map((pr) => [Math.max(start, Date.parse(pr.createdAt)), Math.min(now, end(pr))] as const),
  );

  const inWindow = (iso: string | null) => iso !== null && Date.parse(iso) > start && Date.parse(iso) <= now;
  const byTrain = new Set(prs.filter((pr) => isTrain(pr) && inWindow(pr.mergedAt)).flatMap((pr) => trainUnits(pr.title)));
  const merged = prs.filter((pr) => !isTrain(pr) && !isBotPr(pr) && !pr.fork && (inWindow(pr.mergedAt) || byTrain.has(pr.number)));
  const mergesPerDay = merged.length / WINDOW_DAYS;

  const closedWithoutDestination = scoped
    .filter((pr) => !isTrain(pr) && inWindow(pr.closedAt) && !pr.mergedAt && !byTrain.has(pr.number))
    .filter((pr) => {
      const issues = prClaimIssues(extractClosingIssueNumbers(pr.body ?? ""), pr.headRefName);
      // Aberta = voltou à fila; fechada como `completed` = o trabalho entrou por outro caminho.
      return (
        issues.length === 0 ||
        !issues.every((n) => {
          const s = issueState(n);
          return s !== null && (s.state === "open" || s.stateReason === "completed");
        })
      );
    })
    .map((pr) => pr.number);

  const windowValid = mergesPerDay >= MIN_MERGES_PER_DAY;
  const longestCrowdedHours = longestCrowdedMs / HOUR;
  return {
    windowStart: new Date(start).toISOString(),
    windowEnd: new Date(now).toISOString(),
    over12h,
    over4h: { count: slow.length, total: decided.length, ratio, prs: slow.map((pr) => pr.number) },
    maxOpen: max,
    longestCrowdedHours,
    mergesPerDay,
    closedWithoutDestination,
    windowValid,
    bots: measureBotPrs(prs, now),
    met:
      windowValid &&
      over12h.length === 0 &&
      ratio <= SLOW_MAX_RATIO &&
      max <= OPEN_PR_CAP &&
      longestCrowdedHours <= CROWDED_MAX_HOURS &&
      closedWithoutDestination.length === 0,
  };
}

export function formatPrQueueReport(r: PrQueueReport): string {
  const mark = (ok: boolean) => (ok ? "ok" : "FORA");
  const list = (prs: number[]) => (prs.length ? ` (${prs.map((n) => `#${n}`).join(", ")})` : "");
  return [
    `Fila de PRs, ${r.windowStart.slice(0, 10)} a ${r.windowEnd.slice(0, 10)}: ${r.met ? "critério atendido" : "critério não atendido"}`,
    `- mais de ${MAX_AGE_HOURS} h: ${r.over12h.length}${list(r.over12h)} [${mark(r.over12h.length === 0)}]`,
    `- mais de ${SLOW_AGE_HOURS} h: ${(r.over4h.ratio * 100).toFixed(1)}% (${r.over4h.count} de ${r.over4h.total}; meta 2%) [${mark(r.over4h.ratio <= SLOW_MAX_RATIO)}]`,
    `- pico de abertas: ${r.maxOpen} (meta ${OPEN_PR_CAP}) [${mark(r.maxOpen <= OPEN_PR_CAP)}]`,
    `- maior sequência com ${CROWDED_AT} ou mais: ${r.longestCrowdedHours.toFixed(1)} h (meta ${CROWDED_MAX_HOURS} h) [${mark(r.longestCrowdedHours <= CROWDED_MAX_HOURS)}]`,
    `- fechadas sem merge e sem destino: ${r.closedWithoutDestination.length}${list(r.closedWithoutDestination)} [${mark(r.closedWithoutDestination.length === 0)}]`,
    `- merges por dia: ${r.mergesPerDay.toFixed(1)} (mínimo ${MIN_MERGES_PER_DAY}) [${r.windowValid ? "janela válida" : "JANELA NÃO VALE"}]`,
    `PRs de bot (linha à parte): ${r.bots.open} abertas, ${r.bots.openOverdue.length} há mais de ${BOT_MAX_AGE_HOURS} h${list(r.bots.openOverdue)} [${r.bots.openOverdue.length ? "ALARME" : "ok"}]; ${r.bots.windowOverdue.length} passaram do prazo na janela${list(r.bots.windowOverdue)}`,
  ].join("\n");
}
