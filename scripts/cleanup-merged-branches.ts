/**
 * scripts/cleanup-merged-branches.ts (#4706, estendido em #15729)
 *
 * Limpa as branches REMOTAS cuja PR já terminou. O merge do repo é SEMPRE
 * squash (#636): a branch mergeada nunca vira ancestral de `master`, então
 * `git merge-base --is-ancestor` dá falso para todas. A decisão é pelo ESTADO
 * DA PR da branch, nunca pelo grafo de commits.
 *
 * Cobertura (#15729): todos os prefixos que as rodadas e as sessões usam
 * (`overnight/`, `continuo/`, `develop/`, `fix/`, `site/`, `site-publish/`, `feat/`, `chore/`),
 * com UMA consulta paginada de PRs (`gh pr list --state all`), não uma
 * chamada `gh` por branch (eram ~3.000).
 *
 * O que é apagado (e só isso):
 *   - branch cuja PR (do próprio repo, não de fork) está MERGEADA e cujo tip
 *     remoto é exatamente o `headRefOid` dessa PR (commit novo depois do
 *     merge = trabalho não mergeado, preservado);
 *   - branch cuja PR foi FECHADA pelo trem de merge como incluída no lote
 *     (comentário com o marcador de `merge-train-branch-delete.ts`, gravado pela
 *     conta do trem e no INÍCIO do corpo; padrão: a conta autenticada no gh,
 *     ou `--train-author`), mesmo critério de tip, MAIS a prova de que esse tip
 *     é ancestral do head do PR-trem citado no comentário (compare da API). Sem
 *     a prova, a branch fica (categoria `train-unverified`). `--no-train-closed`
 *     desliga esta categoria.
 *
 * O que NUNCA é apagado: branch com PR aberta (mesmo reaproveitando o nome de
 * uma PR antiga mergeada), branch que é BASE de PR aberta (empilhada, #15816:
 * apagá-la por `git push :ref` fecha a PR dependente), `master`/`main`, a branch padrão e as protegidas
 * (consultadas no GitHub; sem a consulta, `--push` recusa). PR fechada SEM
 * merge e SEM a marca do trem, e branch sem PR, só entram no relatório com o
 * motivo (decisão do #4706: pode ser o único registro de um trabalho suspenso).
 *
 * Dry-run é o padrão. `--push` é o opt-in explícito. Contra a taxa do GitHub,
 * a deleção sai em lotes (`--batch-size`, padrão 20) com pausa entre eles
 * (`--pause-ms`, padrão 2000) e teto por execução (`--max-delete`, padrão
 * 500): rode de novo para o resto. Cada deleção usa `--force-with-lease` com o
 * SHA lido, então um push concorrente na branch faz o git recusar.
 *
 * Uso:
 *   npx tsx scripts/cleanup-merged-branches.ts [--push] [--root DIR]
 *     [--prefix overnight/,develop/,...] [--no-train-closed] [--train-author LOGIN[,LOGIN]]
 *     [--max-delete N] [--batch-size N] [--pause-ms N] [--pr-limit N]
 *     [--report-file CAMINHO.json] [--from-report CAMINHO.json] [--list N]
 *
 * Limpeza em massa (#15771): a 1ª execução grava `--report-file`; as seguintes usam
 * `--from-report` com o MESMO arquivo e pulam a classificação (gh pr list, comentários,
 * compare por branch). Só o `ls-remote` atual, as protegidas e as PRs abertas são relidos;
 * branch que sumiu é ignorada e a que andou ou ganhou PR aberta é mantida. Cada deleção
 * segue com lease no tip lido agora. Com o relatório velho demais para confiar (PR
 * reaberta, regra mudada), rode sem `--from-report` para gerar outro.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, applyCliAction, refuseDryRun, isMainModule } from "./lib/cli-args.ts";
import { isNeverDeleteBranch, isTrainClosedComment, parseTrainPrNumber, REMOTE_REF_GONE, STALE_INFO } from "./lib/merge-train-branch-delete.ts";

export const DEFAULT_PREFIXES = ["overnight/", "continuo/", "develop/", "fix/", "site/", "site-publish/", "feat/", "chore/"];
export const DEFAULT_MAX_DELETE = 500;
export const DEFAULT_BATCH_SIZE = 20;
export const DEFAULT_PAUSE_MS = 2000;
export const DEFAULT_PR_LIMIT = 30000;

export interface RemoteBranch {
  name: string;
  sha: string;
}

export interface PrRecord {
  number: number;
  state: "OPEN" | "MERGED" | "CLOSED";
  headRefName: string;
  headRefOid: string;
  /** Base da PR (#15816): uma branch que é base de PR ABERTA nunca é apagada. */
  baseRefName?: string;
  isCrossRepository?: boolean;
  /** PR fechada pelo trem de merge como incluída no lote (comentário com o marcador). */
  trainClosed?: boolean;
  /** Número do PR-trem citado no comentário-marcador (para a prova de ancestralidade). */
  trainPr?: number;
}

