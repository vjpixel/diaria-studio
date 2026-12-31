/**
 * scripts/lib/continuo-stuck-pr.ts (#8767)
 *
 * Lógica PURA do "estado terminal" de PR `continuo/*` travada. Achado ao vivo
 * (24/09/2026): 4 PRs paradas 1-2 dias (#8703, #8705, #8754, #8755) porque o
 * laço do contínuo não tinha saída que RESOLVESSE nada:
 *
 *   - o cap de 1 tentativa de CI-fix (#7446 item 3) terminava em
 *     `continuo-escalado`, e o pickup do overnight só mergeia PR LIMPA —
 *     ninguém re-rodava CI, trazia master ou fechava;
 *   - PR rejeitada levava review novo a cada push, cada um achando um
 *     problema diferente (#8703: 8 reviews, 6 rejects) — sem teto;
 *   - PR cuja issue já tinha sido fechada por outro commit do master (#8754,
 *     issue #8665 fechada por `a3d82510`) seguia aberta.
 *
 * `decideStuckPrAction` decide UMA ação por PR, em ordem de precedência. As
 * três saídas de fechamento devolvem a issue à fila (a issue continua
 * aberta, com comentário resumindo o que falhou) — fechar a PR nunca fecha a
 * issue. `update_branch` é a única ação não-terminal e acontece no máximo 1x
 * por PR (marcador), então o laço sempre termina.
 *
 * `refresh_branch` (#12907, decisão do editor no briefing 261113b) é a outra
 * ação não-terminal: PR aprovada (review independente cobrindo o HEAD atual),
 * verde, parada há `STALE_HOURS_BEFORE_ACTION`h+ e atrás do master recebe o
 * master (merge da base pelo `update-branch`, nunca rebase nem force-push)
 * ANTES de conflitar. A auditoria da #12907 mostrou 11 de 20 descartes do
 * contínuo por `close_conflict` em PRs que já tinham `verdict=approve`. O
 * laço termina igual: o commit de merge zera a idade da PR, então a próxima
 * atualização só cabe `STALE_HOURS_BEFORE_ACTION` depois, só se a aprovação cobrir o HEAD novo, e no
 * máximo `REFRESH_CAP` vezes por PR (#13010).
 *
 * `close_deadline` (#16838): nenhuma PR do contínuo rejeitada ou vermelha passa
 * de `STUCK_DEADLINE_HOURS` esperando um conserto que não veio.
 * Fora do refresh, como a decisão manda: retenção por caminho sensível,
 * draft, `bloqueio-execucao` e `retido-para-editor`.
 *
 * @see scripts/continuo-resolve-stuck-prs.ts (I/O: `gh`)
 * @see hermes/scripts/continuo-pr-review.sh (chama o resolvedor antes do laço de review)
 */
import { CI_FIX_ATTEMPTED_LABEL, type CiVerdict } from "./continuo-ci-fixer-eligibility.ts";
import { extractIndependentReviewHeadSha, extractIndependentReviewVerdict } from "./pr-review-authenticity.ts";

/** Label de PR que aguarda triagem humana por construção (rescue, #7484) —
 * nunca tocada aqui. */
export const EXECUTION_BLOCK_LABEL = "bloqueio-execucao";

/**
 * #12460: PR `continuo/*` em draft sem `EXECUTION_BLOCK_LABEL` precisa
 * recebê-la. Draft do contínuo nunca é mergeado sozinho (o resolvedor pula,
 * `gh pr merge` recusa draft): espera o editor, igual ao resgate (#7484).
 * Sem a label, `watch-continuo-health.sh` (que só exclui draft COM a label,
 * #8862) contava a PR como fila parada e abria P1 falso (#12370, PR #12351:
 * draft "por bloqueio de execução" aberto pelo implementador sem a label).
 * Pura: o I/O (aplicar via REST) fica em `continuo-resolve-stuck-prs.ts`.
 */
export function needsDraftBlockLabel(pr: Pick<StuckPrInput, "headRefName" | "isDraft" | "labels">): boolean {
  return pr.headRefName.startsWith("continuo/") && pr.isDraft && !pr.labels.includes(EXECUTION_BLOCK_LABEL);
}

