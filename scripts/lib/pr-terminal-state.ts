/**
 * pr-terminal-state.ts (#5831)
 *
 * Gate mecânico para o achado ao vivo da rodada `/diaria-develop` 260820:
 * nem `/diaria-develop` nem `/diaria-overnight` confirmam, antes de escrever
 * o relatório final (Fase 2), que TODO PR aberto por branches desta sessão
 * chegou a um estado terminal (mergeado ou fechado sem merge). O fluxo
 * dependia inteiramente do coordenador "lembrar" de voltar e checar cada PR
 * dispatchado — se ele fosse interrompido por pivot de escopo ou
 * compactação de contexto no meio do fluxo review→merge, o PR ficava órfão,
 * sem sinal de erro, sem timeout (achado: PR #5823, issue #5815, ~4h aberto,
 * CI verde, 0 reviews, nunca mergeado, sem ninguém notar).
 *
 * O I/O (ler `plan.json`, chamar `gh pr list`) fica no entrypoint CLI
 * (`scripts/check-pr-terminal-state.ts`) — este módulo só decide, a partir
 * de dados já buscados, se há divergência. Mesmo padrão de
 * `scripts/lib/overnight-comment-coverage.ts`/`scripts/lib/state-changed-tracker.ts`.
 *
 * ## Os dois cenários cobertos
 *
 * 1. **PR registrado em `plan.json` (campo `pr` de alguma issue) que segue
 *    aberto no GitHub sem status terminal-de-PR correspondente.** Uma issue
 *    pode estar `pendente`/`elegivel`/`pulada` — estados válidos DURANTE a
 *    sessão — mas na Fase 2 (fechamento da rodada) todo PR que a sessão
 *    abriu já deveria ter sido mergeado ou fechado sem merge. `mergeada` e
 *    `draft-ci-vermelho` (handoff intencional — PR fica aberto de propósito
 *    pro overnight seguinte pegar, ver `.claude/skills/diaria-develop/SKILL.md`
 *    § "'Nenhuma issue aberta' = estado terminal") são os dois status que já
 *    existem no schema e dizem "o coordenador sabe o que aconteceu com este
 *    PR". Nenhum dos dois presentes, e o PR segue aberto no GitHub →
 *    divergência: `registered-not-terminal`.
 *
 * 2. **PR aberto por branch com prefixo `develop/`/`overnight/`/`fix/`
 *    que não está sequer registrado no `plan.json`** (o caso real do
 *    #5823/#5815: a issue #5815 nunca recebeu o número do PR de volta,
 *    porque a sessão foi interrompida por compactação antes de fechar o
 *    loop). Não dá pra confirmar autoria com certeza só pelo nome do branch
 *    (outra sessão pode usar o mesmo prefixo em paralelo, #5156) — por isso
 *    isto NUNCA vira "divergência confirmada" igual ao cenário 1, e sim
 *    `unregistered-branch-candidate`: candidato pra revisão humana, listado
 *    separadamente no relatório em vez de bloqueado com a mesma certeza.
 *    **Desde o #10430 candidato não reprova o gate** (`status: "candidates"`,
 *    CLI `exit 0` com aviso): na rodada 261018 o gate listou PRs `overnight/*`
 *    de OUTRAS sessões e por isso nunca ficou verde — erro é só o cenário 1.
 *
 * ## PR retida para o editor (#10430, #16207)
 *
 * PR deliberadamente retida (`retido-para-editor`, #10278 — label na PR ou
 * marcador `<!-- retido-para-editor -->` no corpo) é handoff terminal da
 * rodada: segue aberta de propósito até o editor decidir. Quem prova a
 * retenção é o sinal lido ao vivo da PR (`labels`/`body` do `gh pr list`, via
 * `evaluatePrRetido`), com qualquer status no plano (rodada 261018: issue
 * `pulada`, PR retida no GitHub).
 *
 * O status `retida-para-editor` do `plan.json` sozinho NÃO basta (#16207): os
 * gates de merge leem só a PR, nunca o plano, e a #16196 foi mergeada pelo
 * contínuo quando devia esperar. Status no plano + PR aberta sem sinal legível
 * é divergência (`retidaSemSinal`), inclusive em lote em que outra issue diz
 * `mergeada`/`draft-ci-vermelho`/`fechada-sem-merge`: basta uma issue dizer
 * que a PR espera o editor. Sinal ilegível (`retido: null`) NÃO conta: a
 * direção segura é reportar.
 *
 * ## PR alheia confirmada (#10439)
 *
 * Duas rodadas overnight concorrentes (suportado desde #6328): a que termina
 * antes via os PRs em voo da outra como candidatos. Um candidato vira
 * `alienConfirmed` (só informativo, nunca candidato) quando a autoria alheia
 * é CONFIRMADA por um de dois sinais — nunca pelo nome do branch sozinho:
 * (a) o número da PR está em `plan.json.alien_prs_confirmed` (confirmação
 * manual do coordenador, antes ignorada pelo gate), ou (b) a issue do branch
 * `fix-{N}` está reivindicada por OUTRA sessão viva do `session-registry`
 * (cruzamento feito no CLI). Lote (`batch-…`) não carrega número no branch:
 * só (a) o confirma. Nunca `known_worktrees` — ver `foreignClaimedIssues`.
 *
 * ## Multi-repo (#10618, fatia 3)
 *
 * O PR de uma issue mora no repo DELA (decisão da #10618: worktree, CI e
 * merge seguem o repo de origem). Uma entrada `"vjpixel/diaria-design#21"`
 * com `pr: 23` aponta pro PR #23 do diaria-design — nunca pro #23 do studio.
 * Por isso todo cruzamento aqui é por `owner/repo#N`: `OpenPrLike.repo`
 * (ausente = diaria-studio) diz de qual repo veio cada PR aberto, e a entrada
 * do plano dá o repo pela própria identidade (`issueKeyOfPlanEntry`).
 * Entrada de identidade desconhecida (`repo` ilegível) não é cruzada com
 * nenhum repo — o CLI avisa. `alien_prs_confirmed` aceita número (PR do
 * studio, como sempre) e `"owner/repo#N"`.
 */

