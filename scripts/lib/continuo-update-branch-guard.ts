/**
 * continuo-update-branch-guard.ts (#17974)
 *
 * A contínua pode trazer a base pra branch desta PR? Todo `update-branch` cria
 * commit na branch, e um commit alheio derruba o lote do trem na revalidação
 * do Gate 2. Consultado pelos 2 caminhos da contínua que atualizam branch
 * (`continuo-pr-review.sh`, #13641, e `continuo-resolve-stuck-prs.ts`,
 * #8767/#12907). Não atualiza quando:
 *
 * 1. a PR está num PR-trem aberto, ou é o próprio PR-trem;
 * 2. uma issue da PR está reivindicada por outra sessão (registry local ou
 *    marcador `diaria-claim` no GitHub). Claim de `kind=continuo` e da sessão
 *    dona da PR (`continuo-owner-session`) são da própria contínua e não contam;
 * 3. alguma consulta falhou. Pular custa um tick a mais; atualizar às cegas
 *    custa o lote e uma rodada de CI.
 *
 * O trem revalida o Gate 2 ANTES de abrir o PR-trem (foi a janela do
 * incidente): ali só a claim (2) protege a PR.
 *
 * As issues vêm de `Closes`, `REFS`, título e branch: a PR do incidente dizia
 * `REFS #N, NÃO CLOSES`. O merge gate da contínua confere as mesmas issues
 * e os mesmos sinais de claim (#17983, #17994, `checkContinuoPrSessionClaims`).
 */
import { extractClosingIssueNumbers } from "./continuo-superseded-check.ts";
import { extractLinkedIssues, extractTitlePrefixIssues } from "./continuo-stuck-pr.ts";
import { parseRefsIssues } from "./pr-body-refs.ts";
import { allPrClaimIssues, MAX_CLAIM_CHECK_ISSUES } from "./pr-create-claim-check.ts";
import { assessGithubClaims, endedSessionsFromLifecycle } from "./github-claim-marker.ts";
import { isIssueClaimedByOther, readSessionLifecycleEvents, sessionsRegistryUnverifiableReason } from "./session-registry.ts";

/** Claims deste kind são da própria contínua. */
const OWN_KIND = "continuo";
const TRAIN_BRANCH_PREFIX = "merge-train/";

export interface OpenPrRef {
  number: number;
  title: string;
  headRefName: string;
  /** Branch no próprio repo. PR de fork não é trem, mesmo com o nome de um. */
  sameRepo: boolean;
}

export interface UpdateBranchPr {
  number: number;
  title: string;
  body: string;
  headRefName: string;
}

export interface UpdateBranchClaim {
  issue: number;
  sessionId: string;
  kind: string;
}

