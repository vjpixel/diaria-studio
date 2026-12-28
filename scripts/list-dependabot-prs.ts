#!/usr/bin/env npx tsx
/**
 * scripts/list-dependabot-prs.ts (#17368)
 *
 * PRs abertas do Dependabot com idade, estado da CI e a ação da rodada
 * overnight. Só lê o GitHub.
 *
 * Regra: prazo de 48 h. Verde: review independente e merge. Vermelha: consertar
 * ou fechar com o motivo em comentário. Versão maior fechada sem merge ganha
 * entrada em `ignore` no `.github/dependabot.yml`, com a condição para voltar;
 * sem ela o bot reabre a mesma PR.
 *
 * Uso: npx tsx scripts/list-dependabot-prs.ts [--json]
 * Exit 0 = leu (com ou sem PR). Exit 1 = a leitura falhou (nunca é "nenhuma PR").
 */
import { applyCliAction, hasFlag, isMainModule, type CliSpec } from "./lib/cli-args.ts";
import { evaluatePrChecksGate, type PrChecksGateVerdict } from "./lib/pr-checks-gate.ts";
import { evaluatePrMergeBlock } from "./lib/pr-retido-para-editor.ts";
import { BOT_MAX_AGE_HOURS } from "./lib/pr-queue-metrics.ts";
import { spawnGhSync } from "./lib/shared/gh-run.ts";

const CLI_SPEC: CliSpec = { script: "scripts/list-dependabot-prs.ts", booleans: ["json"] };

export interface DependabotPr {
  number: number;
  title: string;
  body: string | null;
  createdAt: string;
  isCrossRepository: boolean;
  author: { login?: string } | null;
  labels: unknown;
  mergeable: string | null;
  statusCheckRollup: unknown;
}

export interface DependabotPrPlan {
  number: number;
  title: string;
  ageHours: number;
  overdue: boolean;
  ci: PrChecksGateVerdict;
  failingChecks: string[];
  action: string;
}

/** `bump X from 1.2.3 to 2.0.0`; grupo não traz versão no título e só leva minor/patch. */
export function isMajorBump(title: string): boolean {
  const m = /\bfrom v?(\d+)\S* to v?(\d+)/.exec(title);
  return m !== null && m[1] !== m[2];
}

function actionFor(pr: DependabotPr, ci: PrChecksGateVerdict): string {
  const block = evaluatePrMergeBlock(pr);
  if (block.retido !== false) return `não mergear: ${block.reason}`;
  const major = isMajorBump(pr.title)
    ? " (versão maior: se fechar sem merge, entrada em `ignore` no .github/dependabot.yml com a condição para voltar)"
    : "";
  if (pr.mergeable === "CONFLICTING" || ci === "blocked_by_conflict") return `conflito: comentar "@dependabot rebase"${major}`;
  if (ci === "pass") return `review independente e merge${major}`;
  if (ci === "fail") return `consertar ou fechar com o motivo${major}`;
  if (ci === "pending") return `aguardar a CI e reavaliar${major}`;
  return `CI ilegível: ler a PR à mão${major}`;
}

/** Pura: mais antiga primeiro. */
export function planDependabotPrs(prs: readonly DependabotPr[], now: number): DependabotPrPlan[] {
  return prs
    .map((pr) => {
      const age = (now - Date.parse(pr.createdAt)) / 3_600_000;
      const { verdict, failingChecks } = evaluatePrChecksGate(pr.statusCheckRollup, { mergeable: pr.mergeable });
      return {
        number: pr.number,
        title: pr.title,
        ageHours: Math.floor(age),
        overdue: age > BOT_MAX_AGE_HOURS,
        ci: verdict,
        failingChecks,
        action: actionFor(pr, verdict),
      };
    })
    .sort((a, b) => b.ageHours - a.ageHours);
}

export function formatDependabotPlan(plan: readonly DependabotPrPlan[]): string {
  if (plan.length === 0) return "Dependabot: nenhuma PR aberta.";
  const overdue = plan.filter((p) => p.overdue).length;
  return [
    `Dependabot: ${plan.length} PRs abertas, ${overdue} além do prazo de ${BOT_MAX_AGE_HOURS} h.`,
    ...plan.map(
      (p) =>
        `#${p.number} ${p.ageHours} h${p.overdue ? " PRAZO ESTOURADO" : ""} | CI ${p.ci}` +
        `${p.failingChecks.length ? ` (${p.failingChecks.join(", ")})` : ""} | ${p.action} | ${p.title}`,
    ),
  ].join("\n");
}

if (isMainModule(import.meta.url)) {
  const argv = process.argv.slice(2);
  const cliExit = applyCliAction(argv, CLI_SPEC);
  if (cliExit !== null) process.exit(cliExit);
  try {
    const r = spawnGhSync(
      [
        "pr", "list", "--state", "open", "--author", "app/dependabot", "--limit", "100", "--json",
        "number,title,body,createdAt,isCrossRepository,author,labels,mergeable,statusCheckRollup",
      ],
      process.cwd(),
      60_000,
    );
    if (r.status !== 0) throw new Error(`gh pr list saiu ${r.status}: ${r.stderr.trim().slice(0, 300)}`);
    const plan = planDependabotPrs(JSON.parse(r.stdout) as DependabotPr[], Date.now());
    console.log(hasFlag(argv, "json") ? JSON.stringify(plan) : formatDependabotPlan(plan));
  } catch (e) {
    console.error(`[list-dependabot-prs] ${(e as Error).message}`);
    process.exitCode = 1;
  }
}