export type Category =
  | "merged"
  | "train-closed"
  | "train-unverified"
  | "open"
  | "base-of-open"
  | "protected"
  | "moved-after-pr"
  | "closed-unmerged"
  | "no-pr";

export interface Decision {
  branch: string;
  sha: string;
  action: "delete" | "keep";
  category: Category;
  reason: string;
}

/**
 * Parseia `git ls-remote --heads origin ...`: `<sha>\trefs/heads/<branch>` por
 * linha. Linhas vazias/malformadas e refs que não são heads são ignoradas.
 */
export function parseLsRemoteHeadsWithSha(output: string): RemoteBranch[] {
  const out: RemoteBranch[] = [];
  for (const rawLine of output.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const tabIdx = line.indexOf("\t");
    if (tabIdx === -1) continue;
    const ref = line.slice(tabIdx + 1).trim();
    if (!ref.startsWith("refs/heads/")) continue;
    out.push({ name: ref.slice("refs/heads/".length), sha: line.slice(0, tabIdx).trim() });
  }
  return out;
}

/** Só os nomes (compatível com o #4706). */
export function parseLsRemoteHeads(output: string): string[] {
  return parseLsRemoteHeadsWithSha(output).map((b) => b.name);
}

/**
 * Decide, branch a branch, apagar ou manter. Lógica PURA: o estado das PRs
 * entra por `prs` (uma consulta em lote), nunca por chamada por branch.
 * PRs de fork (`isCrossRepository`) não contam: um PR de fork cuja branch
 * tem o mesmo nome não diz nada sobre a branch do próprio repo.
 */
export function classifyBranches(
  branches: readonly RemoteBranch[],
  prs: readonly PrRecord[],
  opts: { protectedBranches?: readonly string[]; includeTrainClosed?: boolean } = {},
): Decision[] {
  const includeTrain = opts.includeTrainClosed !== false;
  const byHead = new Map<string, PrRecord[]>();
  for (const pr of prs) {
    // Fail-closed (#15729): fork OU campo ausente não conta como PR do repo.
    if (pr.isCrossRepository !== false) continue;
    const list = byHead.get(pr.headRefName);
    if (list) list.push(pr);
    else byHead.set(pr.headRefName, [pr]);
  }
  // #15816: base de PR ABERTA (empilhada). Vale para PR de qualquer origem (inclusive fork: a base
  // é branch deste repo). Apagar a base por `git push :ref` fecha a PR dependente, em vez de
  // redirecioná-la como o fluxo de merge faz.
  const openBases = new Map<string, number>();
  for (const pr of prs) {
    if (pr.state === "OPEN" && pr.baseRefName && !openBases.has(pr.baseRefName)) openBases.set(pr.baseRefName, pr.number);
  }
  return branches.map((b): Decision => {
    const base = { branch: b.name, sha: b.sha };
    if (isNeverDeleteBranch(b.name, opts.protectedBranches ?? [])) {
      return { ...base, action: "keep", category: "protected", reason: "branch protegida/padrão" };
    }
    const list = byHead.get(b.name) ?? [];
    const open = list.find((p) => p.state === "OPEN");
    if (open) return { ...base, action: "keep", category: "open", reason: `PR aberta #${open.number}` };
    const eligible = list.filter((p) => p.state === "MERGED" || (includeTrain && p.state === "CLOSED" && p.trainClosed));
    if (eligible.length > 0) {
      const match = eligible.find((p) => p.headRefOid === b.sha);
      if (match) {
        const dependent = openBases.get(b.name);
        if (dependent !== undefined) {
          return { ...base, action: "keep", category: "base-of-open", reason: `é base da PR aberta #${dependent} (empilhada)` };
        }
        return match.state === "MERGED"
          ? { ...base, action: "delete", category: "merged", reason: `PR #${match.number} mergeada` }
          : { ...base, action: "delete", category: "train-closed", reason: `PR #${match.number} fechada pelo trem como incluída no lote` };
      }
      return {
        ...base,
        action: "keep",
        category: "moved-after-pr",
        reason: `o tip ${b.sha.slice(0, 12)} não é o head de nenhuma PR mergeada/incluída (#${eligible.map((p) => p.number).join(", #")}): há commit novo`,
      };
    }
    const closed = list.filter((p) => p.state === "CLOSED");
    if (closed.length > 0) {
      return { ...base, action: "keep", category: "closed-unmerged", reason: `PR fechada sem merge (#${closed.map((p) => p.number).join(", #")}) e sem marca do trem` };
    }
    return { ...base, action: "keep", category: "no-pr", reason: "sem PR" };
  });
}

