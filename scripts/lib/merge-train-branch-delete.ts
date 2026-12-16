/**
 * scripts/lib/merge-train-branch-delete.ts (#15729)
 *
 * O trem de merge (#6300) fecha a PR original de cada unidade do lote como
 * "incluída no PR-trem". O merge nunca usa `--delete-branch`, então a branch
 * da unidade ficava no remoto para sempre (~780 delas em 15/12/2026). Aqui
 * mora a deleção da branch da unidade, isolada e com o executor injetado
 * (`TrainRunner`), para testar sem `gh`/git reais.
 *
 * Também exporta o marcador do comentário que o trem posta na PR original:
 * `scripts/cleanup-merged-branches.ts` o reconhece nas PRs antigas, fechadas
 * sem merge, para tratá-las como candidatas à limpeza.
 */
import type { TrainRunner } from "./merge-train-live.ts";

/**
 * Texto fixo do comentário de fechamento da unidade. Fonte única: o trem o
 * grava (`trainClosedComment`) e a limpeza o reconhece (`isTrainClosedComment`).
 * O sufixo `(#6300)` é o que as PRs antigas já carregam.
 */
export const TRAIN_CLOSED_MARKER = "Mergeado via trem de merge (#6300)";

export function trainClosedComment(trainPrNumber: number, commitTitle: string): string {
  return `${TRAIN_CLOSED_MARKER} — PR-trem #${trainPrNumber}, commit squash \`${commitTitle}\`.`;
}

/**
 * O comentário é o do fechamento por lote do trem? O repo é público: qualquer
 * conta comenta, então a marca só vale (a) no INÍCIO do corpo (após trim) e
 * (b) de um autor da lista `allowedAuthors` (a conta que roda o trem). Sem
 * autor conhecido ou lista vazia, nunca vale (fail-closed).
 */
export function isTrainClosedComment(body: string, author: string | undefined, allowedAuthors: readonly string[]): boolean {
  if (!author || allowedAuthors.length === 0) return false;
  if (!allowedAuthors.some((a) => a.toLowerCase() === author.toLowerCase())) return false;
  return body.trim().startsWith(TRAIN_CLOSED_MARKER);
}

/** Número do PR-trem citado no comentário de fechamento ("PR-trem #N"). */
export function parseTrainPrNumber(body: string): number | undefined {
  const m = /PR-trem #(\d+)/.exec(body);
  return m ? Number(m[1]) : undefined;
}

/**
 * O commit `unitSha` já está contido em `containerSha` (ancestral ou igual)?
 * Pela API de compare do GitHub (não precisa do objeto local). `ok: false`
 * com `reason` quando não deu para verificar: o chamador MANTÉM a branch.
 */
export function isShaContainedViaCompare(
  runner: Pick<TrainRunner, "exec">,
  unitSha: string,
  containerSha: string,
): { ok: boolean; reason?: string } {
  const res = runner.exec("gh", ["api", `repos/{owner}/{repo}/compare/${unitSha}...${containerSha}`]);
  if (!res.ok) return { ok: false, reason: `compare ${unitSha.slice(0, 12)}...${containerSha.slice(0, 12)} falhou: ${res.stderr.trim() || "sem saída"}` };
  let status = "";
  try {
    const parsed = JSON.parse(res.stdout) as { status?: unknown };
    status = typeof parsed.status === "string" ? parsed.status : "";
  } catch {
    return { ok: false, reason: `compare ${unitSha.slice(0, 12)}...${containerSha.slice(0, 12)}: JSON malformado` };
  }
  if (status === "ahead" || status === "identical") return { ok: true };
  return { ok: false, reason: `commit ${unitSha.slice(0, 12)} não é ancestral de ${containerSha.slice(0, 12)} (compare: ${status || "vazio"})` };
}

/** Branches que nenhuma limpeza apaga, em qualquer fluxo. */
export const NEVER_DELETE_BRANCHES: readonly string[] = ["master", "main", "gh-pages", "develop", "HEAD"];

export function isNeverDeleteBranch(branch: string, extra: readonly string[] = []): boolean {
  const b = branch.trim();
  if (!b) return true;
  return NEVER_DELETE_BRANCHES.includes(b) || extra.includes(b);
}

export interface TrainBranchDeleteResult {
  deleted: boolean;
  /** Preenchido quando NÃO apagou: o motivo (nunca silencioso). */
  reason?: string;
}

/**
 * Apaga do remoto a branch da PR original de uma unidade depois que o trem a
 * fechou como incluída no lote. Best-effort e fail-closed para o lado seguro
 * (na dúvida, NÃO apaga): qualquer leitura falha, PR ainda não fechada, PR de
 * fork, branch protegida, outra PR aberta usando o mesmo nome, ou a branch ter
 * andado depois do fechamento (commit novo que o squash não levou) resulta em
 * `deleted: false` com o motivo. A deleção usa `--force-with-lease` com o SHA
 * lido da PR, então um push concorrente na branch faz o git recusar.
 *
 * O lease sozinho NÃO basta: ele usa o `headRefOid` lido NA HORA do fechamento,
 * e um push entre a integração e o `gh pr close` passaria no lease e apagaria
 * commit que nunca entrou no master. Por isso `integratedSha` (o SHA que o
 * trem de fato integrou, `FETCH_HEAD`) é OBRIGATÓRIO e tem de ser igual ao
 * `headRefOid`; e, com `trainHeadSha`, o commit tem de ser ancestral do head
 * do PR-trem (compare da API). Sem `integratedSha`, preserva.
 *
 * Nunca lança nem derruba o trem: o merge já aconteceu quando isto roda.
 */