/** Teto de reviews `verdict=reject` antes de fechar a PR. 3 = a PR teve 2
 * chances de conserto depois do 1º reject; a #8703 mostrou que acima disso
 * cada review novo só acha um problema diferente, sem convergir. */
export const REJECT_CAP = 3;

/** PR precisa estar parada (sem commit novo) há pelo menos isto antes de
 * qualquer ação que não seja o superseded-check — dá ao tick do contínuo
 * que está trabalhando nela tempo de terminar, e evita `update-branch`
 * concorrente com um push em andamento. */
export const STALE_HOURS_BEFORE_ACTION = 2;

/** #16838: PR aberta há isto, rejeitada no HEAD atual ou vermelha, e parada,
 * é fechada e a issue volta à fila — mesmo sem 3 rejects ou sem CI-fix. */
export const STUCK_DEADLINE_HOURS = 4;

/** Marcador do comentário que registra o `update-branch` já feito. */
export const UPDATE_BRANCH_MARKER = "<!-- continuo-stuck: update-branch -->";

/** Marcador do comentário do `refresh_branch` (#12907). Diferente do
 * `UPDATE_BRANCH_MARKER` de propósito: aquele limita a 1x o update-branch de
 * PR com CI VERMELHO; um refresh de PR verde não pode gastar essa chance. */
export const REFRESH_BRANCH_MARKER = "<!-- continuo-stuck: refresh-branch -->";

/** #13010 (review): teto de `refresh_branch` por PR. Cada refresh muda o HEAD
 * e dispara um re-review pago (#8445); sem teto, uma PR aprovada que fica
 * parada por outro motivo recebia refresh + re-review a cada ~6h por dias. */
export const REFRESH_CAP = 2;

/** Commit de merge da base que o `update-branch` do GitHub cria. */
const BASE_MERGE_COMMIT_RE = /^Merge branch '(?:master|main)' into /;

/**
 * #13010: quantos refreshes a PR já recebeu — o maior entre os comentários
 * com `REFRESH_BRANCH_MARKER` e os commits de merge da base já na branch
 * (cobre refresh cujo comentário não foi postado). Comentários ilegíveis →
 * `null` (sem sinal legível = não atualiza). Pura.
 */
export function countRefreshes(
  comments: readonly string[] | null,
  commits?: readonly { messageHeadline?: string | null }[] | null,
): number | null {
  if (comments === null) return null;
  const byMarker = comments.filter((b) => b.includes(REFRESH_BRANCH_MARKER)).length;
  const byCommit = (commits ?? []).filter(
    (c) => typeof c.messageHeadline === "string" && BASE_MERGE_COMMIT_RE.test(c.messageHeadline),
  ).length;
  return Math.max(byMarker, byCommit);
}

/**
 * #12907: a PR tem aprovação vigente? Review independente mais recente com
 * `verdict=approve` cujo `head=` cobre o HEAD atual (mesma regra do #6926 que
 * `stuck-approved-pr-alarm.ts` usa). Marcador sem `head=` ou HEAD atual
 * desconhecido não contam: a atualização dispara um re-review pago (o HEAD
 * muda), e sem saber o que foi aprovado não há o que preservar. Pura.
 */
export function hasApprovalForHead(comments: unknown, currentHeadSha: string | null): boolean {
  return hasVerdictForHead(comments, currentHeadSha, "approve");
}

/** #16838: o review independente mais recente tem `verdict` e cobre o HEAD atual. Pura. */
export function hasVerdictForHead(comments: unknown, currentHeadSha: string | null, verdict: "approve" | "reject"): boolean {
  if (extractIndependentReviewVerdict(comments) !== verdict) return false;
  const reviewed = extractIndependentReviewHeadSha(comments);
  if (!reviewed || !currentHeadSha) return false;
  return currentHeadSha.startsWith(reviewed) || reviewed.startsWith(currentHeadSha);
}

