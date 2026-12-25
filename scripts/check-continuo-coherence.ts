#!/usr/bin/env npx tsx
/**
 * scripts/check-continuo-coherence.ts (#6752)
 *
 * CLI do gate de coerência do `hermes-diaria-continuo` (§4, antes do
 * claim-issue) — ver `scripts/lib/continuo-coherence-gate.ts` pra lógica
 * pura/docs completas do POR QUÊ e do desenho. Este arquivo só coleta os 3
 * insumos via `gh`/`git`, trata falha de comando como resultado
 * INCONCLUSIVO (nunca "sem sinal, logo admite" — fail-closed, mesma
 * disciplina do `sensitive-path-guard.ts`), e imprime o veredito.
 *
 * Uso:
 *   npx tsx scripts/check-continuo-coherence.ts --issue 1234
 *   npx tsx scripts/check-continuo-coherence.ts --issue 1234 --recent-hours 72
 *
 * Exit codes:
 *   0 = admit      (baixa coerência medida — pode reivindicar)
 *   1 = reject      (≥1 sinal de alta coerência, ou PR aberta já cobrindo a
 *       issue, #14473 — NÃO reivindicar este tick)
 *   2 = error       (gh/git falhou, issue inexistente, JSON malformado —
 *       inconclusivo; o chamador trata como reject, nunca como admit)
 *   3 = uso inválido (--issue ausente/não-numérico)
 *   4 = resume (#16972): há branch `continuo/fix-N-*` enviada ao origin que
 *       nunca teve PR — retomar essa branch, não reimplementar
 *
 * @see scripts/lib/continuo-coherence-gate.ts
 * @see hermes/skills/hermes-diaria-continuo/SKILL.md (§4, passo 1)
 */

import { spawnSync } from "node:child_process";
import { isMainModule, parseArgs } from "./lib/cli-args.ts";
import {
  coveringOpenPrsForIssue,
  evaluateContinuoCoherence,
  type CoherenceGateResult,
  type CoveringOpenPr,
} from "./lib/continuo-coherence-gate.ts";
import type { OpenPrInfo } from "./lib/issue-open-pr-check.ts";

const DEFAULT_RECENT_HOURS = 48;

interface GateOutcome {
  readonly verdict: "admit" | "reject" | "error" | "resume";
  readonly result?: CoherenceGateResult;
  readonly reason?: string;
}

function run(cmd: string, args: string[], cwd: string): { ok: boolean; stdout: string; error?: string } {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", timeout: 30_000, maxBuffer: 16 * 1024 * 1024 });
  if (r.error) return { ok: false, stdout: "", error: `${cmd} não pôde ser executado: ${r.error.message}` };
  if (r.status !== 0) {
    const stderr = (r.stderr ?? "").toString().trim();
    return { ok: false, stdout: "", error: `${cmd} ${args[0]} saiu com status ${r.status}${stderr ? `: ${stderr}` : ""}` };
  }
  return { ok: true, stdout: r.stdout ?? "" };
}

/** Busca título/corpo da issue. */
function fetchIssue(issueNumber: number, cwd: string): { ok: boolean; title?: string; body?: string; error?: string } {
  const r = run("gh", ["issue", "view", String(issueNumber), "--json", "title,body"], cwd);
  if (!r.ok) return { ok: false, error: r.error };
  try {
    const parsed = JSON.parse(r.stdout) as { title?: string; body?: string };
    return { ok: true, title: parsed.title ?? "", body: parsed.body ?? "" };
  } catch (e) {
    return { ok: false, error: `JSON malformado de gh issue view: ${(e as Error).message}` };
  }
}

/** Campos de `gh pr list` que este CLI pede: `files` para o overlap e o
 *  shape de `OpenPrInfo` para a cobertura da issue (#14473), numa chamada só. */
const PR_LIST_FIELDS = "files,number,title,body,headRefName,author,updatedAt,isDraft,labels,isCrossRepository";

type PrListRow = Partial<OpenPrInfo> & { files?: Array<{ path?: string }> };

/** Paths tocados por qualquer PR aberta agora (qualquer branch) e as PRs
 *  abertas que já cobrem a issue (#14473). Exportado para teste. */
