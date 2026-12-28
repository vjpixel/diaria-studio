/**
 * scripts/lib/overnight-report-reconcile.ts (#11461)
 *
 * Reconcilia o `report.md` de uma rodada overnight com o estado REAL das PRs
 * no GitHub, depois do último merge.
 *
 * Origem: a rodada agendada 261028 gravou "Nenhuma unidade mergeada" e
 * encerrou (sessão single-turn); o trem de merge mergeou #11436 e #11438
 * depois disso e ninguém regravou o relatório — a superfície de Relatórios
 * (`/relatorios`) mentia sobre a rodada. A prosa do relatório é escrita
 * num instante; o estado das PRs muda depois. Este módulo não reescreve a
 * prosa: mantém, no fim do arquivo, um bloco delimitado com o estado de cada
 * PR lido do GitHub, idempotente (rodar de novo só substitui o bloco).
 *
 * Puro: nenhuma chamada de rede/disco. O CLI
 * (`scripts/reconcile-overnight-report.ts`) busca os dados e grava o arquivo.
 */
import { parseClosesIssues } from "./merge-train.ts";
import { isTrustedCommentAuthor } from "./trusted-comment-author.ts";
import { DEFAULT_ISSUE_REPO, parseIssueRef } from "./issue-repos.ts";
import { studioNumberOfPlanEntry } from "./plan-issue-ref.ts";
import { prRepoOfPlanEntry, type PlanIssueWithPrLike } from "./pr-terminal-state.ts";

export const RECONCILE_START = "<!-- overnight-reconcile:start -->";
export const RECONCILE_END = "<!-- overnight-reconcile:end -->";

export type PrFinalState = "merged" | "merged-via-train" | "open" | "closed";

export interface PrView {
  number: number;
  /** Ver `ReconciledPr.repo`. */
  repo?: string;
  title: string;
  url: string;
  /** `OPEN` | `CLOSED` | `MERGED` (gh pr view --json state). */
  state: string;
  mergedAt: string | null;
  comments: Array<{ body?: unknown; authorAssociation?: unknown }>;
  /** Corpo da PR (#12678: declaração `requer agent-eval:` do implementador). */
  body?: unknown;
  /** `gh pr view --json labels` (#12678). */
  labels?: unknown;
  /** `gh pr view --json statusCheckRollup` (#12678). */
  statusCheckRollup?: unknown;
}

export interface ReconciledPr {
  number: number;
  /** `owner/repo`, só quando NÃO é o diaria-studio (#17309). */
  repo?: string;
  title: string;
  url: string;
  state: PrFinalState;
  /** PR-trem que levou esta PR pra master (só `merged-via-train`). */
  trainPr?: number;
  mergedAt?: string | null;
  /** PR aberta retida no `Check agent-eval gate` (#12678, só `open`). */
  awaitingAgentEval?: boolean;
}

/** Label que `run-agent-eval-for-pr.ts --live` aplica (#8144). */
export const AGENT_EVAL_PASSED_LABEL = "agent-eval:passed";
/** Nome do job em `.github/workflows/agent-eval-required.yml`. */
export const AGENT_EVAL_CHECK_NAME = "Check agent-eval gate";
/** Linha que o implementador põe no corpo quando o diff muda corpo/`model:` de agent com replay (#12678). */
export const REQUIRES_AGENT_EVAL_RE = /^\s*requer agent-eval\b/im;

/**
 * PR aberta retida no gate de eval de agent (#8144, #12678): sem a label
 * `agent-eval:passed` e com o check do gate vermelho, ou, enquanto o check não
 * concluiu (ausente ou pendente), com a declaração `requer agent-eval:` no
 * corpo. Check verde (nenhum agent elegível tocado, ou label já posta) nunca
 * retém, mesmo com a declaração.
 */
export function isAwaitingAgentEval(view: Pick<PrView, "body" | "labels" | "statusCheckRollup">): boolean {
  const labels = Array.isArray(view.labels) ? view.labels : [];
  if (labels.some((l) => (l as { name?: unknown })?.name === AGENT_EVAL_PASSED_LABEL)) return false;
  const rollup = Array.isArray(view.statusCheckRollup) ? view.statusCheckRollup : [];
  const node = rollup.find((n) => {
    const c = n as { name?: unknown; context?: unknown };
    return c?.name === AGENT_EVAL_CHECK_NAME || c?.context === AGENT_EVAL_CHECK_NAME;
  }) as { conclusion?: unknown; state?: unknown } | undefined;
  const outcome = String(node?.conclusion ?? node?.state ?? "").toUpperCase();
  if (outcome === "SUCCESS" || outcome === "NEUTRAL" || outcome === "SKIPPED") return false;
  if (outcome === "FAILURE" || outcome === "ERROR") return true;
  return typeof view.body === "string" && REQUIRES_AGENT_EVAL_RE.test(view.body);
}