export interface StuckPrInput {
  number: number;
  title: string;
  body: string;
  headRefName: string;
  isDraft: boolean;
  labels: readonly string[];
  /** `MERGEABLE` | `CONFLICTING` | `UNKNOWN` (gh pr list `mergeable`). */
  mergeable: string | null;
  ciVerdict: CiVerdict;
  /** Estado de cada issue referenciada como "fecha esta issue". */
  linkedIssues: readonly { number: number; state: "OPEN" | "CLOSED" }[];
  /** Nº de comentários com marcador `continuo-review ... verdict=reject`. */
  rejectCount: number;
  /** Algum comentário já contém `UPDATE_BRANCH_MARKER`. */
  updateBranchDone: boolean;
  /** Commits do master que a branch ainda não tem (`compare.behind_by`);
   * `null` = desconhecido (falha de rede) — nunca lido como 0. */
  behindBy: number | null;
  /** Horas desde o último commit da PR; `null` = desconhecido. */
  hoursSinceLastCommit: number | null;
  /** #12907: review independente aprova o HEAD atual (`hasApprovalForHead`).
   * Ausente/`null` = desconhecido → nunca atualiza. */
  approved?: boolean | null;
  /** #12907: label/marcador `retido-para-editor` (`evaluatePrRetido`).
   * Ausente/`null` = ilegível → tratado como retida (fail-closed). */
  retido?: boolean | null;
  /** #12907: a PR toca caminho sensível (`classifyChangedPaths`). Ausente/`null`
   * = lista de arquivos ilegível → tratado como sensível (fail-closed). */
  sensitive?: boolean | null;
  /** #13010: refreshes já feitos nesta PR (`countRefreshes`). Ausente/`null`
   * = ilegível → não atualiza (fail-closed). */
  refreshCount?: number | null;
  /** #16838: horas desde a abertura da PR; ausente/`null` = desconhecido → sem prazo. */
  hoursOpen?: number | null;
  /** #16838: o review mais recente é `reject` e cobre o HEAD atual. */
  rejectedAtHead?: boolean | null;
  /** #16838: conserto em curso (`CI_FIX_ATTEMPTED_LABEL` aplicada há menos de
   * `STALE_HOURS_BEFORE_ACTION`h, ou claim viva da issue). Ausente/`null` =
   * ilegível → não fecha (fail-closed). */
  recentFix?: boolean | null;
}

export type StuckPrAction =
  | { kind: "skip"; reason: string }
  | { kind: "close_superseded"; issues: number[] }
  | { kind: "close_reject_cap"; rejectCount: number }
  | { kind: "close_conflict" }
  | { kind: "update_branch"; behindBy: number }
  | { kind: "refresh_branch"; behindBy: number }
  | { kind: "close_ci_red" }
  | { kind: "close_deadline"; reason: "reject" | "ci_red" };

const CLOSING_KEYWORD_RE = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|fecha)\s*:?\s+#(\d+)/gi;
/** Casa o grupo entre parênteses logo após o prefixo do título (`fix(#A, #B): ...`,
 * `chore(#A, #B, #C): ...`) — o grupo em si pode conter 1+ issues separadas por
 * vírgula (#8773: título multi-issue como `fix(#8766, #8767)`). */
const TITLE_ISSUE_GROUP_RE = /^[a-z]+\(([^)]*)\)/i;
const TITLE_ISSUE_NUMBER_RE = /#(\d+)/g;
const NEGATED_CLOSE_RE = /N[ÃA]O\s+CLOSES/i;

/** Issues do prefixo do título (`fix(#A, #B): ...`), sem olhar o corpo. */
export function extractTitlePrefixIssues(title: string): number[] {
  const group = TITLE_ISSUE_GROUP_RE.exec(title.trim());
  return group ? [...group[1].matchAll(TITLE_ISSUE_NUMBER_RE)].map((m) => Number(m[1])) : [];
}

/**
 * Issues que a PR declara fechar: `fix(#N)`/`fix(#A, #B, ...)` no título +
 * palavras-chave de fechamento no corpo (`Closes #N`, `Fecha #N`, ...).
 * "REFS #N, NÃO CLOSES" (PR de rescue, #7130) nunca conta — por isso a
 * checagem negativa antes. Pura, ordenada, sem duplicatas.
 */
export function extractLinkedIssues(title: string, body: string): number[] {
  const found = new Set<number>();
  if (!NEGATED_CLOSE_RE.test(body)) {
    for (const n of extractTitlePrefixIssues(title)) found.add(n);
    for (const m of body.matchAll(CLOSING_KEYWORD_RE)) found.add(Number(m[1]));
  }
  return [...found].sort((a, b) => a - b);
}