export function parseOpenPrList(
  stdout: string,
  issueNumber: number,
): { ok: true; files: string[]; covering: CoveringOpenPr[] } | { ok: false; error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch (e) {
    return { ok: false, error: `JSON malformado de gh pr list: ${(e as Error).message}` };
  }
  // Fail-closed: payload que não é lista não vira "nenhuma PR aberta".
  if (!Array.isArray(parsed)) return { ok: false, error: "gh pr list não devolveu uma lista" };
  // #16481: PR de fork não entra no overlap nem na cobertura.
  const rows = (parsed as PrListRow[]).filter((pr) => pr.isCrossRepository !== true);
  const files = rows.flatMap((pr) => (pr.files ?? []).map((f) => f.path).filter((p): p is string => !!p));
  const prs: OpenPrInfo[] = rows
    .filter((pr) => typeof pr.number === "number")
    .map((pr) => ({
      number: pr.number as number,
      title: pr.title ?? "",
      body: pr.body ?? "",
      headRefName: pr.headRefName ?? "",
      author: pr.author ?? null,
      updatedAt: pr.updatedAt ?? "",
      isDraft: pr.isDraft,
      labels: pr.labels,
      isCrossRepository: pr.isCrossRepository,
    }));
  return { ok: true, files, covering: coveringOpenPrsForIssue(issueNumber, prs) };
}

function fetchActivePrs(
  cwd: string,
  issueNumber: number,
): { ok: true; files: string[]; covering: CoveringOpenPr[] } | { ok: false; error: string } {
  const r = run("gh", ["pr", "list", "--state", "open", "--json", PR_LIST_FIELDS, "--limit", "200"], cwd);
  if (!r.ok) return { ok: false, error: r.error ?? "gh pr list falhou" };
  return parseOpenPrList(r.stdout, issueNumber);
}

/** Paths tocados por commits de master dentro da janela recente. RAW — com
 *  repetição (1 entrada por commit que toca o path), NUNCA deduplicado:
 *  `evaluateContinuoCoherence` usa a frequência pra distinguir arquivo
 *  esporadicamente tocado (sinal real, #6699) de playbook em iteração
 *  ativa tocado o tempo todo (`HOT_FILE_TOUCH_THRESHOLD`, review da PR
 *  #6848). Dá `git fetch` ANTES do `git log` — sem isso, `origin/master`
 *  local pode estar desatualizado e o comando ainda assim sai `status 0`
 *  (sucesso silencioso com dado obsoleto, quebrando o fail-closed que o
 *  resto deste arquivo garante — achado da review da PR #6848, P2/P3
 *  confiança alta). Falha do fetch é fail-closed aqui (`ok: false`), igual
 *  a qualquer outro comando deste CLI — diferente do `sync-code.ts`
 *  chamado no início do tick pela skill, que é fail-soft de propósito. */
function fetchRecentMasterFiles(cwd: string, recentHours: number): { ok: boolean; files?: string[]; error?: string } {
  // #9911: não nomear a variável `fetch` — o guard de process.exit+fetch
  // (scripts/lib/process-exit-fetch-scan.ts) a leria como o fetch global.
  // Aqui não há rede via fetch (só `git fetch` em subprocesso), então o
  // process.exit do entry point síncrono abaixo não corre o risco do 127.
  const gitFetch = run("git", ["fetch", "origin", "master", "--quiet"], cwd);
  if (!gitFetch.ok) return { ok: false, error: gitFetch.error };

  const r = run("git", ["log", `--since=${recentHours} hours ago`, "origin/master", "--name-only", "--pretty=format:"], cwd);
  if (!r.ok) return { ok: false, error: r.error };
  const files = r.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  return { ok: true, files };
}

type Runner = typeof run;

/** #16972: branches `continuo/fix-N[-slug]` no origin que nunca tiveram PR (em
 *  qualquer estado — branch de PR mergeada por squash continua no remoto e não
 *  conta). PR de fork com o mesmo nome de branch não conta (#16481). */