// ─── Consulta em lote (executor injetável) ───────────────────────────────

export interface GhRunner {
  /** `gh ...args` → stdout; lança em falha. */
  gh(args: string[]): string;
}

/**
 * Uma consulta paginada de TODAS as PRs (`--state all`) + uma das fechadas
 * sem merge com comentários (para achar a marca do trem). Lança se a lista
 * chegar no limite (possível truncamento: apagar com lista incompleta
 * mandaria branch de PR aberta para a categoria "sem PR").
 */
export function fetchPrRecords(
  runner: GhRunner,
  limit: number = DEFAULT_PR_LIMIT,
  trainAuthors: readonly string[] = [],
): PrRecord[] {
  const raw = JSON.parse(
    runner.gh(["pr", "list", "--state", "all", "--limit", String(limit), "--json", "number,state,headRefName,headRefOid,baseRefName,isCrossRepository"]),
  ) as PrRecord[];
  if (!Array.isArray(raw)) throw new Error("gh pr list --state all: payload inesperado");
  if (raw.length >= limit) throw new Error(`gh pr list devolveu ${raw.length} PRs, o limite (${limit}): lista possivelmente truncada, suba --pr-limit`);
  const closedRaw = JSON.parse(
    runner.gh(["pr", "list", "--state", "closed", "--limit", String(limit), "--json", "number,comments"]),
  ) as { number: number; comments?: { body?: string; author?: { login?: string } }[] }[];
  if (!Array.isArray(closedRaw)) throw new Error("gh pr list --state closed: payload inesperado");
  // Repo público: só vale comentário da conta do trem, com a marca no início.
  const train = new Map<number, number | undefined>();
  for (const c of closedRaw) {
    const hit = (c.comments ?? []).find(
      (cm) => typeof cm.body === "string" && isTrainClosedComment(cm.body, cm.author?.login, trainAuthors),
    );
    if (hit) train.set(c.number, parseTrainPrNumber(hit.body as string));
  }
  return raw.map((p) => ({ ...p, trainClosed: p.state === "CLOSED" && train.has(p.number), trainPr: train.get(p.number) }));
}

/** Login da conta autenticada no `gh` (a que roda o trem). Lança em falha. */
export function fetchCurrentLogin(runner: GhRunner): string {
  const login = runner.gh(["api", "user", "--jq", ".login"]).trim();
  if (!login) throw new Error("gh api user devolveu login vazio");
  return login;
}

/**
 * Prova de ancestralidade da categoria `train-closed` (#15729): o tip da branch
 * da unidade tem de estar contido no head do PR-trem citado no comentário
 * (compare da API) e o PR-trem tem de estar MERGEADO (`state === "MERGED"` e
 * `mergedAt`, na mesma consulta). O `headRefOid` da PR fechada pode ter andado entre a
 * integração e o `gh pr close`; sem esta prova, a branch pode ter commit que
 * nunca entrou no master. Qualquer dúvida (PR-trem ilegível, compare falhou,
 * não ancestral) MANTÉM a branch.
 */