import { evaluatePrRetido } from "./pr-retido-para-editor.ts";
import { DEFAULT_ISSUE_REPO, normalizeRepoSlug } from "./issue-repos.ts";
import {
  claimKeysOf,
  issueKeyOfPlanEntry,
  issueNumberInRepo,
  repoOfIssueKey,
  toIssueKey,
  type IssueKey,
} from "./issue-key.ts";

/** Repo de um PR aberto — `repo` ausente/ilegível é o diaria-studio (o
 * `gh pr list` sem `-R` de sempre). */
export function repoOfOpenPr(pr: Pick<OpenPrLike, "repo">): string {
  return normalizeRepoSlug(pr.repo ?? "") ?? DEFAULT_ISSUE_REPO;
}

/**
 * #10618 (fatia 3): repo do PR registrado numa entrada do plano — o repo da
 * issue (`issueKeyOfPlanEntry`). Entrada sem número legível mas também sem
 * `repo`/`ref` é do diaria-studio (o legado: só o `pr` importa aqui). Entrada
 * com `repo`/`ref` ilegível devolve `null` — não dá pra saber o repo do PR.
 */
export function prRepoOfPlanEntry(entry: PlanIssueWithPrLike): string | null {
  const key = issueKeyOfPlanEntry(entry);
  if (key) return repoOfIssueKey(key);
  const e = entry as { repo?: unknown; ref?: unknown };
  return e.repo === undefined && e.ref === undefined ? DEFAULT_ISSUE_REPO : null;
}

/** `owner/repo#N` de um PR (mesmo formato de issue — PR e issue dividem a
 * numeração do repo). `null` quando repo/número não formam chave válida. */
function prKey(repo: string, pr: number): IssueKey | null {
  return toIssueKey({ repo, number: pr });
}

