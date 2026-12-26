/**
 * scripts/lib/continuo-review-staleness.ts (#8445)
 *
 * Decide se o review independente mais recente de uma PR ainda cobre o HEAD
 * atual. Existe porque `continuo-pr-review.sh` tratava "já tem review" como
 * "não precisa revisar" — mas o CI fixer (ou qualquer push posterior) muda o
 * HEAD DEPOIS do review, e o portão de merge (`continuo-merge-gate.ts`, #5716)
 * escala toda PR cuja revisão não cobre o SHA atual. Resultado medido ao vivo
 * (19/09/2026, #8381/#8367): review `reject` no SHA A, fixer empurra o SHA B,
 * o script conclui "já com review — direto ao merge", o gate escala por
 * "HEAD mudou", e ninguém jamais revisa o SHA B — todo tick repete o mesmo
 * par de linhas, eternamente. Review de SHA antigo não é review desta PR.
 *
 * Só `stale` quando os DOIS SHAs são conhecidos e diferem. SHA desconhecido
 * (marcador legado sem `head=`, ou `gh` sem `headRefOid`) NUNCA vira `stale`:
 * re-revisar a cada tick uma PR cujo marcador nunca carrega `head=` seria um
 * laço de custo — o portão de merge já escala esse caso por conta própria.
 * Puro: sem I/O.
 */

import { CARRY_OVER_COMMENT_PREFIX } from "./pr-review-authenticity.ts";

export type ReviewStalenessVerdict = "fresh" | "stale" | "unknown";

export interface ReviewStalenessResult {
  verdict: ReviewStalenessVerdict;
  reason: string;
}

export function evaluateReviewStaleness(input: {
  currentHeadSha: string | null;
  reviewedHeadSha: string | null;
}): ReviewStalenessResult {
  const { currentHeadSha, reviewedHeadSha } = input;
  if (!currentHeadSha) {
    return { verdict: "unknown", reason: "HEAD atual da PR desconhecido — não dá pra comparar com a revisão" };
  }
  if (!reviewedHeadSha) {
    return {
      verdict: "unknown",
      reason: "review sem `head=` (marcador legado) ou ausente — o portão de merge escala esse caso; re-revisar aqui viraria laço",
    };
  }
  if (currentHeadSha !== reviewedHeadSha) {
    return {
      verdict: "stale",
      reason: `review cobre ${reviewedHeadSha}, HEAD atual é ${currentHeadSha} — push posterior à revisão, o SHA atual nunca foi revisado`,
    };
  }
  return { verdict: "fresh", reason: "review cobre o HEAD atual" };
}

/**
 * Exit code distintivo pra `stale`. NÃO pode ser 1: Node/tsx saem 1 em toda
 * exceção não tratada, então um crash do CLI seria indistinguível de "stale"
 * e dispararia review pago (Sonnet, até 1800s) a cada tick — o laço que o
 * #8445 existe pra eliminar (achado do review da PR #8451).
 */
export const STALE_EXIT_CODE = 10;

// ── #14667: review transportado sobre merge da base ────────────────────────────
//
// O `update-branch` do #13641 (base andou → merge da base na branch da PR) muda
// o HEAD sem mudar o conteúdo da PR. Sem o transporte abaixo, cada merge da
// base deixava o review `stale` e custava uma sessão de review paga no tick
// seguinte, sobre o MESMO diff. Num master que anda mais de uma vez a cada 2h
// isso virava esteira (medido em 03-04/12/2026: PR #14721 com 7 merges da base
// e 7 re-reviews em 12h, todos `approve`), e duas falhas de sessão num desses
// SHAs esgotavam o teto e escalavam a PR (#14614, `re-review-esgotado`).
//
// Transporte = o diff da PR contra a base (`git diff <base>...<sha>`, três
// pontos, mesmo diff do prompt de review) tem o MESMO `git patch-id --verbatim`
// no SHA revisado e no HEAD atual. Qualquer diferença de conteúdo (push novo,
// inclusive só de espaço em branco, resolução de conflito no merge, mudança
// vinda no próprio commit de merge) muda o patch-id e cai no re-review de
// sempre. `--stable` não serve: ignora espaço em branco.

/** Exit de `check-continuo-review-stale.ts` para "stale, mas o review cobre o
 *  mesmo diff": o chamador posta o marcador transportado e segue pro gate, sem
 *  sessão nova e sem consumir tentativa. Distinto de 10 e de 1 pelo mesmo
 *  motivo de {@link STALE_EXIT_CODE}. */
export const CARRY_OVER_EXIT_CODE = 11;

/** Primeiro campo da saída de `git patch-id --verbatim` (`<patch-id> <commit>`);
 *  `null` para saída vazia (diff vazio) ou fora do formato. */
export function parsePatchIdOutput(stdout: string): string | null {
  const first = stdout.trim().split(/\s+/)[0] ?? "";
  return /^[0-9a-f]{40}$/.test(first) ? first : null;
}