export function verifyTrainClosedDecisions(
  decisions: readonly Decision[],
  prs: readonly PrRecord[],
  runner: GhRunner,
): Decision[] {
  const trainHeads = new Map<number, string | null>();
  const trainHeadOf = (n: number): string | null => {
    if (trainHeads.has(n)) return trainHeads.get(n) ?? null;
    let sha: string | null = null;
    try {
      const v = JSON.parse(runner.gh(["pr", "view", String(n), "--json", "headRefOid,state,mergedAt"])) as {
        headRefOid?: unknown;
        state?: unknown;
        mergedAt?: unknown;
      };
      // O PR-trem tem de estar MERGEADO: aberto ou fechado sem merge, o código
      // não está no master e a ancestralidade sozinha não prova nada.
      const merged = v.state === "MERGED" && typeof v.mergedAt === "string" && v.mergedAt !== "";
      if (merged && typeof v.headRefOid === "string" && /^[0-9a-f]{40}$/.test(v.headRefOid)) sha = v.headRefOid;
    } catch {
      sha = null;
    }
    trainHeads.set(n, sha);
    return sha;
  };
  const keep = (d: Decision, reason: string): Decision => ({ ...d, action: "keep", category: "train-unverified", reason });
  return decisions.map((d) => {
    if (d.action !== "delete" || d.category !== "train-closed") return d;
    const pr = prs.find((p) => p.headRefName === d.branch && p.state === "CLOSED" && p.trainClosed && p.headRefOid === d.sha);
    if (!pr?.trainPr) return keep(d, "comentário do trem sem número de PR-trem legível: ancestralidade não verificável");
    const head = trainHeadOf(pr.trainPr);
    if (!head) return keep(d, `PR-trem #${pr.trainPr} ilegível ou não mergeado (state/mergedAt): ancestralidade não verificável`);
    try {
      const status = String((JSON.parse(runner.gh(["api", `repos/{owner}/{repo}/compare/${d.sha}...${head}`])) as { status?: unknown }).status ?? "");
      if (status === "ahead" || status === "identical") return d;
      return keep(d, `tip ${d.sha.slice(0, 12)} não é ancestral do PR-trem #${pr.trainPr} (compare: ${status || "vazio"}): há commit que o trem não integrou`);
    } catch (e) {
      return keep(d, `compare com o PR-trem #${pr.trainPr} falhou (${(e as Error).message}): ancestralidade não verificável`);
    }
  });
}

// ─── Reuso da classificação de uma execução anterior (#15771) ────────────

/**
 * Lê o `--report-file` de uma execução anterior e devolve SÓ as candidatas à
 * deleção (`action: "delete"`, categoria `merged` ou `train-closed`, esta já
 * com a ancestralidade provada: ancestralidade de um SHA fixo não muda).
 * Fail-closed: JSON ilegível, formato fora do esperado ou candidata sem SHA de
 * 40 hex lança (nada é apagado a partir de um relatório duvidoso).
 */
export function parseReportCandidates(json: string): Decision[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (e) {
    throw new Error(`relatório ilegível (JSON malformado): ${e instanceof Error ? e.message : String(e)}`);
  }
  const decisions = (parsed as { decisions?: unknown } | null)?.decisions;
  if (!Array.isArray(decisions)) throw new Error("relatório sem a lista `decisions`");
  const out: Decision[] = [];
  for (const raw of decisions as Partial<Decision>[]) {
    if (raw?.action !== "delete") continue;
    if (raw.category !== "merged" && raw.category !== "train-closed") {
      throw new Error(`relatório com candidata de categoria inesperada (${String(raw.category)}) em ${String(raw.branch)}`);
    }
    if (typeof raw.branch !== "string" || !raw.branch || typeof raw.sha !== "string" || !/^[0-9a-f]{40}$/.test(raw.sha)) {
      throw new Error(`relatório com candidata sem branch/SHA válido: ${JSON.stringify(raw)}`);
    }
    out.push({ branch: raw.branch, sha: raw.sha, action: "delete", category: raw.category, reason: String(raw.reason ?? "") });
  }
  return out;
}

export interface RevalidateResult {
  decisions: Decision[];
  /** Candidatas que já não existem no remoto (apagadas por um --push anterior ou pelo delete_branch_on_merge). */
  gone: number;
}

