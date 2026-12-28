/**
 * scripts/lib/unclaim-github-release.ts (#16714)
 *
 * Quem solta a claim pelo registro (`session-registry.ts unclaim-issue` e
 * `end`) também solta o marcador `diaria-claim` do GitHub. Sem isso o marcador
 * seguia valendo até 24h para as outras máquinas e para a triagem.
 *
 * Só posta release quando existe claim viva da PRÓPRIA sessão no GitHub
 * (`assessGithubClaims`, a mesma leitura do `check-pre-dispatch-claim.ts` e do
 * `route-issue.ts`). Não depende de a claim local ainda existir.
 *
 * Os comentários de todas as issues são lidos numa única consulta GraphQL; só
 * as que têm marcador vivo custam um `gh issue comment`. Nunca lança: falha do
 * `gh` vira aviso, e o chamador não muda o exit code por causa dela.
 *
 * O caminho inverso (#17346) também mora aqui: `announceOwnGithubClaims`
 * publica o marcador no `claim-issue` de sessão coordenadora.
 */

import { spawnSync } from "node:child_process";
import { hostname } from "node:os";
import { assessGithubClaims, formatClaimComment, formatReleaseComment } from "./github-claim-marker.ts";
import { DEFAULT_ISSUE_REPO, formatIssueRef, type IssueRef } from "./issue-repos.ts";

export interface ReleaseGhResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

export type ReleaseGhRun = (args: string[], timeoutMs: number) => ReleaseGhResult;

/** Teto de uma chamada `gh`. */
const CALL_TIMEOUT_MS = 20_000;
/** Teto da operação inteira: fica abaixo dos 120s default do comando que a chama. */
const TOTAL_BUDGET_MS = 60_000;

export type ReleaseOutcome = "posted" | "no-live-claim" | "still-held" | "failed";

export interface ReleaseEntry {
  /** `#N` ou `owner/repo#N`. */
  label: string;
  outcome: ReleaseOutcome;
  detail?: string;
}

export interface ReleaseOptions {
  sessionId: string;
  /** Número = issue do repo default. */
  issues: ReadonlyArray<number | IssueRef>;
  /** Releitura do registro local, chamada logo antes de cada post. */
  stillHeld?: (issue: number | IssueRef) => boolean;
  ghRun?: ReleaseGhRun;
  env?: Record<string, string | undefined>;
  now?: () => number;
}

/**
 * Sob `node --test` (`NODE_TEST_CONTEXT`, herdado pelos subprocessos) o `gh`
 * real nunca roda: ou o teste aponta `DIARIA_SESSION_REGISTRY_GH_BIN` para um
 * script Node falso, ou a soltura no GitHub é pulada (`null`).
 */
function defaultGhRun(env: Record<string, string | undefined>): ReleaseGhRun | null {
  const stub = env.NODE_TEST_CONTEXT ? env.DIARIA_SESSION_REGISTRY_GH_BIN : undefined;
  if (env.NODE_TEST_CONTEXT && !stub) return null;
  const [cmd, prefix] = stub ? [process.execPath, [stub]] : ["gh", [] as string[]];
  return (args, timeoutMs) => {
    const r = spawnSync(cmd, [...prefix, ...args], {
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 10 * 1024 * 1024,
      windowsHide: true,
    });
    return { status: r.status, stdout: r.stdout ?? "", stderr: r.error ? r.error.message : (r.stderr ?? "") };
  };
}

function commentsQuery(refs: readonly IssueRef[]): string {
  const parts = refs.map((ref, i) => {
    const [owner, name] = ref.repo.split("/");
    return (
      `i${i}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) ` +
      `{ issue(number: ${ref.number}) { comments(last: 100) { nodes { body authorAssociation } } } }`
    );
  });
  return `query { ${parts.join(" ")} }`;
}

type CommentsData = Record<string, { issue?: { comments?: { nodes?: unknown } } | null } | null>;

function toRefs(issues: ReadonlyArray<number | IssueRef>): { refs: IssueRef[]; labels: string[] } {
  const refs = issues.map((i) => (typeof i === "number" ? { repo: DEFAULT_ISSUE_REPO, number: i } : i));
  const labels = refs.map((r) => (r.repo === DEFAULT_ISSUE_REPO ? `#${r.number}` : formatIssueRef(r)));
  return { refs, labels };
}

/** Comentários de todas as issues numa consulta só; `data` indexado por `i{n}`. */
function readComments(
  ghRun: ReleaseGhRun,
  refs: readonly IssueRef[],
  timeoutMs: number,
): { data: CommentsData; stderr: string } | { error: string } {
  const read = ghRun(["api", "graphql", "-f", `query=${commentsQuery(refs)}`], timeoutMs);
  // `gh api graphql` sai != 0 quando UMA das issues falha, mas ainda devolve
  // `data` das outras: o status só importa quando não há `data` nenhum.
  let data: CommentsData | undefined;
  try {
    data = (JSON.parse(read.stdout) as { data?: CommentsData }).data;
  } catch {
    data = undefined;
  }
  if (!data) return { error: read.stderr.trim() || `gh api graphql saiu com status ${read.status}` };
  return { data, stderr: read.stderr };
}

