/** #11372: claims efetivas protegem também o merge, inclusive de PR órfã. */
import { checkSessionsScanHealth, isIssueClaimedByOther } from "./session-registry.ts";
import { extractClosingIssueNumbers } from "./continuo-superseded-check.ts";
import { DEFAULT_ISSUE_REPO } from "./issue-repos.ts";
import {
  collectContinuoClaims,
  continuoOwnerSessions,
  foreignClaim,
  registryDeps,
  updateBranchIssues,
  type GhList,
} from "./continuo-update-branch-guard.ts";

export function checkPrSessionClaims(
  repoRoot: string, body: unknown, sessionId: string,
  repo = DEFAULT_ISSUE_REPO, now = Date.now(),
): { ok: boolean; reason: string } {
  if (typeof body !== "string") return { ok: false, reason: "corpo da PR ilegível" };
  const health = checkSessionsScanHealth(repoRoot);
  if (!health.ok) return { ok: false, reason: `registry ilegível: ${health.error}` };
  for (const n of extractClosingIssueNumbers(body)) {
    const owner = isIssueClaimedByOther(repoRoot, { repo, number: n }, sessionId, now);
    if (owner) return {
      ok: false,
      reason: `${repo}#${n} reivindicada pela sessão ${owner.sessionId} (${owner.kind}/${owner.machineTag})`,
    };
  }
  return { ok: true, reason: "nenhuma issue reivindicada por outra sessão" };
}

/** O review tem identidade própria só para o lock. A exclusão de claims
 * vem da sessão que criou a PR, persistida pelo tick no corpo dela.
 * PRs antigas/sem identidade não recebem nenhuma exclusão implícita.
 *
 * Só o merge gate da contínua usa esta função. Além de `Closes`, ela confere as
 * issues de `REFS`, título e branch (#17983) e o marcador `diaria-claim` do
 * GitHub (#17994); nesses, claim de `kind=continuo` não segura e falha de
 * leitura segura o merge. `checkPrSessionClaims` (coordenadora de rodada e trem) segue só
 * com `Closes`: ali uma `REFS` de contexto não pode travar o merge. */
export function checkContinuoPrSessionClaims(
  repoRoot: () => string,
  pr: { title?: unknown; body?: unknown; headRefName?: unknown },
  /** Repo da PR; `null` = ilegível. */
  repo: string | null = DEFAULT_ISSUE_REPO,
  now = Date.now(),
  /** #16481: PR do próprio repo e de autor confiável. Sem isso o marcador do corpo não vale. */
  authorTrusted: boolean,
  ghList: GhList,
): { ok: boolean; reason: string } {
  try {
    const { title, body, headRefName } = pr;
    if (repo === null) return { ok: false, reason: "repo da PR ilegível" };
    const owners = authorTrusted && typeof body === "string" ? continuoOwnerSessions(body) : [];
    if (owners.length > 1) return { ok: false, reason: "identidade da sessão dona da PR ambígua" };
    const owner = owners[0] ?? "";
    const root = repoRoot();
    const closing = checkPrSessionClaims(root, body, owner, repo, now);
    if (!closing.ok) return closing;
    if (typeof body !== "string" || typeof title !== "string" || typeof headRefName !== "string") {
      return { ok: false, reason: "título ou branch da PR ilegível" };
    }
    const { claims, errors } = collectContinuoClaims(
      updateBranchIssues({ title, body, headRefName }), repo, { ghList, ...registryDeps(root, now) }, owner, now,
    );
    const held = foreignClaim(claims, owner);
    if (held) return { ok: false, reason: `${repo}#${held.issue} reivindicada pela sessão ${held.sessionId} (${held.kind})` };
    if (errors.length > 0) return { ok: false, reason: `claims não conferidas: ${errors.join("; ")}` };
    return closing;
  } catch (e) {
    return { ok: false, reason: `erro ao consultar claims: ${e instanceof Error ? e.message : String(e)}` };
  }
}