/**
 * Revalida as candidatas de um relatório anterior contra o ESTADO ATUAL, sem
 * refazer a classificação (#15771). Só o necessário muda desde o relatório:
 * a existência da ref e o tip (`ls-remote` atual), uma PR aberta no mesmo nome
 * e a lista de protegidas. Qualquer divergência MANTÉM a branch:
 *   - sumiu do remoto: não entra (conta em `gone`);
 *   - tip diferente do SHA do relatório: `moved-after-pr`;
 *   - protegida/padrão: `protected`;
 *   - há PR aberta com esse nome (de qualquer origem): `open`;
 *   - é base de PR aberta (`opts.openBases`, #15816): `base-of-open`.
 * Quem sobra mantém `delete` e o SHA lido AGORA, e a deleção segue com
 * `--force-with-lease` nesse SHA.
 */
export function revalidateCandidates(
  candidates: readonly Decision[],
  current: readonly RemoteBranch[],
  opts: { protectedBranches: readonly string[]; openHeads: ReadonlySet<string>; openBases?: ReadonlySet<string> },
): RevalidateResult {
  const tips = new Map(current.map((b) => [b.name, b.sha]));
  let gone = 0;
  const decisions: Decision[] = [];
  for (const c of candidates) {
    const tip = tips.get(c.branch);
    if (tip === undefined) {
      gone++;
      continue;
    }
    if (isNeverDeleteBranch(c.branch, opts.protectedBranches)) {
      decisions.push({ branch: c.branch, sha: tip, action: "keep", category: "protected", reason: "branch protegida/padrão" });
    } else if (opts.openHeads.has(c.branch)) {
      decisions.push({ branch: c.branch, sha: tip, action: "keep", category: "open", reason: "há PR aberta com este nome" });
    } else if (opts.openBases?.has(c.branch)) {
      decisions.push({ branch: c.branch, sha: tip, action: "keep", category: "base-of-open", reason: "é base de PR aberta (empilhada, #15816)" });
    } else if (tip !== c.sha) {
      decisions.push({
        branch: c.branch,
        sha: tip,
        action: "keep",
        category: "moved-after-pr",
        reason: `o tip atual ${tip.slice(0, 12)} difere do SHA classificado no relatório (${c.sha.slice(0, 12)}): há commit novo`,
      });
    } else {
      decisions.push({ ...c, sha: tip });
    }
  }
  return { decisions, gone };
}

/**
 * Uma consulta das PRs ABERTAS: nomes de head e de BASE (#15816), para a revalidação. Lança no limite
 * (lista truncada).
 */
export function fetchOpenPrRefs(runner: GhRunner, limit: number = DEFAULT_PR_LIMIT): { heads: Set<string>; bases: Set<string> } {
  const raw = JSON.parse(
    runner.gh(["pr", "list", "--state", "open", "--limit", String(limit), "--json", "headRefName,baseRefName"]),
  ) as { headRefName?: string; baseRefName?: string }[];
  if (!Array.isArray(raw)) throw new Error("gh pr list --state open: payload inesperado");
  if (raw.length >= limit) throw new Error(`gh pr list --state open devolveu ${raw.length} PRs, o limite (${limit}): lista possivelmente truncada, suba --pr-limit`);
  const names = (pick: (p: { headRefName?: string; baseRefName?: string }) => string | undefined): Set<string> =>
    new Set(raw.map(pick).filter((n): n is string => typeof n === "string"));
  return { heads: names((p) => p.headRefName), bases: names((p) => p.baseRefName) };
}

/** Só os nomes de head das PRs abertas (compatível com o #15771). */
export function fetchOpenHeads(runner: GhRunner, limit: number = DEFAULT_PR_LIMIT): Set<string> {
  return fetchOpenPrRefs(runner, limit).heads;
}

/** Branch padrão + branches protegidas do GitHub. Lança em falha (fail-closed). */
export function fetchProtectedBranches(runner: GhRunner): string[] {
  const def = runner.gh(["repo", "view", "--json", "defaultBranchRef", "--jq", ".defaultBranchRef.name"]).trim();
  const prot = runner
    .gh(["api", "repos/{owner}/{repo}/branches?protected=true", "--paginate", "--jq", ".[].name"])
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  return [...new Set([def, ...prot].filter(Boolean))];
}

// ─── Deleção em lotes ────────────────────────────────────────────────────

export interface DeleteItem {
  branch: string;
  sha: string;
}

