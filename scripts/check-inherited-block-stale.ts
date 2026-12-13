#!/usr/bin/env npx tsx
/**
 * check-inherited-block-stale.ts (#15380)
 *
 * CLI fina sobre `isInheritedBlockStale` (`scripts/lib/stale-inherited-block.ts`):
 * antes de aceitar uma classificação de bloqueio herdada de plano/rodada
 * anterior (`not-this-week`, `bloqueio-externo`, `requer-sessao-local`,
 * `ambigua`...), relê a thread da issue pelo REST (`read-issue-thread.ts`,
 * #13285) e responde se houve comentário de autor confiável DEPOIS da data da
 * classificação herdada. Caso 261212c: #11237 pulada herdando `not-this-week`
 * com a thread mostrando a issue destravada em 11/12 — a label ainda estava
 * lá, então o pré-filtro de label do #5586 não pegava.
 *
 * Uso:
 *   npx tsx scripts/check-inherited-block-stale.ts --issue N|owner/repo#N --since ISO|AAAA-MM-DD
 *   npx tsx scripts/check-inherited-block-stale.ts --plan data/overnight/{AAMMDD}/plan.json [--since ISO]
 *
 * `--plan` confere todas as entradas `status: pulada` do plano herdado. A data
 * da classificação é `--since` quando passado, senão o `started_at` do plano
 * (limite inferior conservador: comentário entre o início da rodada e a
 * classificação também conta como novo, erro na direção de reclassificar).
 * `--since AAAA-MM-DD` vale como 00:00 BRT daquele dia (mesma direção: um
 * comentário do próprio dia conta como posterior).
 *
 * Saída: JSON no stdout (`{ verdict, results[] }`, uma linha por issue).
 * Exit (o pior veredito manda):
 *   0 = herança válida (nenhum comentário confiável posterior; issue fechada
 *       também sai 0 com `closed`, não há o que herdar);
 *   1 = stale em pelo menos uma issue: reclassificar do zero;
 *   2 = uso inválido;
 *   3 = não verificável (falha de leitura, repo fora de `issue_repos`,
 *       identidade ilegível, plano ilegível). NUNCA tratar como válido.
 */
import { readFileSync } from "node:fs";
import { isMainModule, parseArgs } from "./lib/cli-args.ts";
import { isInheritedBlockStale } from "./lib/stale-inherited-block.ts";
import { isClaimLifecycleComment } from "./lib/github-claim-marker.ts";
import { isTrustedCommentAuthor } from "./lib/trusted-comment-author.ts";
import { formatIssueRef, loadIssueRepos, parseIssueRef, type IssueRef } from "./lib/issue-repos.ts";
import { normalizeIssues, type IssuesBearing } from "./lib/plan-issues-normalize.ts";
import { planEntryRef } from "./lib/plan-issue-ref.ts";
import { readIssueThread, type IssueThread } from "./read-issue-thread.ts";

export type Verdict = "valid" | "closed" | "stale" | "unverifiable";

export interface CheckResult {
  issue: string;
  verdict: Verdict;
  since: string | null;
  /** Comentários confiáveis posteriores a `since` (só datas + autor). */
  newer_comments?: { author: string; createdAt: string }[];
  motivo?: string | null;
  error?: string;
}

export type ThreadReader = (ref: IssueRef) => { thread: IssueThread } | { error: string };

/** Normaliza `--since`: ISO com hora passa direto; `AAAA-MM-DD` vira 00:00 BRT. `null` se ilegível. */
export function normalizeSince(input: string | null | undefined): string | null {
  if (typeof input !== "string" || input.trim() === "") return null;
  const s = input.trim();
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(s);
  // Hora sem fuso seria lida no fuso da máquina (#15429): exige Z ou ±hh:mm.
  if (!dateOnly && !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)) return null;
  const iso = dateOnly ? `${s}T00:00:00-03:00` : s;
  return Number.isNaN(Date.parse(iso)) ? null : iso;
}

/**
 * Comentário de classificação da própria rodada (route-issue / bloqueio-execucao):
 * não é atividade nova na thread (#15429). `decisao-editor` NÃO entra: é decisão humana.
 */
export function isOwnClassificationComment(body: string | undefined): boolean {
  return /^\s*<!-- (?:route-issue:|bloqueio-execucao:)/.test(body ?? "");
}

/**
 * Marcadores que as rodadas gravam sozinhas como comentário, com a mesma conta
 * OWNER do editor (#15511): agenda (`aguardando-ate`) e os relatórios do
 * contínuo sobre PR travada/escalada/revisada. Nenhum deles destrava a issue.
 * O ciclo de claim (`diaria-claim`/`diaria-claim-release`) vem de
 * `isClaimLifecycleComment`, fonte única com quem grava o marcador.
 */
const AUTOMATED_MARKER_RE = /^\s*<!--\s*(?:aguardando-ate:|continuo-escalate:|continuo-stuck:|continuo-review:)/;

/** Comentário automático das rodadas: classificação, claim, agenda ou relatório de PR (#15429, #15511). */
export function isAutomatedRoundComment(body: string | undefined): boolean {
  return isOwnClassificationComment(body) || isClaimLifecycleComment(body) || AUTOMATED_MARKER_RE.test(body ?? "");
}

/** Decide uma issue já com a thread lida. Pura. */
export function decide(issue: string, since: string | null, fullThread: IssueThread): CheckResult {
  const thread = { ...fullThread, comments: fullThread.comments.filter((c) => !isAutomatedRoundComment(c.body)) };
  if (thread.state.toLowerCase() === "closed") return { issue, verdict: "closed", since };
  const stale = isInheritedBlockStale(since, thread.comments);
  if (!stale) return { issue, verdict: "valid", since };
  // Sem `since` legível o helper já devolve stale (fail-safe) e lista tudo.
  const newer = thread.comments
    .filter((c) => isTrustedCommentAuthor({ author_association: c.authorAssociation }))
    .filter((c) => since === null || isInheritedBlockStale(since, [c]))
    .map((c) => ({ author: c.author, createdAt: c.createdAt }));
  return { issue, verdict: "stale", since, newer_comments: newer };
}

