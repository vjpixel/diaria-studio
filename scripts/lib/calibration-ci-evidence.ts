/**
 * calibration-ci-evidence.ts (#17975): a CI do GitHub como evidência de teste
 * de uma calibração já mergeada, pra `check-calibration-regression.ts` não
 * repetir a suíte local.
 *
 * Qual commit: o squash que entrou em `master`. PR solo → `mergeCommit` dela.
 * Em qualquer caminho, o commit só vale se já está na `master` do remoto:
 * `--commit` é SHA livre (#18016) e PR `MERGED` pode ter outra base (#18109).
 * PR que foi num trem (#6300) → a original fica CLOSED e o squash é o commit
 * `trem(#6300): … — #a, #b` de `master` que a cita.
 *
 * Qual CI: runs do workflow `ci.yml` (a suíte) com `head_sha` = esse commit
 * (push no master). Sem conclusão ali, vale a run do HEAD da PR que gerou o
 * squash, só se a árvore do HEAD for idêntica à do squash (mesmo conteúdo
 * testado). Consultar `ci.yml`, e não o check `test`, é de propósito: em PR só
 * de docs o `test` é publicado por `ci-docs-only.yml`, que não roda teste, e
 * `**\/*.md` (prompt de agent incluso) cai nesse caso.
 */
import { spawnSync } from "node:child_process";
import { evaluatePrChecksGate, keepLatestPerName, type PrCheckNode } from "./pr-checks-gate.ts";

export type GhOutcome = { status: number | null; stdout: string; stderr?: string; error?: Error };
export type GhRunner = (args: string[]) => GhOutcome;

/** `red` = a suíte reprovou; `unavailable` = sem evidência (nunca conta como verde). */
export interface CiEvidence {
  state: "green" | "red" | "unavailable";
  reason: string;
}

export type CalibrationTarget = { pr: number } | { commit: string };

export function defaultGhRunner(cwd: string): GhRunner {
  return (args) => spawnSync("gh", args, { cwd, encoding: "utf8", timeout: 60_000, maxBuffer: 20 * 1024 * 1024 });
}

const MAX_MASTER_PAGES = 5;
const RED_CONCLUSIONS = new Set(["FAILURE", "TIMED_OUT", "STARTUP_FAILURE"]);

/** Lança com o motivo legível; `checkCiEvidence` converte em `unavailable`. */
function ghText(gh: GhRunner, args: string[]): string {
  const r = gh(args);
  if (r.error || r.status !== 0) {
    const why = r.error?.message ?? ((r.stderr ?? "").trim() || `exit ${r.status}`);
    throw new Error(`gh ${args.slice(0, 2).join(" ")} falhou: ${why}`);
  }
  return r.stdout;
}

function ghJson<T>(gh: GhRunner, args: string[]): T {
  return JSON.parse(ghText(gh, args)) as T;
}

function commitInfo(gh: GhRunner, ref: string): { sha: string; tree: string } {
  const c = ghJson<{ sha?: unknown; tree?: unknown }>(gh, ["api", `repos/{owner}/{repo}/commits/${ref}`, "--jq", "{sha: .sha, tree: .commit.tree.sha}"]);
  if (typeof c.sha !== "string" || typeof c.tree !== "string") throw new Error(`resposta sem sha/tree para o commit ${ref}`);
  return { sha: c.sha, tree: c.tree };
}

/** Subject do squash do trem lista as PRs depois do travessão (`buildTrainMergeCommitTitle`). */
function findTrainCommit(gh: GhRunner, pr: number): string | null {
  const cites = new RegExp(`^trem\\(#6300\\):.*—.*#${pr}(?!\\d)`);
  for (let page = 1; page <= MAX_MASTER_PAGES; page++) {
    const out = ghText(gh, ["api", `repos/{owner}/{repo}/commits?sha=master&per_page=100&page=${page}`, "--jq", '.[] | .sha + " " + (.commit.message | split("\\n")[0])']);
    const lines = out.split("\n").filter(Boolean);
    if (lines.length === 0) break;
    for (const line of lines) {
      const space = line.indexOf(" ");
      if (cites.test(line.slice(space + 1))) return line.slice(0, space);
    }
  }
  return null;
}