export interface DeleteDeps {
  /** Apaga as refs de uma vez (um `git push --atomic`); `ok:false` se o push falhou. */
  pushDelete(items: DeleteItem[]): { ok: boolean; error?: string };
  sleep(ms: number): Promise<void>;
  /**
   * #15816: `true` se um `git ls-remote` confirma que a ref NÃO está no remoto, `false` se está,
   * `null` se não deu para saber. Opcional: sem ele, "stale info" segue como falha.
   */
  remoteRefAbsent?(branch: string): boolean | null;
}

export interface DeleteReport {
  deleted: string[];
  failed: { branch: string; error: string }[];
  /** Candidatas que ficaram para a próxima execução pelo teto `maxDelete`. */
  deferred: number;
}

/**
 * Apaga `items` em lotes com pausa entre eles, no máximo `maxDelete` por
 * execução. O push do lote é `--atomic` (tudo ou nada); lote que falha cai
 * para tentativa branch a branch, assim uma ref ruim (lease recusado, por
 * exemplo) não impede as outras. Ref que já não existe no remoto na
 * retentativa conta como já apagada, não como falha.
 */
export async function deleteInBatches(
  items: readonly DeleteItem[],
  deps: DeleteDeps,
  opts: { maxDelete?: number; batchSize?: number; pauseMs?: number } = {},
): Promise<DeleteReport> {
  const maxDelete = Math.max(0, opts.maxDelete ?? DEFAULT_MAX_DELETE);
  const batchSize = Math.max(1, opts.batchSize ?? DEFAULT_BATCH_SIZE);
  const pauseMs = Math.max(0, opts.pauseMs ?? DEFAULT_PAUSE_MS);
  const todo = items.slice(0, maxDelete);
  const report: DeleteReport = { deleted: [], failed: [], deferred: Math.max(0, items.length - todo.length) };
  for (let i = 0; i < todo.length; i += batchSize) {
    const chunk = todo.slice(i, i + batchSize);
    const res = deps.pushDelete(chunk);
    if (res.ok) {
      report.deleted.push(...chunk.map((c) => c.branch));
    } else {
      for (const item of chunk) {
        const one = deps.pushDelete([item]);
        // Com `--force-with-lease` e a ref ausente o git costuma recusar com "(stale info)", não com
        // "remote ref does not exist" (#15816): só conta como já apagada com a prova do ls-remote.
        const gone =
          one.error !== undefined &&
          (REMOTE_REF_GONE.test(one.error) || (STALE_INFO.test(one.error) && deps.remoteRefAbsent?.(item.branch) === true));
        if (one.ok || gone) report.deleted.push(item.branch);
        else report.failed.push({ branch: item.branch, error: one.error ?? res.error ?? "falha sem mensagem" });
      }
    }
    if (i + batchSize < todo.length && pauseMs > 0) await deps.sleep(pauseMs);
  }
  return report;
}

// ─── I/O real ────────────────────────────────────────────────────────────

const GIT_TIMEOUT_MS = 120_000;

function realGh(cwd: string): GhRunner {
  return {
    gh(args) {
      const r = spawnSync("gh", args, { cwd, encoding: "utf8", timeout: 600_000, maxBuffer: 512 * 1024 * 1024 });
      if (r.status !== 0) throw new Error(`gh ${args.slice(0, 3).join(" ")} falhou (status ${r.status}): ${(r.stderr || r.error?.message || "").trim()}`);
      return r.stdout ?? "";
    },
  };
}

