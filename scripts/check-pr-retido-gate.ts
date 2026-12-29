#!/usr/bin/env npx tsx
/**
 * check-pr-retido-gate.ts (#10278)
 *
 * CLI da condição 3 do gate determinístico de merge do `/diaria-overnight`
 * (Fase 0 passo 2b — pickup de PR `continuo/*` — e Fase 1 passo 3): a PR
 * está retida para o editor? Também recusa PR de fork ou de autor sem vínculo
 * (#16734). Lógica pura em `scripts/lib/pr-retido-para-editor.ts`; este
 * arquivo só faz 1 chamada `gh pr view` e imprime o veredito como JSON.
 *
 * O portão de merge do `continuo-pr-review.sh` já lê o mesmo sinal por
 * dentro de `scripts/check-continuo-merge-gate.ts` — este CLI existe para o
 * coordenador do overnight, que mergeia por `gh pr merge` direto (não passa
 * por aquele script).
 *
 * Uso:
 *   npx tsx scripts/check-pr-retido-gate.ts --pr 10221
 *   npx tsx scripts/check-pr-retido-gate.ts --pr 23 --issue vjpixel/diaria-design#21   (#10618: repo do PR derivado da issue)
 *   npx tsx scripts/check-pr-retido-gate.ts --pr 23 --repo vjpixel/diaria-design
 *
 * Exit codes (todo valor != 0 significa "NÃO mergear"):
 *   0 = livre    (origem confiável, sem label `retido-para-editor`, sem marcador no corpo e,
 *                 se muda prosa de hub, com fact-check aprovado, #17072)
 *   1 = retido   (label, marcador, fork, autor sem vínculo — merge só com decisão do editor —
 *                 ou prosa de hub sem fact-check aprovado)
 *   3 = error    (gh falhou, JSON malformado, labels ilegíveis, uso inválido
 *                 ou exceção não-tratada — fail-closed, nunca "livre")
 *
 * @see scripts/lib/pr-retido-para-editor.ts
 */

import { spawnSync } from "node:child_process";
import { isMainModule, parseArgs, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { checkHubProsePr, type GhExec } from "./lib/hub-prose-gate.ts";
import { evaluatePrMergeBlock } from "./lib/pr-retido-para-editor.ts";
import { ISSUE_REPOS_CONFIG_ROOT, prLabelInRepo, resolvePrTargetRepo } from "./lib/issue-repos.ts";
refuseDryRunEntrypoint(import.meta.url, "check-pr-retido-gate.ts"); // #17821

const ghExec: GhExec = (args) => {
  const r = spawnSync("gh", args, { encoding: "utf8", timeout: 30_000 });
  return { ok: !r.error && r.status === 0, stdout: r.stdout ?? "", stderr: r.error?.message ?? r.stderr ?? "" };
};

function run(): number {
  const { values, flags } = parseArgs(process.argv.slice(2));
  const prRaw = values.pr;
  const prNumber = prRaw ? Number(prRaw) : NaN;
  if (!prRaw || !Number.isInteger(prNumber) || prNumber <= 0) {
    console.error("[check-pr-retido-gate] uso: --pr N [--repo owner/name | --issue N|owner/repo#N]");
    return 3;
  }
  // #10618 (fatia 4): PR de outro repo da allowlist (`--repo vjpixel/diaria-design`,
  // ou derivado de `--issue owner/repo#N` — review J: o PR mora no repo da issue).
  const repoFlag = resolvePrTargetRepo(values, flags, ISSUE_REPOS_CONFIG_ROOT);
  if ("error" in repoFlag) {
    console.error(`[check-pr-retido-gate] ${repoFlag.error}`);
    return 3;
  }
  const repo = repoFlag.repo;
  const label = prLabelInRepo(prNumber, repo);

  const result = spawnSync("gh", ["pr", "view", String(prNumber), ...(repo ? ["-R", repo] : []), "--json", "labels,body,isCrossRepository,author"], {
    encoding: "utf8",
    timeout: 30_000,
  });
  if (result.error || result.status !== 0 || !result.stdout) {
    const why = result.error?.message ?? (result.stderr ?? "").toString().trim();
    console.error(
      `[check-pr-retido-gate] ${label}: gh falhou — ${why || (result.status === 0 ? "stdout vazio" : `status ${result.status}`)}`,
    );
    return 3;
  }

  let payload: { labels?: unknown; body?: unknown; isCrossRepository?: unknown; author?: unknown };
  try {
    payload = JSON.parse(result.stdout);
  } catch (e) {
    console.error(`[check-pr-retido-gate] ${label}: JSON malformado de gh — ${(e as Error).message}`);
    return 3;
  }

  const verdict = evaluatePrMergeBlock({
    labels: payload.labels,
    body: payload.body,
    isCrossRepository: payload.isCrossRepository,
    author: payload.author,
  });
  // #17072: PR do studio que muda prosa de hub também exige fact-check aprovado.
  let { retido, reason }: { retido: boolean | null; reason: string } = verdict;
  let avisos: string[] | undefined;
  if (retido === false && (!repo || repo === "vjpixel/diaria-studio")) {
    const hub = checkHubProsePr(ghExec, prNumber);
    avisos = hub.warnings;
    if (hub.blocked !== false) ({ blocked: retido, reason } = hub);
  }

  console.log(JSON.stringify({ pr: prNumber, ...(repo ? { repo } : {}), retido, reason, ...(avisos ? { avisos } : {}) }));
  if (avisos) console.error(`[check-pr-retido-gate] ${label}: AVISO (não bloqueia, #17126): ${avisos.join("; ")}`);
  if (retido === null) {
    console.error(`[check-pr-retido-gate] ${label}: ${reason}`);
    return 3;
  }
  if (retido) {
    console.error(`[check-pr-retido-gate] ${label}: ${reason}`);
    return 1;
  }
  return 0;
}

if (isMainModule(import.meta.url)) {
  let exitCode: number;
  try {
    exitCode = run();
  } catch (e) {
    console.error(`[check-pr-retido-gate] exceção não tratada: ${(e as Error)?.stack ?? String(e)}`);
    exitCode = 3;
  }
  process.exit(exitCode);
}