function resolveSha(gh: GhRunner, target: CalibrationTarget): string {
  if ("commit" in target) return target.commit;
  const view = ghJson<{ state?: string; mergeCommit?: { oid?: string } | null }>(gh, ["pr", "view", String(target.pr), "--json", "state,mergeCommit"]);
  if (view.state === "MERGED" && view.mergeCommit?.oid) return view.mergeCommit.oid;
  if (view.state === "CLOSED") {
    const sha = findTrainCommit(gh, target.pr);
    if (sha) return sha;
    throw new Error(`PR #${target.pr} fechada e nenhum squash de trem a cita nos últimos ${MAX_MASTER_PAGES * 100} commits de master`);
  }
  throw new Error(`PR #${target.pr} não está mergeada (state ${view.state ?? "desconhecido"})`);
}

/**
 * Na comparação `sha...master` (REST "compare two commits"), `ahead` ou
 * `identical` = `master` contém o commit; `behind` e `diverged` = não contém.
 * Consulta o remoto: a `master` local pode estar atrasada.
 */
function isInMaster(gh: GhRunner, sha: string): boolean {
  const status = ghText(gh, ["api", `repos/{owner}/{repo}/compare/${sha}...master?per_page=1`, "--jq", ".status"]).trim();
  if (status === "ahead" || status === "identical") return true;
  if (status === "behind" || status === "diverged") return false;
  throw new Error(`comparação de ${sha.slice(0, 9)} com master sem status conhecido: ${status || "(vazio)"}`);
}

/** Veredito das runs de `ci.yml` de um commit, pela mesma lógica do gate de merge. */
function ciRunsEvidence(gh: GhRunner, sha: string): CiEvidence {
  const short = sha.slice(0, 9);
  const runs = ghJson<unknown>(gh, ["api", `repos/{owner}/{repo}/actions/workflows/ci.yml/runs?head_sha=${sha}&per_page=100`, "--jq", ".workflow_runs"]);
  if (!Array.isArray(runs)) return { state: "unavailable", reason: `resposta sem workflow_runs para ${short}` };
  if (runs.length === 0) return { state: "unavailable", reason: `sem run de ci.yml para ${short}` };
  const nodes: PrCheckNode[] = runs.map((r: { name?: string; status?: string; conclusion?: string | null; run_started_at?: string }) => ({
    name: r.name,
    status: r.status?.toUpperCase(),
    conclusion: r.conclusion?.toUpperCase() ?? null,
    startedAt: r.run_started_at,
  }));
  const gate = evaluatePrChecksGate(nodes);
  const latest = keepLatestPerName(nodes);
  // O gate aceita SKIPPED/NEUTRAL; aqui só SUCCESS prova que a suíte rodou.
  if (gate.verdict === "pass" && latest.every((n) => n.conclusion === "SUCCESS")) return { state: "green", reason: `CI verde em ${short}` };
  if (latest.some((n) => n.status === "COMPLETED" && RED_CONCLUSIONS.has(n.conclusion ?? ""))) return { state: "red", reason: `CI vermelha em ${short}` };
  if (gate.verdict === "pending") return { state: "unavailable", reason: `CI pendente em ${short}` };
  const seen = latest.map((n) => n.conclusion ?? n.status ?? "?").join(", ");
  return { state: "unavailable", reason: `CI sem conclusão de sucesso nem de falha em ${short} (${seen})` };
}

export function checkCiEvidence(target: CalibrationTarget, gh: GhRunner): CiEvidence {
  try {
    const squash = commitInfo(gh, resolveSha(gh, target));
    // #18109: vale também para `--pr`, porque PR empilhada é `MERGED` em base que não é master.
    if (!isInMaster(gh, squash.sha)) {
      return { state: "unavailable", reason: `o commit ${squash.sha.slice(0, 9)} não está em master` };
    }
    const direct = ciRunsEvidence(gh, squash.sha);
    if (direct.state !== "unavailable") return direct;

    const pulls = ghJson<Array<{ number: number; merged_at: string | null; merge_commit_sha: string | null; head: { sha: string } }>>(gh, ["api", `repos/{owner}/{repo}/commits/${squash.sha}/pulls`]);
    const pull = pulls.find((p) => p.merged_at && p.merge_commit_sha === squash.sha);
    if (!pull) return { state: "unavailable", reason: `${direct.reason}; nenhuma PR mergeada gerou esse commit` };
    if (commitInfo(gh, pull.head.sha).tree !== squash.tree) {
      return { state: "unavailable", reason: `${direct.reason}; a árvore do HEAD da PR #${pull.number} difere da do squash` };
    }
    const fromPr = ciRunsEvidence(gh, pull.head.sha);
    return { state: fromPr.state, reason: `${direct.reason}; HEAD da PR #${pull.number} (mesma árvore do squash): ${fromPr.reason}` };
  } catch (e) {
    return { state: "unavailable", reason: `CI não consultada: ${(e as Error).message}` };
  }
}