function comparePrs(a: { repo?: string; pr: number }, b: { repo?: string; pr: number }): number {
  const ra = a.repo ?? DEFAULT_ISSUE_REPO;
  const rb = b.repo ?? DEFAULT_ISSUE_REPO;
  if (ra !== rb) {
    if (ra === DEFAULT_ISSUE_REPO) return -1;
    if (rb === DEFAULT_ISSUE_REPO) return 1;
    return ra < rb ? -1 : 1;
  }
  return a.pr - b.pr;
}

/** Shape mínimo de uma entrada de `gh pr list --json headRefName,number,createdAt`. */
export interface OpenPrLike {
  number: number;
  headRefName?: string | null;
  createdAt?: string | null;
  /** `labels` cru do `gh pr list --json labels` (#10430) — opcional: ausente
   * = sem informação de retenção, nunca "retida". */
  labels?: unknown;
  /** `body` cru do `gh pr list --json body` (#10430). */
  body?: unknown;
  /** #10618 (fatia 3): repo de onde o PR veio (`owner/repo`). Ausente = o
   * diaria-studio (o `gh pr list` sem `-R` de sempre). O CLI preenche nos PRs
   * buscados com `-R` de outro repo. */
  repo?: string;
}

/** `true` só quando a PR carrega o sinal `retido-para-editor` (#10278) de
 * forma legível. Labels ausentes/ilegíveis → `false` (ver docblock). */
export function isPrRetidaParaEditor(pr: OpenPrLike): boolean {
  if (pr.labels === undefined) return false;
  return evaluatePrRetido({ labels: pr.labels, body: pr.body }).retido === true;
}

/** Shape mínimo de uma entrada de `plan.json.issues` relevante aqui — já
 * normalizada via `normalizeIssues` (`./plan-issues-normalize.ts`) pelo
 * chamador, agnóstica de array (overnight) vs dict (develop). */
export interface PlanIssueWithPrLike {
  number: number;
  status?: string;
  pr?: number;
  [key: string]: unknown;
}

/**
 * #17294: a entrada cita a PR aberta de OUTRA lane e a rodada a deixou com o
 * dono ou esperando o CI. Com `merge-via-gate2`/`despachar-fixer` a rodada
 * ASSUMIU a PR (#12950) e ela segue cobrada; sem `orphan_action` gravado
 * também, porque não dá para saber.
 */
export function isPrLeftToItsLane(entry: { status?: unknown; motivo?: unknown; orphan_action?: unknown }): boolean {
  return entry.status === "pulada" && entry.motivo === "pr-em-voo" &&
    (entry.orphan_action === "editor" || entry.orphan_action === "aguardar-ci");
}

/** Status de issue que atestam "o coordenador sabe o que aconteceu com o PR
 * desta issue" — o PR pode legitimamente seguir aberto no GitHub com
 * qualquer um destes (`draft-ci-vermelho`) ou já ter sido fechado
 * (`mergeada`, `fechada-sem-merge` — este último ainda não usado em
 * nenhuma skill hoje, mas é o literal citado na issue #5831 como o par de
 * `mergeada`; incluído aqui pra o schema já aceitar o dia em que alguma
 * skill passar a gravá-lo). `retida-para-editor` (#10430): PR deliberadamente
 * retida para o editor (#10278) — handoff terminal da UNIDADE (também é o que
 * `plan-record-merge.ts` lê). No gate de PR aberta ele só vale junto do sinal
 * na própria PR (#16207, ver `findRegisteredNotTerminal`). */
export const PR_ACCOUNTED_STATUSES: ReadonlySet<string> = new Set([
  "mergeada",
  "draft-ci-vermelho",
  "fechada-sem-merge",
  "retida-para-editor",
]);

/** Prefixos de branch usados pelas 3 skills desta linha (overnight/develop/
 * continuo — `continuo` reusa `overnight/`, ver `context/overnight-dispatch-rules.md`
 * item 2) mais o `fix/` legado citado explicitamente na issue #5831. */