export interface ReviewCarryOverDecision {
  carry: boolean;
  reason: string;
}

/** Puro. Só transporta `approve`: um `reject` sobre o mesmo diff continua
 *  reject, e quem destrava reject é push novo (patch-id muda). */
export function decideReviewCarryOver(input: {
  reviewedVerdict: "approve" | "reject" | null;
  reviewedPatchId: string | null;
  currentPatchId: string | null;
}): ReviewCarryOverDecision {
  const { reviewedVerdict, reviewedPatchId, currentPatchId } = input;
  if (reviewedVerdict !== "approve") {
    return { carry: false, reason: `veredito do review anterior é ${reviewedVerdict ?? "ausente"}, só approve é transportado` };
  }
  if (!reviewedPatchId || !currentPatchId) {
    return { carry: false, reason: "patch-id do diff da PR ilegível em um dos SHAs (commit ausente no checkout, diff vazio ou git falhou)" };
  }
  if (reviewedPatchId !== currentPatchId) {
    return { carry: false, reason: "o diff da PR contra a base mudou entre o SHA revisado e o HEAD atual" };
  }
  return { carry: true, reason: "o HEAD atual só traz a base mergeada: diff da PR idêntico ao revisado" };
}

/** Corpo do comentário com o marcador transportado. A linha do marcador é a
 *  mesma forma que `continuo-pr-review.sh` pede à sessão de review (#6849,
 *  #6926), com `head=` do HEAD atual e o veredito do review que ela cobre. */
export function buildCarryOverCommentBody(input: {
  currentHeadSha: string;
  reviewedHeadSha: string;
  patchId: string;
  runId: string;
  at: string;
}): string {
  const { currentHeadSha, reviewedHeadSha, patchId, runId, at } = input;
  return [
    `${CARRY_OVER_COMMENT_PREFIX} o HEAD \`${currentHeadSha.slice(0, 12)}\` só traz a base mergeada sobre \`${reviewedHeadSha.slice(0, 12)}\`, que já tinha review approve. O diff da PR contra a base é o mesmo (patch-id \`${patchId.slice(0, 12)}\`), então não houve sessão de review nova.`,
    "",
    `<!-- continuo-review: run=${runId} at=${at} verdict=approve head=${currentHeadSha} -->`,
  ].join("\n");
}

/** Teto de re-reviews por par PR+SHA: se a sessão sai 0 sem postar marcador
 *  válido, o review antigo continua o mais recente e a PR seguiria `stale`
 *  pra sempre. */
export const MAX_RE_REVIEW_ATTEMPTS = 2;

export type ReReviewAttempts = Record<string, number>;

/** Decide se ainda cabe uma tentativa pra `pr@sha` e devolve o novo estado.
 *  Puro: quem grava/lê o arquivo é o CLI. */
export function consumeReReviewAttempt(
  state: ReReviewAttempts,
  pr: number,
  sha: string,
  max: number = MAX_RE_REVIEW_ATTEMPTS,
): { allowed: boolean; next: ReReviewAttempts } {
  const key = `${pr}@${sha}`;
  const used = Number.isInteger(state[key]) ? state[key] : 0;
  if (used >= max) return { allowed: false, next: state };
  // Sessão que começa zera as falhas de leitura deste SHA: só as seguidas contam.
  const { [preReviewFailureKey(pr, sha)]: _failures, [preReviewFailureAtKey(pr, sha)]: _at, ...rest } = state;
  return { allowed: true, next: { ...rest, [key]: used + 1 } };
}

// ── Falha antes da sessão de review (#16548) ──────────────────────────────────

/** Falhas de leitura/preparo por PR+SHA antes de desistir do re-review (~10h de cron). */
export const MAX_PRE_REVIEW_FAILURES = 5;

const preReviewFailureKey = (pr: number, sha: string): string => `${pr}@${sha}#leitura`;
/** #16597: quando foi a última falha (epoch em ms). */
const preReviewFailureAtKey = (pr: number, sha: string): string => `${pr}@${sha}#leitura-em`;

/** Puro: cabe re-revisar `pr@sha`? `null` = sim; senão, o motivo de desistir. */
export function reReviewBlockedReason(state: ReReviewAttempts, pr: number, sha: string): string | null {
  if (!consumeReReviewAttempt(state, pr, sha).allowed) return "tentativas esgotadas pra este SHA";
  if ((state[preReviewFailureKey(pr, sha)] ?? 0) >= MAX_PRE_REVIEW_FAILURES) {
    return `${MAX_PRE_REVIEW_FAILURES} falhas de leitura antes da sessão pra este SHA`;
  }
  return null;
}

