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
 *     (comentário com o marcador de `merge-train-branch-delete.ts`), mesmo
 *     critério de tip. `--no-train-closed` desliga esta categoria.
 *
 * O que NUNCA é apagado: branch com PR aberta (mesmo reaproveitando o nome de
 * uma PR antiga mergeada), `master`/`main`, a branch padrão e as protegidas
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
 *     [--prefix overnight/,develop/,...] [--no-train-closed]
 *     [--max-delete N] [--batch-size N] [--pause-ms N] [--pr-limit N]
 *     [--report-file CAMINHO.json] [--list N]
 */
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, isMainModule } from "./lib/cli-args.ts";
import { isNeverDeleteBranch, isTrainClosedComment } from "./lib/merge-train-branch-delete.ts";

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
  isCrossRepository?: boolean;
  /** PR fechada pelo trem de merge como incluída no lote (comentário com o marcador). */
  trainClosed?: boolean;
}

export type Category =
  | "merged"
  | "train-closed"
  | "open"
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
    if (pr.isCrossRepository) continue;
    const list = byHead.get(pr.headRefName);
    if (list) list.push(pr);
    else byHead.set(pr.headRefName, [pr]);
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
export function fetchPrRecords(runner: GhRunner, limit: number = DEFAULT_PR_LIMIT): PrRecord[] {
  const raw = JSON.parse(
    runner.gh(["pr", "list", "--state", "all", "--limit", String(limit), "--json", "number,state,headRefName,headRefOid,isCrossRepository"]),
  ) as PrRecord[];
  if (!Array.isArray(raw)) throw new Error("gh pr list --state all: payload inesperado");
  if (raw.length >= limit) throw new Error(`gh pr list devolveu ${raw.length} PRs, o limite (${limit}): lista possivelmente truncada, suba --pr-limit`);
  const closedRaw = JSON.parse(
    runner.gh(["pr", "list", "--state", "closed", "--limit", String(limit), "--json", "number,comments"]),
  ) as { number: number; comments?: { body?: string }[] }[];
  if (!Array.isArray(closedRaw)) throw new Error("gh pr list --state closed: payload inesperado");
  const train = new Set<number>();
  for (const c of closedRaw) {
    if ((c.comments ?? []).some((cm) => typeof cm.body === "string" && isTrainClosedComment(cm.body))) train.add(c.number);
  }
  return raw.map((p) => ({ ...p, trainClosed: p.state === "CLOSED" && train.has(p.number) }));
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
  /** Apaga as refs de uma vez (um `git push`); `ok:false` se o push falhou. */
  pushDelete(items: DeleteItem[]): { ok: boolean; error?: string };
  sleep(ms: number): Promise<void>;
}

export interface DeleteReport {
  deleted: string[];
  failed: { branch: string; error: string }[];
  /** Candidatas que ficaram para a próxima execução pelo teto `maxDelete`. */
  deferred: number;
}

/**
 * Apaga `items` em lotes com pausa entre eles, no máximo `maxDelete` por
 * execução. Lote que falha cai para tentativa branch a branch (uma ref
 * ausente derruba o push inteiro), assim uma ruim não perde as outras.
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
        if (one.ok) report.deleted.push(item.branch);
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
    ...items.map((i) => `--force-with-lease=refs/heads/${i.branch}:${i.sha}`),
    "origin",
    ...items.map((i) => `:refs/heads/${i.branch}`),
  ];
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
    merged: 0, "train-closed": 0, open: 0, protected: 0, "moved-after-pr": 0, "closed-unmerged": 0, "no-pr": 0,
  };
  for (const d of decisions) counts[d.category]++;
  return counts;
}

async function main(): Promise<void> {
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
    const prs = fetchPrRecords(gh, num(values["pr-limit"], DEFAULT_PR_LIMIT));
    const decisions = classifyBranches(branches, prs, { protectedBranches, includeTrainClosed });
    const counts = summarize(decisions);
    const toDelete = decisions.filter((d) => d.action === "delete");

    console.log(`${tag} ${branches.length} branch(es) remota(s) sob ${prefixes.join(", ")}; ${prs.length} PR(s) consultada(s) em lote.`);
    console.log(`${tag} apagar: ${toDelete.length} (mergeadas ${counts.merged}, fechadas pelo trem ${counts["train-closed"]}).`);
    console.log(
      `${tag} manter: PR aberta ${counts.open}, protegidas ${counts.protected}, commit novo depois da PR ${counts["moved-after-pr"]}, ` +
        `fechadas sem merge ${counts["closed-unmerged"]}, sem PR ${counts["no-pr"]}.`,
    );
    for (const cat of ["open", "protected", "moved-after-pr", "closed-unmerged", "no-pr"] as Category[]) {
      const rows = decisions.filter((d) => d.category === cat);
      for (const d of rows.slice(0, listN)) console.log(`${tag}   mantida [${cat}] ${d.branch}: ${d.reason}`);
      if (rows.length > listN) console.log(`${tag}   ... +${rows.length - listN} em [${cat}] (use --report-file para a lista inteira)`);
    }
    if (values["report-file"]) {
      writeFileSync(resolve(values["report-file"]), JSON.stringify({ counts, decisions }, null, 2) + "\n", "utf8");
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
      { pushDelete: realPushDelete(repoRoot), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) },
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