export const SESSION_BRANCH_PREFIXES: readonly string[] = ["develop/", "overnight/", "fix/"];

type PrTerminalDivergenceKind = "registered-not-terminal" | "unregistered-branch-candidate";

export interface RegisteredNotTerminalDivergence {
  kind: "registered-not-terminal";
  pr: number;
  /** #10618 (fatia 3): repo do PR (e das issues), só quando NÃO é o
   * diaria-studio — ausente = studio, o shape de sempre. */
  repo?: string;
  /** Todas as issues do plano que apontam pra este PR (lote = >1), com o
   * número no repo delas (`repo`). */
  issueNumbers: number[];
  /** Status já registrado para essas issues, na mesma ordem — `undefined`
   * quando a issue não tem `status`. Útil pro relatório mostrar "estava em
   * X, não Y". */
  statuses: Array<string | undefined>;
  /** #16207: presente quando o plano diz `retida-para-editor` e a PR aberta
   * não tem label nem marcador legíveis — o remédio é aplicar a label. */
  retidaSemSinal?: true;
}

export interface UnregisteredBranchCandidate {
  kind: "unregistered-branch-candidate";
  pr: number;
  /** #10618 (fatia 3): repo do PR, só quando NÃO é o diaria-studio. */
  repo?: string;
  headRefName: string;
  /** #10430: a PR já está retida para o editor (#10278) — informativo pro relatório. */
  retida?: boolean;
}

type PrTerminalDivergence = RegisteredNotTerminalDivergence | UnregisteredBranchCandidate;

export interface PrTerminalStateVerdict {
  /** `divergent` = cenário 1 (erro, CLI `exit 1`); `candidates` = só cenário 2
   * (aviso, CLI `exit 0`, #10430); `ok` = nada a reportar (PRs alheias
   * confirmadas, #10439, não mudam o status). */
  status: "ok" | "candidates" | "divergent";
  registeredNotTerminal: RegisteredNotTerminalDivergence[];
  unregisteredCandidates: UnregisteredBranchCandidate[];
  /** #10439: candidatos cuja autoria alheia foi confirmada — informativo. */
  alienConfirmed: AlienConfirmedPr[];
  /** #10618 (fatia 3): PRs registrados em repo NÃO consultado — não mudam o
   * `status` (o gate não tem como afirmar divergência), mas o CLI nunca dá
   * "ok" sem ressalva quando há repo não consultado. */
  notEvaluated: RegisteredUnevaluatedPr[];
}

/** #10439: sinais de autoria alheia confirmada. */
export interface AlienEvidence {
  /** `plan.json.alien_prs_confirmed` (números de PR) — número é sempre PR
   * do diaria-studio, só casa candidato do studio (#10618). */
  confirmedPrs?: ReadonlySet<number>;
  /** #10618 (fatia 3): `alien_prs_confirmed` como `owner/repo#N`
   * (`readAlienPrKeysConfirmed`) — casa PR de qualquer repo. */
  confirmedPrKeys?: ReadonlySet<IssueKey>;
  /** Issues reivindicadas por OUTRA sessão viva (`foreignClaimedIssues`),
   * casadas pelo branch `fix-{N}` do PR — número = diaria-studio, só casa
   * candidato do studio. */
  liveForeignClaimedIssues?: ReadonlySet<number>;
  /** #10618 (fatia 3): o mesmo como `IssueKey` (`foreignClaimedIssueKeys`),
   * casado pelo branch `fix-{N}` + repo do PR — cobre outro repo. */
  liveForeignClaimedKeys?: ReadonlySet<IssueKey>;
}

export interface AlienConfirmedPr {
  pr: number;
  /** #10618 (fatia 3): repo do PR, só quando NÃO é o diaria-studio. */
  repo?: string;
  headRefName: string;
  source: "plan-alien_prs_confirmed" | "session-registry";
}

