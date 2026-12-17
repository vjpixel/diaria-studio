/**
 * scripts/lib/round-own-shas.ts (#15940)
 *
 * Deriva os SHAs "próprios" de uma rodada (o que `measure-round-diff-stats.ts
 * --own-shas` espera) a partir das PRs, em vez de montar a lista à mão:
 *
 *  1. PR mergeada por squash direto: `mergeCommit.oid` da PR.
 *  2. PR que saiu pelo trem de merge (#6300) fica FECHADA sem `mergeCommit`; o
 *     SHA certo é o do commit `trem(#6300): lote de N unidades — #A, #B` no
 *     `git log` do intervalo da rodada, que cita o número da PR.
 *
 * Puro: `gh`/`git` entram por injeção (quem chama faz o I/O).
 */
import { normalizeIssues, type IssuesBearing } from "./plan-issues-normalize.ts";
import { isStudioIssueKey, issueKeyOfPlanEntry } from "./issue-key.ts";
import { planEntryPr } from "./overnight-timeline-backfill.ts";

const TRAIN_PREFIX = "trem(#6300):";

/** `"12, #34,12"` vira `[12, 34]`; `null` se algum item não é número de PR. */
export function parsePrList(raw: string): number[] | null {
  const out: number[] = [];
  for (const part of raw.split(",").map((x) => x.trim().replace(/^#/, "")).filter(Boolean)) {
    const n = Number(part);
    if (!Number.isInteger(n) || n <= 0) return null;
    if (!out.includes(n)) out.push(n);
  }
  return out;
}

/** PRs do studio com `timeline.merged` preenchido no plano (o que a skill manda medir). */
export function mergedStudioPrsFromPlan(plan: Record<string, unknown>): number[] {
  const out = new Set<number>();
  for (const entry of normalizeIssues<Record<string, unknown>>(plan as IssuesBearing<Record<string, unknown>>)) {
    const key = issueKeyOfPlanEntry(entry);
    if (!key || !isStudioIssueKey(key)) continue;
    const timeline = entry.timeline as { merged?: unknown } | undefined;
    if (!timeline?.merged) continue;
    const pr = planEntryPr(entry);
    if (pr !== null) out.add(pr);
  }
  return [...out].sort((a, b) => a - b);
}

/** `git log --format='%H %s'` -> SHA do commit de trem cujo assunto cita `#pr`; `null` se nenhum. */
export function findTrainCommitForPr(logLines: string, pr: number): string | null {
  const cite = new RegExp(`#${pr}(?!\\d)`);
  for (const line of logLines.split("\n")) {
    const m = /^([0-9a-f]{40}) (.*)$/.exec(line.trim());
    if (!m || !m[2].startsWith(TRAIN_PREFIX)) continue;
    // só depois do prefixo, que ele mesmo contém "#6300".
    if (cite.test(m[2].slice(TRAIN_PREFIX.length))) return m[1];
  }
  return null;
}

export interface DerivedOwnShas {
  shas: string[];
  /** PRs sem mergeCommit nem commit de trem: a medição não pode sair completa. */
  unresolved: number[];
}

export function deriveOwnShas(input: {
  prs: readonly number[];
  mergeCommitOf: (pr: number) => string | null;
  logLines: string;
}): DerivedOwnShas {
  const shas: string[] = [];
  const unresolved: number[] = [];
  for (const pr of input.prs) {
    const sha = input.mergeCommitOf(pr) || findTrainCommitForPr(input.logLines, pr);
    if (!sha) unresolved.push(pr);
    else if (!shas.includes(sha)) shas.push(sha);
  }
  return { shas, unresolved };
}