/** Confere uma ref. Repo fora da allowlist ou falha de leitura → `unverifiable`. */
export function checkRef(
  ref: IssueRef,
  since: string | null,
  read: ThreadReader,
  allowedRepos: readonly string[],
): CheckResult {
  const issue = formatIssueRef(ref);
  if (!allowedRepos.includes(ref.repo)) {
    return { issue, verdict: "unverifiable", since, error: "repo fora de issue_repos" };
  }
  const res = read(ref);
  if ("error" in res) return { issue, verdict: "unverifiable", since, error: res.error };
  return decide(issue, since, res.thread);
}

/** Confere todas as `pulada` de um plano (shape overnight ou develop). */
export function checkPlan(
  plan: unknown,
  sinceOverride: string | null,
  read: ThreadReader,
  allowedRepos: readonly string[],
): CheckResult[] {
  const p = plan as IssuesBearing<Record<string, unknown>> & { started_at?: unknown };
  const since = sinceOverride ?? normalizeSince(typeof p?.started_at === "string" ? p.started_at : null);
  const issuesField = (p as { issues?: unknown } | null)?.issues;
  const shapeOk =
    p !== null && typeof p === "object" && !Array.isArray(p) && issuesField !== null && typeof issuesField === "object";
  if (!shapeOk) {
    return [{ issue: "plano", verdict: "unverifiable", since, error: "plano com formato inesperado (esperado objeto com `issues` array/objeto)" }];
  }
  const out: CheckResult[] = [];
  normalizeIssues<Record<string, unknown>>(p).forEach((entry, index) => {
    if (entry?.status !== "pulada") return;
    const motivo = typeof entry.motivo === "string" ? entry.motivo : null;
    const ref = planEntryRef(entry);
    if (!ref) {
      out.push({ issue: `entrada[${index}]`, verdict: "unverifiable", since, motivo, error: "identidade ilegível" });
      return;
    }
    out.push({ ...checkRef(ref, since, read, allowedRepos), motivo });
  });
  return out;
}

/** O pior veredito manda: stale > unverifiable > valid/closed. */
export function overallExit(results: readonly CheckResult[]): 0 | 1 | 3 {
  if (results.some((r) => r.verdict === "stale")) return 1;
  if (results.some((r) => r.verdict === "unverifiable")) return 3;
  return 0;
}

const VERDICT_OF_EXIT = { 0: "valid", 1: "stale", 3: "unverifiable" } as const;

export interface RunIo {
  read: ThreadReader;
  allowedRepos: readonly string[];
  readFile: (path: string) => string;
}

/** Corpo da CLI, injetável. Devolve exit code e o JSON (ou a mensagem de uso). */
export function runCli(argv: string[], io: RunIo): { code: 0 | 1 | 2 | 3; stdout: string; stderr: string } {
  const usage =
    "uso: npx tsx scripts/check-inherited-block-stale.ts --issue N|owner/repo#N --since ISO|AAAA-MM-DD\n" +
    "     npx tsx scripts/check-inherited-block-stale.ts --plan plan.json [--since ISO|AAAA-MM-DD]";
  const { values, flags } = parseArgs(argv);
  for (const f of ["since", "issue", "plan"]) {
    if (flags.has(f)) return { code: 2, stdout: "", stderr: `--${f} exige valor\n${usage}` };
  }
  const sinceRaw = values.since;
  const since = sinceRaw === undefined ? null : normalizeSince(sinceRaw);
  if (sinceRaw !== undefined && since === null) return { code: 2, stdout: "", stderr: `--since ilegível: ${sinceRaw}\n${usage}` };
  if ((values.issue === undefined) === (values.plan === undefined)) return { code: 2, stdout: "", stderr: usage };

  let results: CheckResult[];
  if (values.issue !== undefined) {
    if (since === null) return { code: 2, stdout: "", stderr: `--issue exige --since\n${usage}` };
    const ref = parseIssueRef(values.issue);
    if (!ref) return { code: 2, stdout: "", stderr: `--issue ilegível: ${values.issue}\n${usage}` };
    results = [checkRef(ref, since, io.read, io.allowedRepos)];
  } else {
    let plan: unknown;
    try {
      plan = JSON.parse(io.readFile(values.plan));
    } catch (e) {
      const r: CheckResult = { issue: values.plan, verdict: "unverifiable", since, error: `plano ilegível: ${(e as Error).message}` };
      return { code: 3, stdout: JSON.stringify({ verdict: "unverifiable", results: [r] }, null, 2) + "\n", stderr: "" };
    }
    results = checkPlan(plan, since, io.read, io.allowedRepos);
  }
  const code = overallExit(results);
  const body: Record<string, unknown> = { verdict: VERDICT_OF_EXIT[code] };
  if (values.plan !== undefined) body.pulada_count = results.filter((r) => r.issue !== "plano").length;
  body.results = results;
  return { code, stdout: JSON.stringify(body, null, 2) + "\n", stderr: "" };
}

if (isMainModule(import.meta.url)) {
  const res = runCli(process.argv.slice(2), {
    read: (ref) => readIssueThread(ref.number, { repo: ref.repo }),
    allowedRepos: loadIssueRepos(process.cwd()),
    readFile: (p) => readFileSync(p, "utf8"),
  });
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr + "\n");
  process.exitCode = res.code;
}