/** Lê `alien_prs_confirmed` do plano cru — só inteiros positivos; qualquer
 * outra forma vira conjunto vazio (nunca lança). */
export function readAlienPrsConfirmed(planRaw: unknown): Set<number> {
  const out = new Set<number>();
  if (!planRaw || typeof planRaw !== "object") return out;
  const v = (planRaw as Record<string, unknown>).alien_prs_confirmed;
  if (!Array.isArray(v)) return out;
  for (const n of v) if (typeof n === "number" && Number.isInteger(n) && n > 0) out.add(n);
  return out;
}

/** #10618 (fatia 3): `alien_prs_confirmed` como chaves `owner/repo#N` — aceita
 * número (PR do diaria-studio) e string `owner/repo#N`/URL de PR. Forma
 * ilegível é descartada (nunca lança). */
export function readAlienPrKeysConfirmed(planRaw: unknown): Set<IssueKey> {
  const out = new Set<IssueKey>();
  if (!planRaw || typeof planRaw !== "object") return out;
  const v = (planRaw as Record<string, unknown>).alien_prs_confirmed;
  if (!Array.isArray(v)) return out;
  for (const item of v) {
    const key = typeof item === "number" || typeof item === "string" ? toIssueKey(item) : null;
    if (key) out.add(key);
  }
  return out;
}

/** Shape mínimo de uma sessão do `session-registry` (`listActiveSessions`). */
export interface LiveSessionLike {
  sessionId?: string;
  stale?: boolean;
  /** Claims vigentes (`ActiveSessionRecord.claimed_issues_effective`). */
  claimed_issues_effective?: number[];
  /** #10618 — claims vigentes de OUTRO repo (`owner/repo#N`). */
  claimed_foreign_issues_effective?: string[];
}

/**
 * Pure (#10439): issues reivindicadas por sessões vivas (não-stale)
 * DIFERENTES de `ownSessionId` — e não também pela própria. O claim é o
 * sinal POR SESSÃO que o overnight grava antes de cada dispatch
 * (`claim-issue`, #5156). **Nunca `known_worktrees`**: aquele campo é a foto
 * GLOBAL dos worktrees do repo (#7722), igual em toda sessão da máquina —
 * usá-lo rotularia como alheio o PR esquecido DESTA rodada (o caso #5823)
 * sempre que outra sessão estivesse viva. Sem `ownSessionId` (plano legado
 * sem `session_id`) devolve vazio: sem saber qual é a própria, nada é
 * confirmável.
 */
export function foreignClaimedIssues(
  sessions: readonly LiveSessionLike[],
  ownSessionId: string | undefined,
): Set<number> {
  const out = new Set<number>();
  if (!ownSessionId) return out;
  const own = new Set<number>();
  for (const s of sessions) {
    if (s.sessionId === ownSessionId) for (const n of s.claimed_issues_effective ?? []) own.add(n);
  }
  for (const s of sessions) {
    if (s.stale || !s.sessionId || s.sessionId === ownSessionId) continue;
    for (const n of s.claimed_issues_effective ?? []) if (!own.has(n)) out.add(n);
  }
  return out;
}

/**
 * #10618 (fatia 3): como `foreignClaimedIssues`, mas em `IssueKey` e
 * incluindo as claims de outro repo (`claimKeysOf`) — a design#21 de outra
 * sessão confirma o PR `develop/fix-21-*` do diaria-design, nunca o do studio.
 */
export function foreignClaimedIssueKeys(
  sessions: readonly LiveSessionLike[],
  ownSessionId: string | undefined,
): Set<IssueKey> {
  const out = new Set<IssueKey>();
  if (!ownSessionId) return out;
  const own = new Set<IssueKey>();
  for (const s of sessions) if (s.sessionId === ownSessionId) for (const k of claimKeysOf(s)) own.add(k);
  for (const s of sessions) {
    if (s.stale || !s.sessionId || s.sessionId === ownSessionId) continue;
    for (const k of claimKeysOf(s)) if (!own.has(k)) out.add(k);
  }
  return out;
}

