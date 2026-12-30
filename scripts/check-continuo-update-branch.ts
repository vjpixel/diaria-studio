#!/usr/bin/env npx tsx
/**
 * check-continuo-update-branch.ts (#17974)
 *
 * `npx tsx scripts/check-continuo-update-branch.ts --pr N [--repo owner/name]`
 *
 * Lógica e critérios em `scripts/lib/continuo-update-branch-guard.ts`. Imprime
 * a decisão em JSON. Exit 0: pode atualizar. Exit 1: PR segura (trem ou claim
 * alheia). Exit 3: consulta falhou, não atualizar.
 */
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainModule, parseArgs } from "./lib/cli-args.ts";
import { spawnGhSync } from "./lib/shared/gh-run.ts";
import { resolveRepoRoot } from "./lib/session-registry.ts";
import { DEFAULT_ISSUE_REPO, ISSUE_REPOS_CONFIG_ROOT, resolvePrTargetRepo } from "./lib/issue-repos.ts";
import {
  checkContinuoUpdateBranch,
  registryDeps,
  type GhList,
  type UpdateBranchDecision,
  type UpdateBranchPr,
} from "./lib/continuo-update-branch-guard.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const ghList: GhList = (path, jq) => {
  const r = spawnGhSync(["api", path, "--paginate", "--jq", jq], ROOT, 30_000);
  if (r.status !== 0) throw new Error(`gh api falhou: ${r.stderr.trim().slice(0, 200)}`);
  return r.stdout.split("\n").filter((l) => l.trim() !== "").map((l) => JSON.parse(l) as unknown);
};

/** Consulta completa para uma PR já lida. */
export function guardUpdateBranch(pr: UpdateBranchPr, repo: string = DEFAULT_ISSUE_REPO): UpdateBranchDecision {
  return checkContinuoUpdateBranch(pr, repo, {
    ghList,
    ...registryDeps(resolveRepoRoot(ISSUE_REPOS_CONFIG_ROOT)),
  });
}

function main(): number {
  const { values, flags } = parseArgs(process.argv.slice(2));
  const number = Number(values.pr);
  if (!Number.isInteger(number) || number <= 0) throw new Error("uso: --pr N [--repo owner/name]");
  const target = resolvePrTargetRepo(values, flags, ISSUE_REPOS_CONFIG_ROOT);
  if ("error" in target) throw new Error(target.error);
  const repo = target.repo ?? DEFAULT_ISSUE_REPO;
  const r = spawnGhSync(["api", `repos/${repo}/pulls/${number}`], ROOT, 30_000);
  if (r.status !== 0) throw new Error(`leitura da PR falhou: ${r.stderr.trim().slice(0, 200)}`);
  const raw = JSON.parse(r.stdout) as { title?: unknown; body?: unknown; head?: { ref?: unknown } };
  if (typeof raw.title !== "string" || typeof raw.head?.ref !== "string") throw new Error("payload de PR inesperado");
  const decision = guardUpdateBranch(
    { number, title: raw.title, body: typeof raw.body === "string" ? raw.body : "", headRefName: raw.head.ref },
    repo,
  );
  console.log(JSON.stringify(decision));
  if (decision.allow) return 0;
  return decision.cause === "query-error" ? 3 : 1;
}

if (isMainModule(import.meta.url)) {
  try {
    process.exitCode = main();
  } catch (e) {
    console.error(String(e));
    process.exitCode = 3;
  }
}