export function releaseOwnGithubClaims(options: ReleaseOptions): ReleaseEntry[] {
  const { sessionId } = options;
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const ghRun = options.ghRun ?? defaultGhRun(env);
  if (!ghRun || options.issues.length === 0) return [];

  const { refs, labels } = toRefs(options.issues);
  const deadline = now() + TOTAL_BUDGET_MS;
  const testTimeout = env.NODE_TEST_CONTEXT ? Number(env.DIARIA_SESSION_REGISTRY_GH_TIMEOUT_MS) : 0;
  const callTimeout = () => Math.min(testTimeout || CALL_TIMEOUT_MS, Math.max(1, deadline - now()));
  const failAll = (detail: string): ReleaseEntry[] => labels.map((label) => ({ label, outcome: "failed", detail }));

  try {
    const read = readComments(ghRun, refs, callTimeout());
    if ("error" in read) return failAll(read.error);
    const { data } = read;

    return refs.map((ref, i): ReleaseEntry => {
      const label = labels[i];
      const assessed = assessGithubClaims(data[`i${i}`]?.issue?.comments?.nodes, {
        excludeSessionId: sessionId,
        now: now(),
      });
      if (!assessed) return { label, outcome: "failed", detail: read.stderr.trim() || "comentários ilegíveis" };
      if (!assessed.ownClaim) return { label, outcome: "no-live-claim" };
      if (now() >= deadline) return { label, outcome: "failed", detail: "tempo esgotado antes de postar" };
      if (options.stillHeld?.(options.issues[i])) return { label, outcome: "still-held" };
      // `at` da claim LIDA, não a hora do post: uma claim refeita depois da
      // leitura tem `at` maior e continua valendo.
      const body = formatReleaseComment({ sessionId, at: assessed.ownClaim.at });
      const res = ghRun(["issue", "comment", String(ref.number), "-R", ref.repo, "--body", body], callTimeout());
      if (res.status === 0) return { label, outcome: "posted" };
      return { label, outcome: "failed", detail: res.stderr.trim() || `gh issue comment saiu com status ${res.status}` };
    });
  } catch (e) {
    return failAll((e as Error).message);
  }
}

export type AnnounceOutcome = "posted" | "already-announced" | "held-by-other" | "failed";

export interface AnnounceEntry {
  /** `#N` ou `owner/repo#N`. */
  label: string;
  outcome: AnnounceOutcome;
  detail?: string;
}

export interface AnnounceOptions {
  sessionId: string;
  kind: string;
  /** Número = issue do repo default. */
  issues: ReadonlyArray<number | IssueRef>;
  /** `claim-issue --force`: publica mesmo com claim viva de outra sessão. */
  force?: boolean;
  /** `sessionId` → fim mais recente (`endedSessionsFromLifecycle`). */
  endedSessions?: ReadonlyMap<string, string>;
  ghRun?: ReleaseGhRun;
  env?: Record<string, string | undefined>;
  now?: () => number;
  host?: string;
}

/**
 * #17346: publica o marcador `diaria-claim` (o mesmo do
 * `check-pre-dispatch-claim.ts --announce`) nas issues recém-reivindicadas.
 * Não duplica claim viva da própria sessão, nem posta por cima de claim viva de
 * outra (sem `force`). Não relê depois de postar: o desempate entre duas claims
 * fica com o `check-pre-dispatch-claim.ts`, que roda antes do dispatch. Nunca
 * lança.
 */
export function announceOwnGithubClaims(options: AnnounceOptions): AnnounceEntry[] {
  const { sessionId, kind } = options;
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const ghRun = options.ghRun ?? defaultGhRun(env);
  if (!ghRun || options.issues.length === 0) return [];

  const host = (options.host ?? hostname()).replace(/[^A-Za-z0-9._-]/g, "-") || "desconhecido";
  const { refs, labels } = toRefs(options.issues);
  const deadline = now() + TOTAL_BUDGET_MS;
  const testTimeout = env.NODE_TEST_CONTEXT ? Number(env.DIARIA_SESSION_REGISTRY_GH_TIMEOUT_MS) : 0;
  const callTimeout = () => Math.min(testTimeout || CALL_TIMEOUT_MS, Math.max(1, deadline - now()));
  const failAll = (detail: string): AnnounceEntry[] => labels.map((label) => ({ label, outcome: "failed", detail }));

  try {
    const read = readComments(ghRun, refs, callTimeout());
    if ("error" in read) return failAll(read.error);

    return refs.map((ref, i): AnnounceEntry => {
      const label = labels[i];
      try {
        const assessed = assessGithubClaims(read.data[`i${i}`]?.issue?.comments?.nodes, {
          excludeSessionId: sessionId,
          now: now(),
          endedSessions: options.endedSessions,
        });
        if (!assessed) return { label, outcome: "failed", detail: read.stderr.trim() || "comentários ilegíveis" };
        if (assessed.claimedByOther && !options.force) {
          const other = assessed.claimedByOther;
          return { label, outcome: "held-by-other", detail: `${other.kind} ${other.sessionId} em ${other.host}` };
        }
        if (assessed.ownClaim) return { label, outcome: "already-announced" };
        if (now() >= deadline) return { label, outcome: "failed", detail: "tempo esgotado antes de postar" };
        const body = formatClaimComment({ kind, sessionId, host, at: new Date(now()).toISOString() });
        const res = ghRun(["issue", "comment", String(ref.number), "-R", ref.repo, "--body", body], callTimeout());
        if (res.status === 0) return { label, outcome: "posted" };
        return { label, outcome: "failed", detail: res.stderr.trim() || `gh issue comment saiu com status ${res.status}` };
      } catch (e) {
        return { label, outcome: "failed", detail: (e as Error).message };
      }
    });
  } catch (e) {
    return failAll((e as Error).message);
  }
}