/** Pure: issue de um branch de unidade solo (`{overnight,develop,continuo}/{fix,feat,blast}-{N}[-…]`), ou `null`.
 * `feat-N`/`blast-N` (#10548) são convenções do develop (`blast` = cat. D), já reconhecidas por
 * `branchDeclaredIssueNumbers` em `issue-open-pr-check.ts`. Branch fundida (`fix-N-M-slug`) devolve só o 1º N. */
export function issueFromBranch(ref: string): number | null {
  const m = /^(?:overnight|develop|continuo)\/(?:fix|feat|blast)-(\d+)(?:-|$)/.exec(ref);
  return m ? Number(m[1]) : null;
}

/** Pure (#10439): separa os candidatos com autoria alheia confirmada. */
export function partitionAlienCandidates(
  candidates: UnregisteredBranchCandidate[],
  evidence: AlienEvidence = {},
): { candidates: UnregisteredBranchCandidate[]; alienConfirmed: AlienConfirmedPr[] } {
  const remaining: UnregisteredBranchCandidate[] = [];
  const alienConfirmed: AlienConfirmedPr[] = [];
  for (const c of candidates) {
    // #10618 (fatia 3): número (PR/issue) só confirma candidato do studio;
    // chave `owner/repo#N` confirma candidato do repo dela.
    const repo = c.repo ?? DEFAULT_ISSUE_REPO;
    const isStudio = repo === DEFAULT_ISSUE_REPO;
    const branchIssue = issueFromBranch(c.headRefName);
    const base = { pr: c.pr, ...(c.repo ? { repo: c.repo } : {}), headRefName: c.headRefName };
    const ck = prKey(repo, c.pr);
    const bk = branchIssue !== null ? prKey(repo, branchIssue) : null;
    if ((isStudio && evidence.confirmedPrs?.has(c.pr)) || (ck !== null && evidence.confirmedPrKeys?.has(ck))) {
      alienConfirmed.push({ ...base, source: "plan-alien_prs_confirmed" });
    } else if (
      branchIssue !== null &&
      ((isStudio && evidence.liveForeignClaimedIssues?.has(branchIssue)) ||
        (bk !== null && evidence.liveForeignClaimedKeys?.has(bk)))
    ) {
      alienConfirmed.push({ ...base, source: "session-registry" });
    } else {
      remaining.push(c);
    }
  }
  return { candidates: remaining, alienConfirmed };
}

/**
 * Pure: entre os PRs abertos no GitHub, devolve os que aparecem em
 * `plan.json` (campo `pr` de ≥1 issue) mas SEM nenhuma issue associada
 * carregando um status de `PR_ACCOUNTED_STATUSES`. PR com o sinal
 * `retido-para-editor` é aceita com qualquer status; status
 * `retida-para-editor` sem o sinal é divergência (#16207). PR aberto que não
 * aparece em nenhuma issue do plano NÃO entra aqui — é candidato do
 * cenário 2 (`findUnregisteredBranchCandidates`), tratado separadamente.
 */
type RegisteredPrGroup = {
  repo: string;
  pr: number;
  issues: Array<{ entry: PlanIssueWithPrLike; key: IssueKey | null }>;
};

/** PRs registrados no plano (`pr` de ≥1 entrada), agrupados por
 * `owner/repo#N` do PR — o repo é o da issue (`prRepoOfPlanEntry`). Entrada
 * de identidade desconhecida fica de fora (não dá pra saber de qual repo é o
 * PR — nunca cai no studio por omissão). */
function groupRegisteredPrs(planIssues: readonly PlanIssueWithPrLike[]): Map<IssueKey, RegisteredPrGroup> {
  const byPr = new Map<IssueKey, RegisteredPrGroup>();
  for (const issue of planIssues) {
    if (typeof issue.pr !== "number" || !Number.isFinite(issue.pr)) continue;
    const repo = prRepoOfPlanEntry(issue);
    if (!repo) continue;
    const k = prKey(repo, issue.pr);
    if (!k) continue;
    const group = byPr.get(k) ?? { repo, pr: issue.pr, issues: [] };
    group.issues.push({ entry: issue, key: issueKeyOfPlanEntry(issue) });
    byPr.set(k, group);
  }
  return byPr;
}

