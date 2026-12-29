/**
 * scripts/lib/sessions/merge-request.ts (#17816)
 *
 * Pedido de merge de uma sessão à coordenadora, sem depender de `SendMessage`
 * (o harness retém a mensagem entre sessões com modos de permissão diferentes).
 *
 * Um arquivo por (repo, PR, sessão) em `data/sessions/.merge-requests/`. O
 * pedido NÃO autoriza nada: o guard do #5716 só lê `merge_grant`, e a concessão
 * continua sendo o `grant-merge`. Vale para o SHA pedido; HEAD diferente
 * invalida.
 */
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { DEFAULT_ISSUE_REPO } from "../issue-repos.ts";
import { sessionsDir } from "./store.ts";

export const MERGE_REQUEST_DIRNAME = ".merge-requests";
export const MERGE_REQUEST_TTL_MS = 24 * 60 * 60 * 1000;

export type MergeRequestStatus = "pending" | "granted" | "refused" | "invalid";

export interface MergeRequest {
  repo: string;
  pr: number;
  sha: string;
  requestedBy: string;
  requestedAt: string;
  status: MergeRequestStatus;
  /** Motivo da recusa ou da invalidação. */
  reason?: string;
  decidedBy?: string;
  decidedAt?: string;
}

export type PrHead = { sha: string; state: string } | null;

function requestsDir(repoRoot: string): string {
  return join(sessionsDir(repoRoot), MERGE_REQUEST_DIRNAME);
}

function requestPath(repoRoot: string, r: Pick<MergeRequest, "repo" | "pr" | "requestedBy">): string {
  return join(requestsDir(repoRoot), `${r.repo.replace("/", "__")}-${r.pr}-${r.requestedBy}.json`);
}