export function findOrphanContinuoBranches(
  issueNumber: number,
  cwd: string,
  runner: Runner = run,
): { ok: true; branches: string[] } | { ok: false; error: string } {
  const prefix = `refs/heads/continuo/fix-${issueNumber}`;
  const ls = runner("git", ["ls-remote", "--heads", "origin", prefix, `${prefix}-*`], cwd);
  if (!ls.ok) return { ok: false, error: ls.error ?? "git ls-remote falhou" };
  const ownBranch = new RegExp(`^continuo/fix-${issueNumber}(-|$)`);
  const remote = ls.stdout
    .split("\n")
    .map((l) => (l.split("\t")[1] ?? "").trim().replace(/^refs\/heads\//, ""))
    .filter((b) => ownBranch.test(b));
  const branches: string[] = [];
  for (const branch of remote) {
    const r = runner("gh", ["pr", "list", "--head", branch, "--state", "all", "--json", "isCrossRepository"], cwd);
    if (!r.ok) return { ok: false, error: r.error ?? "gh pr list --head falhou" };
    let prs: unknown;
    try {
      prs = JSON.parse(r.stdout);
    } catch (e) {
      return { ok: false, error: `JSON malformado de gh pr list --head: ${(e as Error).message}` };
    }
    if (!Array.isArray(prs)) return { ok: false, error: "gh pr list --head não devolveu uma lista" };
    if (!(prs as Array<{ isCrossRepository?: boolean }>).some((p) => p.isCrossRepository !== true)) branches.push(branch);
  }
  return { ok: true, branches };
}

export function checkContinuoCoherence(issueNumber: number, cwd: string, recentHours: number): GateOutcome {
  const issue = fetchIssue(issueNumber, cwd);
  if (!issue.ok) return { verdict: "error", reason: issue.error };

  const active = fetchActivePrs(cwd, issueNumber);
  if (!active.ok) return { verdict: "error", reason: active.error };

  // #16972: trabalho já enviado sem PR vem antes dos sinais de coerência — a
  // implementação existe. Com PR aberta cobrindo a issue, vale o reject (#14473).
  if (active.covering.length === 0) {
    const orphan = findOrphanContinuoBranches(issueNumber, cwd);
    if (!orphan.ok) return { verdict: "error", reason: orphan.error };
    if (orphan.branches.length > 0) {
      return { verdict: "resume", reason: `branch enviada sem PR: ${orphan.branches.join(", ")}` };
    }
  }

  const recent = fetchRecentMasterFiles(cwd, recentHours);
  if (!recent.ok) return { verdict: "error", reason: recent.error };

  const result = evaluateContinuoCoherence({
    issueTitle: issue.title ?? "",
    issueBody: issue.body ?? "",
    activeFiles: active.files,
    recentMasterFiles: recent.files ?? [],
    coveringOpenPrs: active.covering,
  });

  return { verdict: result.admit ? "admit" : "reject", result };
}

const EXIT_CODES: Record<GateOutcome["verdict"], number> = { admit: 0, reject: 1, error: 2, resume: 4 };

if (isMainModule(import.meta.url)) {
  const { values } = parseArgs(process.argv.slice(2));
  const issueRaw = values.issue;
  const issueNumber = issueRaw ? Number(issueRaw) : NaN;
  if (!issueRaw || !Number.isInteger(issueNumber) || issueNumber <= 0) {
    console.error("[check-continuo-coherence] uso: --issue N [--recent-hours 48]");
    process.exit(3);
  }
  const recentHoursRaw = values["recent-hours"];
  const recentHours =
    recentHoursRaw && Number.isFinite(Number(recentHoursRaw)) && Number(recentHoursRaw) > 0
      ? Number(recentHoursRaw)
      : DEFAULT_RECENT_HOURS;

  const outcome = checkContinuoCoherence(issueNumber, process.cwd(), recentHours);
  const prefix = `[check-continuo-coherence] issue #${issueNumber}: verdict=${outcome.verdict}`;

  if (outcome.verdict === "error") {
    console.error(`${prefix} — ${outcome.reason} (inconclusivo trata-se como reject)`);
  } else if (outcome.verdict === "resume") {
    console.error(`${prefix} — ${outcome.reason} (retomar a branch, não reimplementar)`);
  } else if (outcome.verdict === "reject") {
    console.error(`${prefix} — ${outcome.result?.reasons.join(" | ")}`);
  } else {
    console.log(`${prefix} — nenhum sinal de alta coerência`);
  }

  process.exit(EXIT_CODES[outcome.verdict]);
}