function issueNumbersOf(group: RegisteredPrGroup): number[] {
  return group.issues
    .map(({ key }) => (key ? issueNumberInRepo(key) : null))
    .filter((n): n is number => n !== null)
    .sort((a, b) => a - b);
}

/** #10618 (fatia 3): PR registrado num repo que o gate NÃO conseguiu
 * consultar (fora da allowlist, ou `gh pr list -R` falhou). */
export interface RegisteredUnevaluatedPr {
  pr: number;
  repo: string;
  /** Números das issues do plano que apontam pra este PR, no repo delas. */
  issueNumbers: number[];
}

/**
 * Pure (#10618, fatia 3): PRs registrados no plano cujo repo está em
 * `unevaluatedRepos`. Sem a lista de PRs abertos daquele repo, a ausência do
 * PR em `openPrs` NÃO quer dizer "fechado" — estes ficam fora de
 * `findRegisteredNotTerminal` e voltam aqui pro CLI listar como NÃO
 * avaliados (nunca como ok).
 */
export function findRegisteredInUnevaluatedRepos(
  planIssues: readonly PlanIssueWithPrLike[],
  unevaluatedRepos: ReadonlySet<string>,
): RegisteredUnevaluatedPr[] {
  const out: RegisteredUnevaluatedPr[] = [];
  for (const group of groupRegisteredPrs(planIssues).values()) {
    if (!unevaluatedRepos.has(group.repo)) continue;
    out.push({ pr: group.pr, repo: group.repo, issueNumbers: issueNumbersOf(group) });
  }
  return out.sort(comparePrs);
}

export function findRegisteredNotTerminal(
  openPrs: OpenPrLike[],
  planIssues: PlanIssueWithPrLike[],
  unevaluatedRepos: ReadonlySet<string> = new Set(),
): RegisteredNotTerminalDivergence[] {
  // #10618 (fatia 3): PR identificado por `owner/repo#N` — o PR #23 do
  // diaria-design e o #23 do studio são PRs diferentes.
  const openPrKeys = new Set<IssueKey>();
  const retidaPrKeys = new Set<IssueKey>();
  for (const p of openPrs) {
    if (typeof p.number !== "number" || !Number.isFinite(p.number)) continue;
    const k = prKey(repoOfOpenPr(p), p.number);
    if (!k) continue;
    openPrKeys.add(k);
    if (isPrRetidaParaEditor(p)) retidaPrKeys.add(k);
  }

  const out: RegisteredNotTerminalDivergence[] = [];
  for (const [k, group] of groupRegisteredPrs(planIssues)) {
    const { repo, pr, issues } = group;
    // Repo não consultado (#10618): ausência em `openPrs` não prova
    // "fechado" — fica pra `findRegisteredInUnevaluatedRepos`.
    if (unevaluatedRepos.has(repo)) continue;
    if (!openPrKeys.has(k)) continue; // PR já fechado/mergeado no GitHub — nada a checar aqui
    if (retidaPrKeys.has(k)) continue; // #10430: retida no GitHub = handoff terminal
    if (issues.every(({ entry }) => isPrLeftToItsLane(entry))) continue; // #17294
    // #16207: o status no plano não segura o merge (os gates leem só a PR).
    const retidaSemSinal = issues.some(({ entry }) => entry.status === "retida-para-editor");
    const accounted = issues.some(
      ({ entry }) => typeof entry.status === "string" && PR_ACCOUNTED_STATUSES.has(entry.status),
    );
    if (accounted && !retidaSemSinal) continue;
    out.push({
      kind: "registered-not-terminal",
      pr,
      ...(repo !== DEFAULT_ISSUE_REPO ? { repo } : {}),
      issueNumbers: issueNumbersOf(group),
      statuses: issues.map(({ entry }) => entry.status),
      ...(retidaSemSinal ? { retidaSemSinal: true as const } : {}),
    });
  }
  return out.sort(comparePrs);
}

