#!/usr/bin/env npx tsx
/** Develop lifecycle checkpoints (#14196). Run from the coordinator, never merges a PR. */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { resolve } from 'node:path';
import { isMainModule, parseArgs, refuseDryRunEntrypoint } from './lib/cli-args.ts';
import { normalizeIssues } from './lib/plan-issues-normalize.ts';
import { notePlanWrite, reconcilePlanWithLocalShadow } from './lib/plan-local-shadow.ts';
import { planEntryKey, planEntryRef } from './lib/plan-issue-ref.ts';
import { PR_ACCOUNTED_STATUSES } from './lib/pr-terminal-state.ts';
import { resolveAgainstMainCheckout } from './lib/main-checkout-root.ts';
refuseDryRunEntrypoint(import.meta.url, "plan-record-merge.ts"); // #17821

type Entry = { number?: number; ref?: string; repo?: string; status?: string; pr?: number; branch?: string; wave?: string; timeline?: { started?: string; merged?: string }; fleet_review?: string; [key: string]: unknown };
type Plan = { issues: Entry[] | Record<string, Entry>; [key: string]: unknown };
export type Pull = { number: number; headRefName: string; mergedAt: string | null; state?: string };

// Dict normalization returns copies: map them back to the original writable entries.
export function entries(plan: Plan): Entry[] {
  if (!plan?.issues || typeof plan.issues !== 'object') throw new Error('plan.issues ausente ou inválido');
  const normalized = normalizeIssues<Entry>(plan);
  return Array.isArray(plan.issues) ? normalized : Object.values(plan.issues).map((entry, i) => {
    const identity = normalized[i];
    return Object.assign(entry, { number: identity.number }, identity.ref ? { ref: identity.ref } : {});
  });
}
export function recordDispatch(plan: Plan, refs: string[], branch: string, wave: string, at: string): void {
  const rows = entries(plan);
  const selected = refs.map(ref => {
    const key = planEntryKey(ref);
    const row = rows.find(e => planEntryKey(e) === key);
    if (!key || !row) throw new Error(`Issue fora do plano: ${ref}`);
    return row;
  });
  if (!branch || !wave || !selected.length) throw new Error('Dispatch exige --issues, --branch e --wave');
  if (new Set(selected.map(e => planEntryRef(e)?.repo)).size !== 1) throw new Error('Unidade mistura repos');
  for (const row of selected) {
    if (row.status === 'mergeada') throw new Error('Issue já mergeada');
  }
  for (const row of selected) {
    row.branch = branch;
    row.wave = wave;
    row.timeline = { ...row.timeline, started: row.timeline?.started ?? at };
  }
}
/** Terminal unit statuses: the shared PR set (#10430) plus the two that close a unit without a PR. */
export const TERMINAL_UNIT_STATUSES: ReadonlySet<string> = new Set([...PR_ACCOUNTED_STATUSES, 'pulada', 'entregue-fora-de-codigo']);
export function isTerminalUnit(e: Entry): boolean {
  // #17438: `pulada` `pr-em-voo` cuja PR a rodada ASSUMIU segue em voo na onda do dispatch.
  if (isPrEmVoo(e) && (e.orphan_action === 'merge-via-gate2' || e.orphan_action === 'despachar-fixer')) return false;
  return TERMINAL_UNIT_STATUSES.has(e.status ?? '');
}
function isPrEmVoo(e: Entry): boolean {
  return e.status === 'pulada' && e.motivo === 'pr-em-voo';
}
export function mergeFindings(rows: Entry[], pull: Pull): string[] {
  if (!pull.mergedAt) return [];
  // Develop branch names are fixed (`develop/fix-N`): a PR merged on the same
  // branch before this unit's dispatch belongs to an earlier session, unless
  // the plan explicitly recorded it (PR #14205 review, P1).
  const starts = rows.map(e => Date.parse(e.timeline?.started ?? '')).filter(Number.isFinite);
  const recorded = rows.some(e => e.pr === pull.number);
  if (!recorded && starts.length === rows.length && Date.parse(pull.mergedAt) < Math.min(...starts)) return [];
  return rows.filter(e => e.status !== 'mergeada' || e.pr !== pull.number ||
    e.timeline?.merged !== pull.mergedAt || !e.timeline?.started || !e.fleet_review?.trim())
    .map(e => `${planEntryKey(e)}: PR #${pull.number} mergeada sem registro completo`);
}
/** Status em que `pr` aponta uma PR ainda aberta, não um merge: o `check-pr-terminal-state.ts` precisa do número. */
const OPEN_PR_STATUSES: ReadonlySet<string> = new Set(['retida-para-editor', 'draft-ci-vermelho']);
/** `pr` gravada sem merge só passa se a PR está OPEN e toda entrada que a cita está retida, em draft (#17302)
 * ou em `pr-em-voo` com qualquer `orphan_action` (#17438: o validador do plano exige `pr` em todas). */