function listRemoteBranches(cwd: string, prefixes: string[]): RemoteBranch[] {
  const r = spawnSync("git", ["ls-remote", "--heads", "origin", ...prefixes.map((p) => `${p}*`)], {
    cwd,
    encoding: "utf8",
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.status !== 0) throw new Error(`git ls-remote falhou (status ${r.status}): ${(r.stderr ?? "").trim()}`);
  return parseLsRemoteHeadsWithSha(r.stdout ?? "");
}

/** Monta os argumentos do `git push` que apaga as refs com lease no SHA lido. */
export function buildPushDeleteArgs(items: readonly DeleteItem[]): string[] {
  return [
    "push",
    "--atomic",
    ...items.map((i) => `--force-with-lease=refs/heads/${i.branch}:${i.sha}`),
    "origin",
    ...items.map((i) => `:refs/heads/${i.branch}`),
  ];
}

function realRemoteRefAbsent(cwd: string): NonNullable<DeleteDeps["remoteRefAbsent"]> {
  return (branch) => {
    const r = spawnSync("git", ["ls-remote", "--heads", "origin", `refs/heads/${branch}`], { cwd, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
    if (r.status !== 0) return null;
    return (r.stdout ?? "").trim() === "";
  };
}

function realPushDelete(cwd: string): DeleteDeps["pushDelete"] {
  return (items) => {
    const r = spawnSync("git", buildPushDeleteArgs(items), { cwd, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
    if (r.status !== 0) return { ok: false, error: (r.stderr || r.stdout || `exit ${r.status}`).trim() };
    return { ok: true };
  };
}

export function summarize(decisions: readonly Decision[]): Record<Category, number> {
  const counts: Record<Category, number> = {
    merged: 0, "train-closed": 0, "train-unverified": 0, open: 0, "base-of-open": 0, protected: 0, "moved-after-pr": 0, "closed-unmerged": 0, "no-pr": 0,
  };
  for (const d of decisions) counts[d.category]++;
  return counts;
}

async function main(): Promise<void> {
  // #17443: antes de qualquer git/gh. `--dry-run` é o default; junto de --push é recusado.
  const argv = process.argv.slice(2);
  const exit = applyCliAction(argv, {
    script: "scripts/cleanup-merged-branches.ts",
    booleans: ["dry-run", "no-train-closed", "push"],
    values: ["batch-size", "from-report", "list", "max-delete", "pause-ms", "pr-limit", "prefix", "report-file", "root", "train-author"],
    usage: "uso: npx tsx scripts/cleanup-merged-branches.ts [--push] [flags do cabeçalho do script] [--help | -h]\nSó com --push apaga branches remotas.",
  });
  if (exit !== null || refuseDryRun(argv, "cleanup-merged-branches", ["push"])) {
    process.exitCode = exit ?? 1;
    return;
  }
  const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const { flags, values } = parseArgs(process.argv.slice(2));
  const repoRoot = values.root ? resolve(values.root) : ROOT;
  const push = flags.has("push");
  const prefixes = values.prefix ? values.prefix.split(",").map((p) => p.trim()).filter(Boolean) : DEFAULT_PREFIXES;
  const includeTrainClosed = !flags.has("no-train-closed");
  const num = (v: string | undefined, d: number): number => (v !== undefined && Number.isFinite(Number(v)) ? Number(v) : d);
  const listN = num(values.list, 15);
  const gh = realGh(repoRoot);
  const tag = "[cleanup-merged-branches]";

  try {
    const branches = listRemoteBranches(repoRoot, prefixes);
    if (branches.length === 0) {
      console.log(`${tag} nenhuma branch remota sob ${prefixes.join(", ")}, nada a fazer.`);
      return;
    }
    let protectedBranches: string[] = [];
    try {
      protectedBranches = fetchProtectedBranches(gh);
    } catch (e) {
      if (push) {
        console.error(`${tag} não consegui ler a branch padrão/protegidas (${(e as Error).message}); --push recusado (fail-closed).`);
        process.exitCode = 1;
        return;
      }
      console.warn(`${tag} aviso: não consegui ler as branches protegidas (${(e as Error).message}); o dry-run segue só com a lista fixa.`);
    }
    let decisions: Decision[];
    let header: string;
    if (values["from-report"]) {
      // #15771: reaproveita a classificação (e a prova do trem) de uma execução anterior;
      // só o tip atual, as protegidas e as PRs abertas são relidos.
      const candidates = parseReportCandidates(readFileSync(resolve(values["from-report"]), "utf8"));
      const open = fetchOpenPrRefs(gh, num(values["pr-limit"], DEFAULT_PR_LIMIT));
      const res = revalidateCandidates(candidates, branches, { protectedBranches, openHeads: open.heads, openBases: open.bases });
      decisions = res.decisions;
      header = `${candidates.length} candidata(s) do relatório ${resolve(values["from-report"])} revalidada(s) contra ${branches.length} branch(es) remota(s) atuais; ${res.gone} já não existe(m) no remoto; classificação NÃO refeita.`;
    } else {
      // Autor do comentário-marcador: repo público, qualquer conta forja a marca.
      // `--train-author a,b` ou, por padrão, a conta autenticada no gh (a que roda o trem).
      let trainAuthors: string[] = [];
      let trainClosedOn = includeTrainClosed;
      if (includeTrainClosed) {
        try {
          trainAuthors = values["train-author"]
            ? values["train-author"].split(",").map((a) => a.trim()).filter(Boolean)
            : [fetchCurrentLogin(gh)];
        } catch (e) {
          trainClosedOn = false;
          console.warn(`${tag} aviso: não consegui descobrir a conta do trem (${(e as Error).message}); categoria train-closed desligada (fail-closed).`);
        }
      }
      const prs = fetchPrRecords(gh, num(values["pr-limit"], DEFAULT_PR_LIMIT), trainAuthors);
      // Prova de ancestralidade (compare da API) em toda candidata train-closed; sem prova, mantém.
      decisions = verifyTrainClosedDecisions(classifyBranches(branches, prs, { protectedBranches, includeTrainClosed: trainClosedOn }), prs, gh);
      header = `${branches.length} branch(es) remota(s) sob ${prefixes.join(", ")}; ${prs.length} PR(s) consultada(s) em lote.`;
    }
    const counts = summarize(decisions);
    const toDelete = decisions.filter((d) => d.action === "delete");

    console.log(`${tag} ${header}`);
    console.log(`${tag} apagar: ${toDelete.length} (mergeadas ${counts.merged}, fechadas pelo trem ${counts["train-closed"]}).`);
    console.log(
      `${tag} manter: PR aberta ${counts.open}, base de PR aberta ${counts["base-of-open"]}, protegidas ${counts.protected}, commit novo depois da PR ${counts["moved-after-pr"]}, ancestralidade do trem não provada ${counts["train-unverified"]}, ` +
        `fechadas sem merge ${counts["closed-unmerged"]}, sem PR ${counts["no-pr"]}.`,
    );
    for (const cat of ["open", "base-of-open", "protected", "train-unverified", "moved-after-pr", "closed-unmerged", "no-pr"] as Category[]) {
      const rows = decisions.filter((d) => d.category === cat);
      for (const d of rows.slice(0, listN)) console.log(`${tag}   mantida [${cat}] ${d.branch}: ${d.reason}`);
      if (rows.length > listN) console.log(`${tag}   ... +${rows.length - listN} em [${cat}] (use --report-file para a lista inteira)`);
    }
    if (values["report-file"]) {
      writeFileSync(resolve(values["report-file"]), JSON.stringify({ generatedAt: new Date().toISOString(), counts, decisions }, null, 2) + "\n", "utf8");
      console.log(`${tag} relatório completo em ${resolve(values["report-file"])}`);
    }

    if (!push) {
      for (const d of toDelete.slice(0, listN)) console.log(`${tag} (dry-run) apagaria: ${d.branch} (${d.reason})`);
      if (toDelete.length > listN) console.log(`${tag} (dry-run) ... +${toDelete.length - listN} a apagar`);
      console.log(`${tag} dry-run: nada foi apagado. Rode com --push para apagar de verdade (teto ${num(values["max-delete"], DEFAULT_MAX_DELETE)} por execução).`);
      return;
    }

    const report = await deleteInBatches(
      toDelete.map((d) => ({ branch: d.branch, sha: d.sha })),
      { pushDelete: realPushDelete(repoRoot), remoteRefAbsent: realRemoteRefAbsent(repoRoot), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) },
      {
        maxDelete: num(values["max-delete"], DEFAULT_MAX_DELETE),
        batchSize: num(values["batch-size"], DEFAULT_BATCH_SIZE),
        pauseMs: num(values["pause-ms"], DEFAULT_PAUSE_MS),
      },
    );
    for (const f of report.failed) console.warn(`${tag} falha ao apagar ${f.branch}: ${f.error}`);
    console.log(
      `${tag} fim: ${report.deleted.length} apagada(s), ${report.failed.length} falha(s)` +
        `${report.deferred > 0 ? `, ${report.deferred} adiada(s) pelo teto por execução (rode de novo)` : ""}.`,
    );
    if (report.failed.length > 0) process.exitCode = 1;
  } catch (e) {
    console.error(`${tag} erro, nada mais foi apagado: ${(e as Error).message}`);
    process.exitCode = 1;
  }
}

if (isMainModule(import.meta.url)) {
  void main();
}