/** Conta reviews `verdict=reject` pelo marcador estruturado do gate (#6926) —
 * nunca pela prosa "Review automatizado", que qualquer sessão reproduz. */
export function countRejectReviews(commentBodies: readonly string[]): number {
  return commentBodies.filter((b) => /<!-- continuo-review: [^>]*verdict=reject\b/.test(b)).length;
}

function isStale(pr: StuckPrInput): boolean {
  return pr.hoursSinceLastCommit !== null && pr.hoursSinceLastCommit >= STALE_HOURS_BEFORE_ACTION;
}

/**
 * Ordem de precedência (a primeira que casa vence):
 *
 * 1. fora de escopo (não `continuo/*`, draft, `bloqueio-execucao`) → skip.
 * 2. TODAS as issues declaradas já fechadas → `close_superseded` (sem
 *    esperar staleness: o trabalho já está no master).
 * 3. `rejectCount >= REJECT_CAP` + parada → `close_reject_cap`.
 * 4. `CONFLICTING` + parada → `close_conflict` (nenhum ramo do contínuo
 *    resolve conflito: o ci-fixer pula `blocked_by_conflict`).
 * 4b. (#12907) CI `pass` + aprovada no HEAD atual + atrás do master + não
 *    retida + sem caminho sensível + parada + menos de `REFRESH_CAP` refreshes
 *    anteriores → `refresh_branch` (traz o master antes de conflitar).
 * 5. CI `fail` + atrás do master + sem `update-branch` anterior + parada →
 *    `update_branch` (falha pode ser do base; não gasta o cap de CI-fix).
 * 6. CI `fail` + cap de CI-fix gasto + (`update-branch` já feito OU em dia
 *    com o master) + parada → `close_ci_red`.
 * 7. (#16838) aberta há `STUCK_DEADLINE_HOURS`+, parada, não retida, e
 *    rejeitada no HEAD ou com CI `fail` (master já descartado) → `close_deadline`.
 * 8. resto → skip (inclui CI `fail` ainda sem tentativa: é do ci-fixer §3b).
 *
 * Nenhum `close_*` vale para PR retida (`retido !== false`) nem com conserto
 * recente (`recentFix !== false`).
 */
export function decideStuckPrAction(pr: StuckPrInput): StuckPrAction {
  const action = pickStuckPrAction(pr);
  if (!action.kind.startsWith("close_")) return action;
  if (pr.retido !== false) return { kind: "skip", reason: `retido-para-editor (ou retenção ilegível): ${action.kind} não se aplica` };
  if (pr.recentFix !== false) return { kind: "skip", reason: `conserto recente (ou ilegível): ${action.kind} adiado` };
  return action;
}

function pickStuckPrAction(pr: StuckPrInput): StuckPrAction {
  if (!pr.headRefName.startsWith("continuo/")) return { kind: "skip", reason: "branch fora de continuo/*" };
  if (pr.isDraft) return { kind: "skip", reason: "draft (triagem humana por construção)" };
  if (pr.labels.includes(EXECUTION_BLOCK_LABEL)) return { kind: "skip", reason: `label ${EXECUTION_BLOCK_LABEL}` };

  if (pr.linkedIssues.length > 0 && pr.linkedIssues.every((i) => i.state === "CLOSED")) {
    return { kind: "close_superseded", issues: pr.linkedIssues.map((i) => i.number) };
  }

  if (!isStale(pr)) return { kind: "skip", reason: `commit há menos de ${STALE_HOURS_BEFORE_ACTION}h (ou idade desconhecida)` };

  if (pr.rejectCount >= REJECT_CAP) return { kind: "close_reject_cap", rejectCount: pr.rejectCount };

  if (pr.mergeable === "CONFLICTING") return { kind: "close_conflict" };

  if (shouldRefreshBranch(pr)) return { kind: "refresh_branch", behindBy: pr.behindBy as number };

  const pastDeadline = typeof pr.hoursOpen === "number" && pr.hoursOpen >= STUCK_DEADLINE_HOURS;
  if (pastDeadline && pr.rejectedAtHead === true) return { kind: "close_deadline", reason: "reject" };

  if (pr.ciVerdict !== "fail") return { kind: "skip", reason: `CI ${pr.ciVerdict}` };

  if (!pr.updateBranchDone && pr.behindBy !== null && pr.behindBy > 0) {
    return { kind: "update_branch", behindBy: pr.behindBy };
  }

  const ciFixSpent = pr.labels.includes(CI_FIX_ATTEMPTED_LABEL);
  const baseRuledOut = pr.updateBranchDone || pr.behindBy === 0;
  if (ciFixSpent && baseRuledOut) return { kind: "close_ci_red" };
  if (pastDeadline && baseRuledOut) return { kind: "close_deadline", reason: "ci_red" };

  return { kind: "skip", reason: ciFixSpent ? "atrás do master desconhecido" : "CI-fix ainda não tentado (ci-fixer §3b)" };
}