export function isExpectedOpenPr(rows: Entry[], pull: Pull): boolean {
  const citing = rows.filter(e => e.pr === pull.number);
  return !pull.mergedAt && pull.state === 'OPEN' && citing.length > 0 &&
    citing.every(e => OPEN_PR_STATUSES.has(e.status ?? '') || isPrEmVoo(e));
}
export function recordMerge(rows: Entry[], pull: Pull, review: string): void {
  if (!pull.mergedAt || !rows.length) throw new Error('PR não mergeada ou unidade não registrada no dispatch');
  if (review !== 'done' && !/^skipped: \S.*$/.test(review)) throw new Error('Passe --fleet-review done ou skipped: motivo');
  if (rows.some(e => !e.timeline?.started)) throw new Error('timeline.started ausente; recuperar horário real do dispatch');
  for (const row of rows) {
    row.status = 'mergeada'; row.pr = pull.number; row.fleet_review = review;
    row.timeline = { ...row.timeline, merged: pull.mergedAt };
  }
}
function gh(args: string[]): unknown {
  return JSON.parse(execFileSync('gh', args, { encoding: 'utf8', timeout: 30000 }));
}
function readPlan(path: string): Plan {
  // #14813: desfaz a reversão do sync antes de ler (sombra local).
  reconcilePlanWithLocalShadow(path);
  return JSON.parse(readFileSync(path, 'utf8')) as Plan;
}
function savePlan(path: string, plan: Plan): void {
  const tmp = `${path}.${process.pid}.tmp`;
  const raw = JSON.stringify(plan, null, 2) + '\n';
  writeFileSync(tmp, raw);
  renameSync(tmp, path);
  notePlanWrite(path, raw);
}
/**
 * Read-modify-write with the read right before the write (#14584). The `gh`
 * queries and the usage-estimate subprocess can take minutes, and the
 * coordinator edits the same plan.json meanwhile: saving a copy read at the
 * start silently drops those edits. Every write goes through here and applies
 * only this command's fields to a fresh read.
 */
export function updatePlan(path: string, mutate: (plan: Plan) => void): void {
  const fresh = readPlan(path);
  mutate(fresh);
  savePlan(path, fresh);
}
/**
 * Wave checkpoint: written BEFORE the estimate, so a caller timeout does not
 * lose it (#16586). A lost estimate is recovered by the next checkpoint, whose
 * delta is measured from the last recorded total. The read-modify-write
 * touches only `wave_checkpoints[wave]` of a fresh read (#14584).
 */