/** Comentário que o trem posta na PR original antes de fechá-la (`merge-train-live.ts`). */
const TRAIN_COMMENT_RE = /Mergeado via trem de merge \(#6300\) — PR-trem #(\d+)/;

/** PR-trem citado num comentário de autor confiável (item 30: autor sem vínculo não conta). */
export function extractTrainPr(comments: PrView["comments"]): number | null {
  for (const c of comments) {
    if (!isTrustedCommentAuthor(c)) continue;
    const m = typeof c.body === "string" ? TRAIN_COMMENT_RE.exec(c.body) : null;
    if (m) return Number(m[1]);
  }
  return null;
}

/**
 * Estado final de uma PR. PR fechada pelo trem só conta como mergeada se o
 * PR-trem citado estiver de fato MERGED (`trainStates`); senão é `closed`.
 */
export function classifyPr(view: PrView, trainStates: ReadonlyMap<number, string>): ReconciledPr {
  const base = { number: view.number, title: view.title, url: view.url, ...(view.repo ? { repo: view.repo } : {}) };
  if (view.state === "MERGED") return { ...base, state: "merged", mergedAt: view.mergedAt };
  if (view.state === "OPEN") return isAwaitingAgentEval(view) ? { ...base, state: "open", awaitingAgentEval: true } : { ...base, state: "open" };
  // O trem é só do studio: `trainStates` é chaveado por número de lá (#17309).
  const train = view.repo ? null : extractTrainPr(view.comments);
  if (train !== null && trainStates.get(train) === "MERGED") return { ...base, state: "merged-via-train", trainPr: train };
  return { ...base, state: "closed" };
}

/** PR e o repo dela: o número colide entre os repos (#17309). */
export interface PlanPr {
  repo: string;
  number: number;
}

/**
 * PRs citadas no `plan.json` (`issues[].pr`: número, "#N" ou "owner/repo#N").
 * Sem repo no próprio `pr`, vale o repo da issue (`ref`/`repo`). `onSkip`
 * recebe a PR cuja entrada declara um repo ilegível.
 */
export function prsFromPlan(plan: unknown, onSkip: (msg: string) => void = () => {}): PlanPr[] {
  const issues = (plan as { issues?: unknown })?.issues;
  if (!Array.isArray(issues)) return [];
  const out = new Map<string, PlanPr>();
  for (const i of issues as PlanIssueWithPrLike[]) {
    const raw: unknown = i?.pr;
    if (typeof raw !== "number" && typeof raw !== "string") continue;
    const own = typeof raw === "string" && raw.includes("/") ? parseIssueRef(raw) : null;
    const number = own ? own.number : Number(String(raw).replace(/^#/, ""));
    if (!Number.isInteger(number) || number <= 0) continue;
    const repo = own ? own.repo : prRepoOfPlanEntry(i);
    if (repo === null) {
      onSkip(`PR #${number} fora do bloco: a entrada do plano não diz um repo legível`);
      continue;
    }
    out.set(`${repo}#${number}`, { repo, number });
  }
  return [...out.values()].sort(comparePlanPrs);
}

/** Studio primeiro, depois por repo e número. */
export function comparePlanPrs(a: PlanPr, b: PlanPr): number {
  const rank = (r: string) => (r === DEFAULT_ISSUE_REPO ? "" : r);
  return rank(a.repo).localeCompare(rank(b.repo)) || a.number - b.number;
}

/**
 * Issues do STUDIO que entraram na rodada (`in_round: true`). A descoberta só
 * lista PRs do studio: o número de uma issue de outro repo casaria com a
 * homônima daqui (#17309).
 */
export function roundIssuesFromPlan(plan: unknown): Set<number> {
  const issues = (plan as { issues?: unknown })?.issues;
  const out = new Set<number>();
  if (!Array.isArray(issues)) return out;
  for (const i of issues as Array<{ in_round?: unknown }>) {
    const n = i?.in_round === true ? studioNumberOfPlanEntry(i) : null;
    if (n !== null) out.add(n);
  }
  return out;
}

export interface PrListItem {
  number: number;
  createdAt: string;
  body: string;
}

/**
 * PRs da rodada que o `plan.json` não registrou (o plano da 261028 ficou com
 * `pr: null` em todas): criadas a partir de `startedAt` e que fecham (`Closes`)
 * ou referenciam (`REFS #N`) alguma issue da rodada.
 */
export function discoverRoundPrs(list: PrListItem[], startedAt: string, roundIssues: ReadonlySet<number>): number[] {
  const startMs = Date.parse(startedAt);
  if (!Number.isFinite(startMs) || roundIssues.size === 0) return [];
  const out: number[] = [];
  for (const p of list) {
    const created = Date.parse(p.createdAt);
    if (!Number.isFinite(created) || created < startMs) continue;
    const cited = new Set(parseClosesIssues(p.body ?? ""));
    for (const m of (p.body ?? "").matchAll(/\bREFS\s+#(\d+)/gi)) cited.add(Number(m[1]));
    if ([...cited].some((n) => roundIssues.has(n))) out.push(p.number);
  }
  return out.sort((a, b) => a - b);
}

const STATE_LABEL: Record<PrFinalState, string> = {
  merged: "mergeada",
  "merged-via-train": "mergeada via trem",
  open: "aberta",
  closed: "fechada sem merge",
};

/** Frases que o relatório costuma gravar antes dos merges e que o bloco desmente. */
const STALE_NO_MERGE_RE = /nenhuma unidade mergeada/i;

const prLabel = (p: ReconciledPr): string => `${p.repo ?? ""}#${p.number}`;

/** Corpo do bloco sem a linha de timestamp: é o que `--check` compara. */
export function renderReconcileBody(prs: ReconciledPr[], reportProse: string): string {
  const lines: string[] = [];
  const merged = prs.filter((p) => p.state === "merged" || p.state === "merged-via-train").length;
  const open = prs.filter((p) => p.state === "open").length;
  const closed = prs.filter((p) => p.state === "closed").length;
  if (prs.length === 0) {
    lines.push("Nenhuma PR da rodada encontrada (nem no plan.json, nem por descoberta).");
  } else {
    lines.push(`${merged} mergeada(s), ${open} aberta(s), ${closed} fechada(s) sem merge.`);
    lines.push("");
    lines.push("| PR | estado | título |");
    lines.push("|---|---|---|");
    for (const p of prs) {
      const state =
        p.state === "merged-via-train"
          ? `${STATE_LABEL[p.state]} #${p.trainPr}`
          : p.awaitingAgentEval
            ? `${STATE_LABEL[p.state]}, aguarda agent-eval`
            : STATE_LABEL[p.state];
      lines.push(`| [${prLabel(p)}](${p.url}) | ${state} | ${p.title.replace(/\|/g, "\\|")} |`);
    }
  }
  const awaitingEval = prs.filter((p) => p.awaitingAgentEval);
  if (awaitingEval.length > 0) {
    lines.push("");
    lines.push(
      `Pendência: ${awaitingEval.map(prLabel).join(", ")} retida(s) no agent-eval gate (#8144, #12678). ` +
        "O coordenador roda `npx tsx scripts/run-agent-eval-for-pr.ts --pr N --live` no worktree da PR (procedimento #11616); " +
        "a label `agent-eval:passed` sai do script. Sem o eval rodado, a PR fica para o editor.",
    );
  }
  if (merged > 0 && STALE_NO_MERGE_RE.test(reportProse)) {
    lines.push("");
    lines.push("Atenção: o texto acima foi escrito antes dos merges e diz que nenhuma unidade foi mergeada. Vale esta tabela.");
  }
  return lines.join("\n");
}

export function renderReconcileBlock(prs: ReconciledPr[], reportProse: string, nowIso: string): string {
  return [
    RECONCILE_START,
    "## Estado das PRs no GitHub (reconciliado)",
    "",
    `Lido em ${nowIso} por \`scripts/reconcile-overnight-report.ts\` (#11461).`,
    "",
    renderReconcileBody(prs, reportProse),
    RECONCILE_END,
  ].join("\n");
}

/** Texto do relatório sem o bloco de reconciliação (a "prosa" original). */
export function stripReconcileBlock(report: string): string {
  const s = report.indexOf(RECONCILE_START);
  const e = report.indexOf(RECONCILE_END);
  if (s === -1 || e === -1 || e < s) return report;
  return (report.slice(0, s) + report.slice(e + RECONCILE_END.length)).replace(/\n{3,}$/, "\n\n");
}

/** Substitui o bloco existente ou o acrescenta no fim. Idempotente. */
export function upsertReconcileBlock(report: string, block: string): string {
  const s = report.indexOf(RECONCILE_START);
  const e = report.indexOf(RECONCILE_END);
  if (s !== -1 && e !== -1 && e > s) {
    return report.slice(0, s) + block + report.slice(e + RECONCILE_END.length);
  }
  return `${report.replace(/\s+$/, "")}\n\n${block}\n`;
}

/** Corpo do bloco já gravado (sem cabeçalho/timestamp), ou `null` se não houver bloco. */
export function existingReconcileBody(report: string): string | null {
  const s = report.indexOf(RECONCILE_START);
  const e = report.indexOf(RECONCILE_END);
  if (s === -1 || e === -1 || e < s) return null;
  const inner = report.slice(s + RECONCILE_START.length, e).split("\n");
  // cabeçalho: "", "## ...", "", "Lido em ...", "" — o corpo começa depois da linha "Lido em".
  const idx = inner.findIndex((l) => l.startsWith("Lido em "));
  if (idx === -1) return null; // bloco editado à mão ou de formato antigo: trata como defasado
  return inner.slice(idx + 2).join("\n").replace(/\n+$/, "");
}