/**
 * #12907: condições do `refresh_branch`, todas obrigatórias e todas
 * fail-closed (desconhecido = não atualiza). Chamada depois do skip por
 * staleness e do `close_conflict` em `decideStuckPrAction`.
 */
function shouldRefreshBranch(pr: StuckPrInput): boolean {
  if (pr.ciVerdict !== "pass") return false;
  if (pr.approved !== true) return false;
  if (pr.retido !== false) return false;
  if (pr.sensitive !== false) return false;
  if (typeof pr.refreshCount !== "number" || pr.refreshCount >= REFRESH_CAP) return false;
  return pr.behindBy !== null && pr.behindBy > 0;
}

/** Comentário do `refresh_branch` (#12907). */
export function buildRefreshComment(behindBy: number): string {
  return `Resolvedor de PRs travadas (#12907): PR aprovada e verde, parada há ${STALE_HOURS_BEFORE_ACTION}h+ e ${behindBy} commit(s) atrás do master — master trazido pra branch (update-branch, merge da base) antes de conflitar. O HEAD mudou, então o review e o CI rodam de novo antes do merge.\n\n${REFRESH_BRANCH_MARKER}`;
}

/** Comentário de fechamento da PR — explica o motivo e que a issue volta à fila. */
export function buildCloseComment(action: StuckPrAction, pr: Pick<StuckPrInput, "linkedIssues">): string {
  const open = pr.linkedIssues.filter((i) => i.state === "OPEN").map((i) => `#${i.number}`);
  const back = open.length > 0 ? ` A issue (${open.join(", ")}) segue aberta e volta à fila com o histórico desta PR.` : "";
  switch (action.kind) {
    case "close_superseded":
      return `Fechada pelo resolvedor de PRs travadas (#8767): as issues declaradas (${action.issues.map((n) => `#${n}`).join(", ")}) já foram fechadas por outro commit do master — superseded.`;
    case "close_reject_cap":
      return `Fechada pelo resolvedor de PRs travadas (#8767): ${action.rejectCount} reviews \`verdict=reject\` sem convergir (teto ${REJECT_CAP}).${back}`;
    case "close_conflict":
      return `Fechada pelo resolvedor de PRs travadas (#8767): conflito com o master e nenhum commit novo há ${STALE_HOURS_BEFORE_ACTION}h+.${back}`;
    case "close_ci_red":
      return `Fechada pelo resolvedor de PRs travadas (#8767): CI segue vermelho depois da tentativa de conserto (\`${CI_FIX_ATTEMPTED_LABEL}\`) e com a branch em dia com o master — a falha é desta PR, não do base.${back}`;
    case "close_deadline":
      return `Fechada pelo resolvedor de PRs travadas (#16838): aberta há ${STUCK_DEADLINE_HOURS}h+, ${action.reason === "reject" ? "com `verdict=reject` no commit atual" : "com o CI vermelho"} e sem commit novo há ${STALE_HOURS_BEFORE_ACTION}h+.${back}`;
    default:
      return "";
  }
}

/** Comentário na issue quando a PR dela é fechada sem merge. */
export function buildIssueRequeueComment(prNumber: number, action: StuckPrAction): string {
  return `PR #${prNumber} fechada sem merge pelo resolvedor de PRs travadas (#8767, motivo: \`${action.kind}\`). A issue volta à fila — leia os reviews daquela PR antes de reimplementar, pra não repetir os mesmos achados.`;
}