export function recordWaveEnd(path: string, wave: string, runEstimate: () => unknown, at: () => string = () => new Date().toISOString()): void {
  const stamp = at();
  updatePlan(path, fresh => {
    fresh.wave_checkpoints = { ...(fresh.wave_checkpoints as Record<string, string> ?? {}), [wave]: stamp };
  });
  console.log(`plan-record-merge: checkpoint da onda ${wave} gravado; estimando tokens (lê o transcript da sessão)...`);
  runEstimate();
}
function unitGroups(rows: Entry[]): Map<string, Entry[]> {
  const groups = new Map<string, Entry[]>();
  for (const row of rows) {
    const repo = planEntryRef(row)?.repo;
    if (!row.branch || !repo) continue;
    const key = `${repo}|${row.branch}`;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  return groups;
}
function main(): void {
  const { values, positional } = parseArgs(process.argv.slice(2));
  if (!values.plan) throw new Error('Passe --plan caminho');
  // #15121: relativo resolve contra o checkout principal, não contra o worktree do cwd.
  const path = resolveAgainstMainCheckout(values.plan);
  const action = positional[0] ?? 'merge';
  if (action === 'dispatch') {
    const at = new Date().toISOString();
    updatePlan(path, plan => recordDispatch(plan, (values.issues ?? '').split(',').filter(Boolean), values.branch, values.wave, at));
  } else {
    // Snapshot for validation only, never written back (#14584).
    const plan = readPlan(path);
    const rows = entries(plan);
    const groups = unitGroups(rows);
    if (action === 'check' || action === 'wave-end') {
      const findings: string[] = [];
      console.log(`plan-record-merge: conferindo ${groups.size} unidade(s) no GitHub...`);
      for (const [key, unit] of groups) {
        const [repo, branch] = key.split('|');
        const pulls = gh(['pr', 'list', '-R', repo, '--head', branch, '--state', 'merged', '--json', 'number,headRefName,mergedAt', '--limit', '100']) as Pull[];
        // Merge trains close original PRs without merging their branches. Verify
        // the explicitly recorded train PR too, scoped to this repo.
        for (const pr of new Set(unit.map(e => e.pr).filter((n): n is number => typeof n === 'number'))) {
          if (!pulls.some(p => p.number === pr)) {
            const pull = gh(['pr', 'view', String(pr), '-R', repo, '--json', 'number,headRefName,mergedAt,state']) as Pull;
            if (isExpectedOpenPr(unit, pull)) continue;
            if (!pull.mergedAt) throw new Error(`PR #${pr} registrada como mergeada, mas não mergeou`);
            pulls.push(pull);
          }
        }
        for (const pull of pulls) findings.push(...mergeFindings(unit, pull));
      }
      if (findings.length) throw new Error(findings.join('\n'));
      if (action === 'check') {
        const checkpoints = (plan.wave_checkpoints ?? {}) as Record<string, string>;
        for (const wave of new Set(rows.map(e => e.wave).filter((w): w is string => !!w))) {
          const unit = rows.filter(e => e.wave === wave);
          if (unit.every(isTerminalUnit) && !checkpoints[wave]) {
            throw new Error(`Onda ${wave} concluída sem checkpoint: execute wave-end --wave ${wave}`);
          }
        }
      }
      if (action === 'wave-end') {
        if (!values.wave) throw new Error('Passe --wave id');
        const unit = rows.filter(e => e.wave === values.wave);
        if (!unit.length || !unit.every(isTerminalUnit)) {
          throw new Error('Onda ainda tem unidade em voo ou não existe');
        }
        const wave = values.wave;
        recordWaveEnd(path, wave, () => execFileSync(process.execPath, ['--import', 'tsx', resolve(import.meta.dirname, 'coordinator-usage-estimate.ts'),
          '--plan', path, '--agent', 'develop', '--phase', `onda ${wave}`], { stdio: 'inherit' }));
      }
      console.log('plan-record-merge: registros de merge completos');
      return;
    }
    if (action !== 'merge' || !/^\d+$/.test(values.pr ?? '')) throw new Error('Use dispatch, check ou merge --pr N');
    const repo = values.repo ?? 'vjpixel/diaria-studio';
    const pull = gh(['pr', 'view', values.pr, '-R', repo, '--json', 'number,headRefName,mergedAt']) as Pull;
    const key = `${repo}|${values.branch ?? pull.headRefName}`;
    updatePlan(path, fresh => recordMerge(unitGroups(entries(fresh)).get(key) ?? [], pull, values['fleet-review'] ?? ''));
  }
}
if (isMainModule(import.meta.url)) {
  try { main(); } catch (error) { console.error(`plan-record-merge: ${(error as Error).message}`); process.exitCode = 1; }
}