export function deleteTrainUnitBranch(
  runner: TrainRunner,
  prNumber: number,
  opts: { protectedBranches?: readonly string[]; integratedSha?: string; trainHeadSha?: string } = {},
): TrainBranchDeleteResult {
  try {
    return deleteTrainUnitBranchUnsafe(runner, prNumber, opts);
  } catch (e) {
    // Executor que lança (gh ausente, rede, fake de teste): fail-closed, branch preservada.
    return { deleted: false, reason: `PR #${prNumber}: exceção ao apagar a branch (${e instanceof Error ? e.message : String(e)}), branch preservada` };
  }
}

function deleteTrainUnitBranchUnsafe(
  runner: TrainRunner,
  prNumber: number,
  opts: { protectedBranches?: readonly string[]; integratedSha?: string; trainHeadSha?: string } = {},
): TrainBranchDeleteResult {
  const view = runner.exec("gh", ["pr", "view", String(prNumber), "--json", "headRefName,headRefOid,state,isCrossRepository"]);
  if (!view.ok) return { deleted: false, reason: `gh pr view falhou pro PR #${prNumber}: ${view.stderr.trim() || "sem saída"}` };
  let info: { headRefName?: unknown; headRefOid?: unknown; state?: unknown; isCrossRepository?: unknown };
  try {
    info = JSON.parse(view.stdout) as typeof info;
  } catch (e) {
    return { deleted: false, reason: `PR #${prNumber}: JSON malformado de gh pr view (${(e as Error).message})` };
  }
  const branch = typeof info.headRefName === "string" ? info.headRefName : "";
  const sha = typeof info.headRefOid === "string" ? info.headRefOid : "";
  if (info.state !== "CLOSED") return { deleted: false, reason: `PR #${prNumber} não está CLOSED (estado ${String(info.state)}), branch preservada` };
  if (info.isCrossRepository !== false) return { deleted: false, reason: `PR #${prNumber} vem de fork ou o campo não veio, branch preservada` };
  if (!/^[0-9a-f]{40}$/.test(sha)) return { deleted: false, reason: `PR #${prNumber}: headRefOid ilegível, branch preservada` };
  if (isNeverDeleteBranch(branch, opts.protectedBranches ?? [])) return { deleted: false, reason: `branch "${branch}" é protegida/padrão, preservada` };
  if (!opts.integratedSha || !/^[0-9a-f]{40}$/.test(opts.integratedSha)) {
    return { deleted: false, reason: `PR #${prNumber}: SHA integrado pelo trem desconhecido, branch "${branch}" preservada` };
  }
  if (opts.integratedSha !== sha) {
    return { deleted: false, reason: `PR #${prNumber}: a branch andou depois da integração (integrado ${opts.integratedSha.slice(0, 12)}, atual ${sha.slice(0, 12)}), branch "${branch}" preservada` };
  }
  if (opts.trainHeadSha) {
    const anc = isShaContainedViaCompare(runner, sha, opts.trainHeadSha);
    if (!anc.ok) return { deleted: false, reason: `PR #${prNumber}: ${anc.reason}, branch "${branch}" preservada` };
  }

  const open = runner.exec("gh", ["pr", "list", "--head", branch, "--state", "open", "--json", "number", "--limit", "1"]);
  if (!open.ok) return { deleted: false, reason: `não consegui conferir PR aberta em "${branch}": ${open.stderr.trim() || "sem saída"}` };
  let openList: unknown;
  try {
    openList = JSON.parse(open.stdout || "[]");
  } catch {
    return { deleted: false, reason: `JSON malformado ao conferir PR aberta em "${branch}"` };
  }
  if (!Array.isArray(openList) || openList.length > 0) return { deleted: false, reason: `outra PR aberta usa a branch "${branch}", preservada` };

  const del = runner.exec("git", ["push", `--force-with-lease=refs/heads/${branch}:${sha}`, "origin", `:refs/heads/${branch}`]);
  if (!del.ok) {
    // Branch já inexistente (ex.: apagada pelo delete_branch_on_merge) é sucesso silencioso.
    if (/remote ref does not exist|unable to delete .* remote ref does not exist/i.test(del.stderr)) {
      return { deleted: false, reason: `branch "${branch}" já não existe no remoto` };
    }
    return { deleted: false, reason: `git push --delete de "${branch}" falhou: ${del.stderr.trim() || "sem saída"}` };
  }
  return { deleted: true };
}