/**
 * Pure: entre os PRs abertos no GitHub cujo branch bate com um dos
 * `SESSION_BRANCH_PREFIXES`, devolve os que NÃO aparecem registrados em
 * nenhuma issue do plano (campo `pr`). São candidatos — não divergência
 * confirmada, ver docblock do módulo — porque o nome do branch sozinho não
 * confirma autoria desta sessão (#5156, múltiplas sessões coexistem).
 */
export function findUnregisteredBranchCandidates(
  openPrs: OpenPrLike[],
  planIssues: PlanIssueWithPrLike[],
  branchPrefixes: readonly string[] = SESSION_BRANCH_PREFIXES,
): UnregisteredBranchCandidate[] {
  // #10618 (fatia 3): registro por `owner/repo#N` do PR (repo da issue). Uma
  // entrada de identidade desconhecida não registra PR em repo nenhum.
  const registeredPrKeys = new Set<IssueKey>(groupRegisteredPrs(planIssues).keys());

  const out: UnregisteredBranchCandidate[] = [];
  for (const pr of openPrs) {
    if (typeof pr.number !== "number" || !Number.isFinite(pr.number)) continue;
    const repo = repoOfOpenPr(pr);
    const k = prKey(repo, pr.number);
    if (k !== null && registeredPrKeys.has(k)) continue;
    const ref = pr.headRefName ?? "";
    if (!branchPrefixes.some((prefix) => ref.startsWith(prefix))) continue;
    const candidate: UnregisteredBranchCandidate = {
      kind: "unregistered-branch-candidate",
      pr: pr.number,
      ...(repo !== DEFAULT_ISSUE_REPO ? { repo } : {}),
      headRefName: ref,
    };
    if (isPrRetidaParaEditor(pr)) candidate.retida = true;
    out.push(candidate);
  }
  return out.sort(comparePrs);
}

/**
 * Pure: veredito combinado — roda os dois checadores acima e agrega.
 * `status: "divergent"` se houver ≥1 divergência confirmada (cenário 1);
 * senão `"candidates"` se houver ≥1 candidato (cenário 2, #10430); senão `"ok"`.
 */
export function checkPrTerminalState(
  openPrs: OpenPrLike[],
  planIssues: PlanIssueWithPrLike[],
  branchPrefixes: readonly string[] = SESSION_BRANCH_PREFIXES,
  alienEvidence: AlienEvidence = {},
  /** #10618 (fatia 3): repos cujos PRs abertos NÃO foram buscados (fora da
   * allowlist, `gh` falhou) — PR registrado neles vai pra `notEvaluated`. */
  unevaluatedRepos: ReadonlySet<string> = new Set(),
): PrTerminalStateVerdict {
  const registeredNotTerminal = findRegisteredNotTerminal(openPrs, planIssues, unevaluatedRepos);
  const notEvaluated = findRegisteredInUnevaluatedRepos(planIssues, unevaluatedRepos);
  const { candidates: unregisteredCandidates, alienConfirmed } = partitionAlienCandidates(
    findUnregisteredBranchCandidates(openPrs, planIssues, branchPrefixes),
    alienEvidence,
  );
  const status: PrTerminalStateVerdict["status"] =
    registeredNotTerminal.length > 0 ? "divergent" : unregisteredCandidates.length > 0 ? "candidates" : "ok";
  return { status, registeredNotTerminal, unregisteredCandidates, alienConfirmed, notEvaluated };
}

/** Pure: exit code do CLI para um veredito — só divergência confirmada
 * reprova (#10430). */
export function verdictExitCode(verdict: Pick<PrTerminalStateVerdict, "status">): 0 | 1 {
  return verdict.status === "divergent" ? 1 : 0;
}