/** Puro: conta uma falha que impediu a sessão de começar (não gasta tentativa). */
export function addPreReviewFailure(state: ReReviewAttempts, pr: number, sha: string, atMs?: number): ReReviewAttempts {
  const key = preReviewFailureKey(pr, sha);
  const next = { ...state, [key]: (Number.isInteger(state[key]) ? state[key] : 0) + 1 };
  if (atMs !== undefined) next[preReviewFailureAtKey(pr, sha)] = atMs;
  return next;
}

// ── Verificação automática do fix #8445 (não depende de alguém lembrar) ────────

/** 2 ticks do merger (cron de 120m): se a PR está `stale`, sem nenhuma tentativa
 *  registrada e o HEAD já tem mais que isso, o merger NÃO está agindo. */
export const MERGER_SILENT_HOURS = 4;

export interface StaleReviewProbe {
  pr: number;
  headRefName: string;
  currentHeadSha: string | null;
  reviewedHeadSha: string | null;
  headCommittedAt: string | null;
}

export type StaleReviewFindingKind = "re-review-esgotado" | "merger-nao-tenta" | "leitura-falha";

export interface StaleReviewFinding {
  pr: number;
  headRefName: string;
  kind: StaleReviewFindingKind;
  attemptsUsed: number;
  headAgeHours: number | null;
  currentHeadSha: string;
  reviewedHeadSha: string;
}

/**
 * Invariante do #8445: PR com review obsoleto não pode ficar assim. Dois modos
 * de falha, silenciosos sem esta checagem:
 *  - `re-review-esgotado`: o merger re-revisou {MAX} vezes e o SHA atual segue
 *    sem review válido (sessão sai 0 sem postar marcador, marcador malformado…).
 *  - `merger-nao-tenta`: `stale`, zero tentativas e HEAD antigo — o fix não foi
 *    implantado no checkout do cron, o arquivo de estado não grava, ou o merger
 *    está parado. Sem idade legível do HEAD não dá pra afirmar: não alarma.
 *  - `leitura-falha` (#16548): o merger tenta, mas a leitura da PR falha antes
 *    da sessão. No teto de falhas alarma sem depender da idade. Abaixo do teto,
 *    se a última falha já passou de `silentHours` (#16597), o merger parou de
 *    tentar: vale `merger-nao-tenta`.
 * Puro: sem I/O. `attempts` é o conteúdo de data/continuo/re-review-attempts.json.
 */
export function evaluateStaleReviewHealth(
  probes: readonly StaleReviewProbe[],
  attempts: ReReviewAttempts,
  nowIso: string,
  opts: { maxAttempts?: number; silentHours?: number } = {},
): StaleReviewFinding[] {
  const max = opts.maxAttempts ?? MAX_RE_REVIEW_ATTEMPTS;
  const silentHours = opts.silentHours ?? MERGER_SILENT_HOURS;
  const nowMs = Date.parse(nowIso);
  const findings: StaleReviewFinding[] = [];
  for (const p of probes) {
    const s = evaluateReviewStaleness({ currentHeadSha: p.currentHeadSha, reviewedHeadSha: p.reviewedHeadSha });
    if (s.verdict !== "stale" || !p.currentHeadSha || !p.reviewedHeadSha) continue;
    const raw = attempts[`${p.pr}@${p.currentHeadSha}`];
    const attemptsUsed = Number.isInteger(raw) ? raw : 0;
    const committedMs = p.headCommittedAt ? Date.parse(p.headCommittedAt) : NaN;
    const headAgeHours =
      Number.isFinite(committedMs) && Number.isFinite(nowMs) ? Math.max(0, (nowMs - committedMs) / 3_600_000) : null;
    const base = {
      pr: p.pr,
      headRefName: p.headRefName,
      attemptsUsed,
      headAgeHours,
      currentHeadSha: p.currentHeadSha,
      reviewedHeadSha: p.reviewedHeadSha,
    };
    const readFailures = attempts[preReviewFailureKey(p.pr, p.currentHeadSha)] ?? 0;
    const old = headAgeHours !== null && headAgeHours >= silentHours;
    const failedAt = attempts[preReviewFailureAtKey(p.pr, p.currentHeadSha)];
    const quiet = failedAt !== undefined && nowMs - failedAt >= silentHours * 3_600_000;
    if (attemptsUsed >= max) {
      findings.push({ ...base, kind: "re-review-esgotado" });
    } else if (readFailures >= MAX_PRE_REVIEW_FAILURES) {
      findings.push({ ...base, kind: "leitura-falha" });
    } else if (readFailures > 0 && quiet) {
      findings.push({ ...base, kind: "merger-nao-tenta" });
    } else if (readFailures > 0 && old) {
      findings.push({ ...base, kind: "leitura-falha" });
    } else if (attemptsUsed === 0 && headAgeHours !== null && headAgeHours >= silentHours) {
      findings.push({ ...base, kind: "merger-nao-tenta" });
    }
  }
  return findings;
}

export function attemptsFilePath(repoRoot: string): string {
  return `${repoRoot.replace(/[\/]+$/, "")}/data/continuo/re-review-attempts.json`;
}