function save(repoRoot: string, request: MergeRequest): void {
  const path = requestPath(repoRoot, request);
  mkdirSync(requestsDir(repoRoot), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(request, null, 2)}\n`, "utf8");
  renameSync(tmp, path);
}

export function createMergeRequest(
  repoRoot: string,
  input: { pr: number; sha: string; sessionId: string; repo?: string; now?: string },
): MergeRequest {
  if (!Number.isInteger(input.pr) || input.pr <= 0) throw new Error("--pr deve ser um número de PR");
  const sha = input.sha.trim().toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error("--sha deve ser o SHA completo (40 hex) do HEAD da PR");
  if (!/^[A-Za-z0-9._-]+$/.test(input.sessionId)) throw new Error("--session-id com caractere inválido");
  const request: MergeRequest = {
    repo: input.repo ?? DEFAULT_ISSUE_REPO,
    pr: input.pr,
    sha,
    requestedBy: input.sessionId,
    requestedAt: input.now ?? new Date().toISOString(),
    status: "pending",
  };
  save(repoRoot, request);
  return request;
}

/**
 * Grava `next` só se o arquivo ainda tem o `sha` e o `status` lidos em `seen`:
 * entre a leitura e a escrita a sessão pode ter pedido de novo, ou outra
 * chamada já ter decidido. Devolve `null` quando gravou, senão o registro atual.
 */
function saveIfUnchanged(repoRoot: string, seen: MergeRequest, next: MergeRequest): MergeRequest | null {
  try {
    const current = JSON.parse(readFileSync(requestPath(repoRoot, seen), "utf8")) as MergeRequest;
    if (current.sha !== seen.sha || current.status !== seen.status) return current;
  } catch {
    return seen; // sumiu ou está pela metade: não gravar por cima
  }
  save(repoRoot, next);
  return null;
}

/** Pedidos dentro do TTL, do mais antigo ao mais novo. Arquivo ilegível é pulado. */
export function listMergeRequests(repoRoot: string, now: number = Date.now()): MergeRequest[] {
  let names: string[];
  try {
    names = readdirSync(requestsDir(repoRoot));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  const out: MergeRequest[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    try {
      const r = JSON.parse(readFileSync(join(requestsDir(repoRoot), name), "utf8")) as MergeRequest;
      const age = now - Date.parse(r.requestedAt);
      if (typeof r.repo === "string" && Number.isInteger(r.pr) && typeof r.sha === "string" && age <= MERGE_REQUEST_TTL_MS) {
        out.push(r);
      }
    } catch {
      // cópia parcial do sync
    }
  }
  return out.sort((a, b) => a.requestedAt.localeCompare(b.requestedAt));
}

/** HEAD e estado atuais da PR; `null` se o `gh` não respondeu. */
export function fetchPrHead(pr: number, repo: string): PrHead {
  const r = spawnSync("gh", ["pr", "view", String(pr), "--repo", repo, "--json", "headRefOid,state"], {
    encoding: "utf8",
    timeout: 15_000,
    windowsHide: true,
  });
  if (r.status !== 0) return null;
  try {
    const parsed = JSON.parse(r.stdout) as { headRefOid?: unknown; state?: unknown };
    if (typeof parsed.headRefOid !== "string" || typeof parsed.state !== "string") return null;
    return { sha: parsed.headRefOid.toLowerCase(), state: parsed.state };
  } catch {
    return null;
  }
}

export interface CheckedMergeRequest extends MergeRequest {
  /** `false` quando o HEAD não pôde ser consultado: não conceder sem conferir. */
  headChecked: boolean;
}

/**
 * Confere cada pedido pendente contra o HEAD atual e grava `invalid` no que não
 * vale mais (SHA diferente, PR fechada). Consulta que falha deixa como está.
 */
export function checkMergeRequests(
  repoRoot: string,
  head: (pr: number, repo: string) => PrHead = fetchPrHead,
  now: string = new Date().toISOString(),
): CheckedMergeRequest[] {
  return listMergeRequests(repoRoot, Date.parse(now)).map((r) => {
    if (r.status !== "pending") return { ...r, headChecked: false };
    const current = head(r.pr, r.repo);
    if (!current) return { ...r, headChecked: false };
    const reason =
      current.state !== "OPEN"
        ? `PR ${current.state}`
        : current.sha !== r.sha
          ? `HEAD mudou para ${current.sha}: pedir de novo`
          : null;
    if (reason === null) return { ...r, headChecked: true };
    const invalid: MergeRequest = { ...r, status: "invalid", reason, decidedAt: now };
    const newer = saveIfUnchanged(repoRoot, r, invalid);
    if (newer) return { ...newer, headChecked: false };
    return { ...invalid, headChecked: true };
  });
}

/**
 * Grava a decisão nos pedidos PENDENTES da PR (de `requestedBy`, se dado).
 * Com `head` (concessão): só marca `granted` o pedido cujo SHA é o HEAD atual;
 * SHA diferente vira `invalid`, e HEAD ilegível deixa pendente. Devolve os
 * alterados.
 */
export function decideMergeRequests(
  repoRoot: string,
  decision: {
    pr: number;
    repo?: string;
    requestedBy?: string;
    status: "granted" | "refused";
    reason?: string;
    decidedBy: string;
    now?: string;
  },
  head?: (pr: number, repo: string) => PrHead,
): MergeRequest[] {
  const now = decision.now ?? new Date().toISOString();
  const repo = decision.repo ?? DEFAULT_ISSUE_REPO;
  const matches = listMergeRequests(repoRoot, Date.parse(now)).filter(
    (r) =>
      r.status === "pending" &&
      r.pr === decision.pr &&
      r.repo === repo &&
      (decision.requestedBy === undefined || r.requestedBy === decision.requestedBy),
  );
  const current = head && matches.length > 0 ? head(decision.pr, repo) : undefined;
  if (current === null) return [];
  return matches.flatMap((r) => {
    const decided: MergeRequest =
      current && current.sha !== r.sha
        ? { ...r, status: "invalid", reason: `HEAD mudou para ${current.sha}: pedir de novo`, decidedAt: now }
        : {
            ...r,
            status: decision.status,
            decidedBy: decision.decidedBy,
            decidedAt: now,
            ...(decision.reason ? { reason: decision.reason } : {}),
          };
    return saveIfUnchanged(repoRoot, r, decided) ? [] : [decided];
  });
}

/**
 * Comandos prontos para a coordenadora responder um pedido pendente, já com o
 * `--repo`. `kind` é o da concedente.
 */
export function mergeRequestCommands(r: MergeRequest, kind: string): { conceder: string; recusar: string } {
  const cli = "npx tsx scripts/lib/session-registry.ts";
  return {
    conceder: `${cli} grant-merge --kind ${kind} --granted-to ${r.requestedBy} --pr ${r.pr} --repo ${r.repo}`,
    recusar: `${cli} refuse-merge-request --pr ${r.pr} --repo ${r.repo} --requested-by ${r.requestedBy} --reason "motivo"`,
  };
}
