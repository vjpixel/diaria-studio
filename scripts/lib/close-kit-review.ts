/**
 * Fechamento do review do e-mail de teste do Kit (#17795): une o laudo dos
 * lints com o retorno do `review-test-email`, filtra falso-positivo e decide o
 * `review_status`. Chamado por `record-kit-review.ts --agent-return`.
 *
 * O agente lê conteúdo externo: ele só acrescenta achado. Rebaixar exige
 * confirmação no `intentional-errors.jsonl`.
 */

import { existsSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { filterAgentIssues, mergeReviewIssues, type FetchFn } from "./agent-issue-validator.ts";
import {
  intentionalErrorsForEdition,
  loadIntentionalErrors,
  normalizeDestaque,
  type IntentionalError,
} from "./intentional-errors.ts";
import { isKitReviewReason, type KitReviewReason, type KitReviewStatus, type ReviewedIssue } from "./kit-review-record.ts";
import { readFreshLintReport } from "./test-email-lint-report.ts";

export interface ReviewDecision {
  status: KitReviewStatus;
  reason?: KitReviewReason;
  issues: string[];
  info: string[];
  dropped: ReviewedIssue[];
  downgraded: ReviewedIssue[];
  downgradeRefused: ReviewedIssue[];
}

/** Categorias rebaixáveis e os `error_type` do gabarito que as confirmam. */
const DOWNGRADABLE: Record<string, string[]> = {
  version_inconsistency: ["version_inconsistency"],
  semantic_drift: ["numeric", "factual"],
};

/** `true` só se o gabarito da edição confirma a linha (categoria e destaque). @pure */
export function isDowngradeConfirmed(issue: string, edition: string, errors: IntentionalError[]): boolean {
  const m = /^email:(version_inconsistency|semantic_drift): (?:DESTAQUE |D)?([1-3])\b/i.exec(issue);
  if (!m) return false;
  const types = DOWNGRADABLE[m[1].toLowerCase()];
  return intentionalErrorsForEdition(errors, edition).some(
    (e) =>
      e.is_feature === true &&
      types.includes(e.error_type) &&
      e.destaque !== undefined &&
      normalizeDestaque(e.destaque) === m[2],
  );
}

interface AgentReturn {
  status?: unknown;
  reason?: unknown;
  issues: string[];
  downgraded: ReviewedIssue[];
}

/**
 * Retorno do agente; `null` quando o arquivo não é um retorno legível com
 * `issues[]`. Aceita uma cerca de código única em volta do JSON.
 */
function readAgentReturn(path: string): AgentReturn | null {
  try {
    const text = readFileSync(path, "utf8").trim();
    const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/.exec(text);
    const raw = JSON.parse(fenced ? fenced[1] : text) as Record<string, unknown>;
    const issues = raw.issues;
    if (!Array.isArray(issues) || issues.some((i) => typeof i !== "string")) return null;
    const downgraded = Array.isArray(raw.downgraded)
      ? raw.downgraded.flatMap((d) => {
          const issue = (d as { issue?: unknown })?.issue;
          const reason = (d as { reason?: unknown })?.reason;
          return typeof issue === "string" ? [{ issue, reason: typeof reason === "string" ? reason : "sem motivo" }] : [];
        })
      : [];
    return { status: raw.status, reason: raw.reason, issues: issues as string[], downgraded };
  } catch {
    return null;
  }
}

export async function decideKitReview(opts: {
  editionDir: string;
  emailFile: string;
  agentReturnFile: string;
  intentionalErrorsPath: string;
  fetchFn?: FetchFn;
}): Promise<ReviewDecision> {
  const editionDir = resolve(opts.editionDir);
  const edition = basename(editionDir);
  const report = readFreshLintReport(editionDir, opts.emailFile);
  const agent = readAgentReturn(opts.agentReturnFile);

  const errors = loadIntentionalErrors(opts.intentionalErrorsPath);
  const downgraded: ReviewedIssue[] = [];
  const downgradeRefused: ReviewedIssue[] = [];
  for (const d of agent?.downgraded ?? []) {
    (isDowngradeConfirmed(d.issue, edition, errors) ? downgraded : downgradeRefused).push(d);
  }
  // Linha recusada volta a valer mesmo que o agente a tenha omitido.
  const merged = mergeReviewIssues(
    report?.issues ?? [],
    [...(agent?.issues ?? []), ...downgradeRefused.map((d) => d.issue)],
    downgraded,
  );
  if (!report) merged.push("lint_failed: laudo: ausente, ilegível ou de outro e-mail");
  if (!agent) merged.push("lint_failed: review-test-email: retorno ausente, ilegível ou sem issues[]");
  else if (agent.status !== "checked" && !(agent.status === "inconclusive" && isKitReviewReason(agent.reason))) {
    merged.push("lint_failed: review-test-email: retorno com status ou reason inválido");
  }

  // `lint_failed` não passa pelo filtro: nenhuma heurística de FP o descarta.
  const lintFailed = merged.filter((i) => i.startsWith("lint_failed:"));
  const htmlPath = resolve(editionDir, "_internal", "newsletter-final.html");
  const html = existsSync(htmlPath) ? readFileSync(htmlPath, "utf8") : "";
  // O 2º GET só vale para URL que o lint tirou do e-mail: linha escrita só pelo
  // agente fica como achado, sem requisição.
  const fromReport = new Set(report?.issues ?? []);
  const rest = merged.filter((i) => !i.startsWith("lint_failed:"));
  const linted = await filterAgentIssues(rest.filter((i) => fromReport.has(i)), html, edition, opts.fetchFn ?? fetch, new Map());
  const agentOnly = await filterAgentIssues(rest.filter((i) => !fromReport.has(i)), html, edition);
  const filtered = {
    kept: [...linted.kept, ...agentOnly.kept],
    info: [...linted.info, ...agentOnly.info],
    dropped: [...linted.dropped, ...agentOnly.dropped],
  };
  const issues = [...filtered.kept, ...lintFailed];
  const base = { issues, info: filtered.info, dropped: filtered.dropped, downgraded, downgradeRefused };

  if (report && report.status !== "ran") {
    return { ...base, status: "inconclusive", reason: report.status === "truncated_fetch" ? "truncated_fetch" : "lint_failed" };
  }
  if (agent && agent.status !== "checked") {
    return { ...base, status: "inconclusive", reason: isKitReviewReason(agent.reason) ? agent.reason : "lint_failed" };
  }
  if (lintFailed.length > 0) return { ...base, status: "inconclusive", reason: "lint_failed" };
  return { ...base, status: filtered.kept.length > 0 ? "issues_unfixable" : "ok" };
}