/** Pura: PR-trem aberto que contém cada PR (`membro → número do trem`). */
export function openTrainMembers(openPrs: readonly OpenPrRef[]): Map<number, number> {
  const out = new Map<number, number>();
  for (const p of openPrs) {
    if (!p.sameRepo || !p.headRefName.startsWith(TRAIN_BRANCH_PREFIX)) continue;
    const fromBranch = /\/lote-\d+-([\d-]+)$/.exec(p.headRefName)?.[1].split("-") ?? [];
    const fromTitle = p.title.startsWith("[trem]") ? [...p.title.matchAll(/#(\d+)/g)].map((m) => m[1]) : [];
    for (const n of [...fromBranch, ...fromTitle]) out.set(Number(n), p.number);
    out.set(p.number, p.number);
  }
  return out;
}

/** `(#N)`/`(#A, #B)` no fim do título, um grupo ou mais. */
const TITLE_SUFFIX_RE = /(?:\s*\(#\d+(?:\s*,\s*#\d+)*\))+\s*$/;

/** Pura: issues que a PR fecha ou referencia, sem teto. O título vale mesmo
 * com "NÃO CLOSES" no corpo: aqui a pergunta é de quem é a PR, não o que ela fecha. */
export function updateBranchIssues(pr: Pick<UpdateBranchPr, "title" | "body" | "headRefName">): number[] {
  const suffix = TITLE_SUFFIX_RE.exec(pr.title)?.[0] ?? "";
  return allPrClaimIssues(
    [
      ...extractClosingIssueNumbers(pr.body),
      ...extractLinkedIssues(pr.title, pr.body),
      ...extractTitlePrefixIssues(pr.title),
      ...[...suffix.matchAll(/#(\d+)/g)].map((m) => Number(m[1])),
      ...parseRefsIssues(pr.body),
    ],
    pr.headRefName,
  );
}

/** Pura: todos os marcadores `continuo-owner-session` do corpo (tolera CRLF). */
export function continuoOwnerSessions(body: string): string[] {
  return [...body.matchAll(/^<!-- continuo-owner-session: ([A-Za-z0-9_-]+) -->\r?$/gm)].map((m) => m[1]);
}

/** Pura: sessão dona declarada no corpo; ambígua (2+) não vale. */
export function continuoOwnerSession(body: string): string | null {
  const owners = continuoOwnerSessions(body);
  return owners.length === 1 ? owners[0] : null;
}

/** Pura: 1ª claim que não é da própria contínua nem da sessão dona da PR. */
export function foreignClaim(
  claims: readonly UpdateBranchClaim[],
  ownerSessionId: string | null,
): UpdateBranchClaim | undefined {
  return claims.find((c) => c.kind !== OWN_KIND && c.sessionId !== ownerSessionId);
}

export interface UpdateBranchDecisionInput {
  prNumber: number;
  /** `null` = lista de PRs abertas ilegível. */
  trainMembers: ReadonlyMap<number, number> | null;
  /** Claims vivas das issues da PR, de qualquer sessão. */
  claims: readonly UpdateBranchClaim[];
  /** Falhas de leitura. */
  errors: readonly string[];
  ownerSessionId: string | null;
}

export type UpdateBranchDecision =
  | { allow: true }
  | { allow: false; cause: "train" | "claim" | "query-error"; reason: string };

/** Pura: a decisão. */
export function decideContinuoUpdateBranch(input: UpdateBranchDecisionInput): UpdateBranchDecision {
  const train = input.trainMembers?.get(input.prNumber);
  if (train !== undefined) return { allow: false, cause: "train", reason: `PR #${input.prNumber} no trem aberto #${train}` };
  const held = foreignClaim(input.claims, input.ownerSessionId);
  if (held) {
    return { allow: false, cause: "claim", reason: `#${held.issue} reivindicada pela sessão ${held.sessionId} (${held.kind})` };
  }
  if (input.errors.length > 0 || input.trainMembers === null) {
    return { allow: false, cause: "query-error", reason: input.errors.join("; ") || "lista de PRs abertas ilegível" };
  }
  return { allow: true };
}

/** `gh api --paginate <path> --jq '.[] | @json'`, já parseado. Lança em falha. */
export type GhList = (path: string, jq: string) => unknown[];

export interface UpdateBranchGuardDeps {
  ghList: GhList;
  /** Todas as claims vivas da issue no registry local, fora as das sessões excluídas. Lança se ilegível. */
  registryClaims: (repo: string, issue: number) => UpdateBranchClaim[];
  endedSessions: () => ReadonlyMap<string, string>;
}

export function registryDeps(repoRoot: string, now?: number): Omit<UpdateBranchGuardDeps, "ghList"> {
  return {
    registryClaims: (repo, issue) => {
      const unverifiable = sessionsRegistryUnverifiableReason(repoRoot);
      if (unverifiable !== null) throw new Error(`registry ilegível: ${unverifiable}`);
      const out: UpdateBranchClaim[] = [];
      const seen: string[] = [];
      // A primeira dona pode ser a própria contínua e esconder outra atrás.
      for (;;) {
        const owner = isIssueClaimedByOther(repoRoot, { repo, number: issue }, seen, now);
        if (!owner) return out;
        seen.push(owner.sessionId);
        out.push({ issue, sessionId: owner.sessionId, kind: owner.kind });
      }
    },
    endedSessions: () => endedSessionsFromLifecycle(readSessionLifecycleEvents(repoRoot)),
  };
}

const OPEN_PRS_JQ =
  '.[] | {number, title, headRefName: .head.ref, sameRepo: (.head.repo.full_name == .base.repo.full_name)} | @json';

/**
 * 404 nos comentários = o número não existe no repo da PR (PR do design citando
 * issue do studio); 410 = issue apagada. Nos dois não há marcador de claim, e é
 * permanente: tratado como falha, a PR ficaria presa (#17988). Outros erros sobem.
 */
function commentsOrNone(ghList: GhList, repo: string, issue: number): unknown[] {
  try {
    return ghList(`repos/${repo}/issues/${issue}/comments?per_page=100`, ".[] | @json");
  } catch (e) {
    if (/\(HTTP (404|410)\)/.test((e as Error).message)) return [];
    throw e;
  }
}

const attemptInto = (errors: string[]) => <T>(what: string, fn: () => T, fallback: T): T => {
  try {
    return fn();
  } catch (e) {
    errors.push(`${what}: ${(e as Error).message}`);
    return fallback;
  }
};

/**
 * Claims vivas das issues, no registry local E no marcador `diaria-claim` do
 * GitHub. Fonte única do guard de update-branch e do merge gate da contínua.
 * Nunca lança: falha (e estouro do teto de issues) vira `errors`.
 */
export function collectContinuoClaims(
  issues: readonly number[],
  repo: string,
  deps: UpdateBranchGuardDeps,
  ownerSessionId: string | null,
  now?: number,
): { claims: UpdateBranchClaim[]; errors: string[] } {
  const errors: string[] = [];
  const claims: UpdateBranchClaim[] = [];
  if (issues.length > MAX_CLAIM_CHECK_ISSUES) {
    errors.push(`${issues.length} issues na PR, acima do teto de ${MAX_CLAIM_CHECK_ISSUES} conferidas`);
  }
  const attempt = attemptInto(errors);
  const ended = attempt("log de sessões", deps.endedSessions, new Map<string, string>());
  for (const issue of issues.slice(0, MAX_CLAIM_CHECK_ISSUES)) {
    claims.push(...attempt(`registry #${issue}`, () => deps.registryClaims(repo, issue), []));
    const github = attempt(
      `comentários #${issue}`,
      () =>
        assessGithubClaims(commentsOrNone(deps.ghList, repo, issue), {
          excludeSessionId: ownerSessionId ?? "",
          endedSessions: ended,
          now,
        })?.activeClaims ?? [],
      [],
    );
    claims.push(...github.map((c) => ({ issue, sessionId: c.sessionId, kind: c.kind })));
  }
  return { claims, errors };
}

/** I/O da consulta. Nunca lança: falha vira `errors` (não atualiza). */
export function checkContinuoUpdateBranch(pr: UpdateBranchPr, repo: string, deps: UpdateBranchGuardDeps): UpdateBranchDecision {
  const trainErrors: string[] = [];
  const trainMembers = attemptInto(trainErrors)(
    "PRs abertas",
    () => openTrainMembers(deps.ghList(`repos/${repo}/pulls?state=open&per_page=100`, OPEN_PRS_JQ) as OpenPrRef[]),
    null,
  );
  const ownerSessionId = continuoOwnerSession(pr.body);
  const { claims, errors } = collectContinuoClaims(updateBranchIssues(pr), repo, deps, ownerSessionId);
  return decideContinuoUpdateBranch({
    prNumber: pr.number, trainMembers, claims, errors: [...trainErrors, ...errors], ownerSessionId,
  });
}
