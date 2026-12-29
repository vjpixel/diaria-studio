#!/usr/bin/env npx tsx
/**
 * Fila do briefing com as escaladas do contínuo (#12684) + prazo de validade
 * da escalada (#12765). Falha é explícita, nunca uma fila vazia.
 *
 * Cada PR com `continuo-escalado` há mais de 6h entra em `queue`. Passadas
 * 24h, a escalada deixa de ser "pendência do editor" sem prazo e recebe um
 * DESTINO determinístico (`escalationDestination`). Janelas encurtadas de
 * 24h/48h no #13094: o contínuo drena a cada ~120min, então 24h ainda são
 * ~12 ticks antes de qualquer fechamento, e fechar é reversível.
 *
 * `--all-open` (#13094, briefing do `/diaria-develop`): em vez de só as PRs
 * com `continuo-escalado`, triagem de TODA PR aberta. Sem a label
 * (`kind: aberta`), o relógio é a última atividade: o maior entre `createdAt`,
 * o `committedDate` do último commit e a aplicação de `continuo-ci-fix-tentado`
 * (#13181 — PR antiga que acabou de receber commit de fixer não nasce
 * vencida). PR `aberta` nunca recebe `fechar-para-issue` (só a escalada), e
 * o atalho mecânico do #12950 só vale nela passadas 6h. Lane pela branch (`prLane`):
 *   - autônoma (`overnight/`, `develop/`, `continuo/`): mesmos destinos;
 *   - manual (qualquer outra branch: do editor ou de autor desconhecido): só
 *     `briefing` ou `fixer` (este só passadas 6h), NUNCA `fechar-*` (vale
 *     também sem `--all-open`);
 *   - bot (`isBotPr`, #13185: autor bot, `dependabot/`, `renovate/`, `bot/`):
 *     fora da fila com `--all-open`,
 *     listada em `skipped`; sem a flag, escalada de bot sai com `lane: bot`
 *     e também nunca fecha.
 * PR reivindicada por sessão viva — pelo corpo (gate) ou pela issue de origem
 * da branch (`originIssue`) — entra só como informação (`claimed: true`,
 * destino `briefing`), para não brigar com rodada em curso. Registro ou corpo
 * ilegível sai como `claims_check: "failed"`, também `briefing`; o motivo
 * vem em `claim_reason`.
 *
 *   - `fechar-redundante`   — tudo que a PR muda já está igual no master
 *                             (resgate órfão cujo conteúdo entrou por outro caminho);
 *   - `fechar-para-issue`   — draft com `bloqueio-execucao`: o bloqueio vive na
 *                             issue, não na lista de PRs; a branch fica;
 *   - `fixer`               — conflito com o master, CI que não fecha
 *                             (fail/pending) ou draft sem bloqueio, sem
 *                             tentativa anterior de nenhum fixer: o coordenador
 *                             despacha `dev-fixer` (merge da base + CI; draft verde é
 *                             marcado ready) e marca a PR com
 *                             `mark-continuo-ci-fix-attempted.ts`;
 *   - `fechar-reabrir-issue`— conflito/CI parado AGORA com `continuo-ci-fix-tentado`
 *                             já presente (a label também vem do loop do
 *                             contínuo): devolve a issue para a fila e fecha a
 *                             PR. Sem issue de origem identificável, `briefing`.
 *                             Só fecha se a label de tentativa tem mais de 6h
 *                             (`PENDING_AFTER_FIX_MS`; #12804 para `pending`,
 *                             #13181 para qualquer causa): antes disso o
 *                             conserto ainda pode estar em curso;
 *                             `error` (checks ilegíveis) nunca fecha nem vai ao
 *                             fixer — é `briefing` (fail-closed, #12804);
 *   - `briefing`            — o resto (diff grande, caminho sensível, sem
 *                             veredito), e sempre que a PR está retida para o
 *                             editor (#10278) ou reivindicada por sessão viva:
 *                             decisão do editor.
 *
 * Exceção às janelas (#12950): escalada com causa MECÂNICA (conflito ou CI
 * `fail`, fora draft com `bloqueio-execucao`) e sem `continuo-ci-fix-tentado`
 * entra na fila já com destino `fixer`, sem esperar 6h/24h
 * (`isMechanicalEscalation`). As janelas ficam para o que pede o editor.
 *
 * Sem `--apply` o script não escreve no GitHub; o `git fetch` da checagem de
 * redundância grava só em `refs/escalation-check/*` (`--refmap=` desliga a
 * atualização oportunista de `refs/remotes/origin/*`).
 *
 * `--apply` executa os três destinos `fechar-*` (fechar PR é reversível:
 * `gh pr reopen`; a branch nunca é apagada). Ordem por PR: primeiro a issue
 * (comentário/reabertura), por último o `pr close` — falha no meio deixa a PR
 * aberta e a próxima rodada a vê de novo. Falha de uma PR não interrompe as
 * outras: vai para `failures[]` e o script sai 1 no fim. `fixer` e
 * `briefing` precisam de agente/editor e ficam com o coordenador.
 *
 * Uso: npx tsx scripts/list-continuo-escalation-queue.ts [--all-open] [--apply]
 */
import { execFileSync, spawnSync } from "node:child_process";
import { isBotPr, type BotPrLike } from "./lib/bot-pr.ts";
import { isMainModule, refuseDryRun } from "./lib/cli-args.ts";
import { extractClosingIssueNumbers } from "./lib/continuo-superseded-check.ts";
import { checkSessionsScanHealth, isIssueClaimedByOther, resolveRepoRoot } from "./lib/session-registry.ts";
import { GH_SPAWN_MAX_BUFFER } from "./lib/shared/gh-run.ts";
import { fetchTrustedOpenPrNumbers } from "./lib/trusted-item-author.ts";

const REPO = "vjpixel/diaria-studio";
const ESCALATION_LABEL = "continuo-escalado";
const HOUR_MS = 60 * 60 * 1000;
/** Entrada no briefing (#13094; era 24h). Mesmo valor de `PENDING_AFTER_FIX_MS`. */
export const ESCALATION_QUEUE_AFTER_MS = 6 * HOUR_MS;
/** Destino automático (#13094; era 48h). */
export const ESCALATION_EXPIRY_MS = 24 * HOUR_MS;
/**
 * CI `pending` depois do fixer só conta como parado quando a tentativa
 * (`continuo-ci-fix-tentado`) tem mais que isto (#12804): a fila de runners
 * lenta (#10578) deixa o CI do conserto `pending` por horas.
 */
export const PENDING_AFTER_FIX_MS = 6 * HOUR_MS;
const FIX_TRIED_LABEL = "continuo-ci-fix-tentado";

type LabelEvent = { event: string; label?: { name: string }; created_at: string };

/** Pure: desde quando `label` está aplicada (último `labeled` sem `unlabeled` depois). */
export function labelSince(events: LabelEvent[], label: string): string | null {
  let since: string | null = null;
  for (const event of events) {
    if (event.label?.name !== label) continue;
    if (event.event === "labeled") since = event.created_at;
    if (event.event === "unlabeled") since = null;
  }
  return since;
}

/** Pure: desde quando a escalada corrente está aberta. */
export function escalationSince(events: LabelEvent[]): string | null {
  return labelSince(events, ESCALATION_LABEL);
}

export function overdueEscalation(events: LabelEvent[], now: number): string | null {
  const since = escalationSince(events);
  return since && now - Date.parse(since) > ESCALATION_QUEUE_AFTER_MS ? since : null;
}

export type PrLane = "autonomous" | "manual" | "bot";
const AUTONOMOUS_PREFIXES = ["overnight/", "develop/", "continuo/"];

/**
 * Pure (#13094): de onde a PR veio. Só a branch das lanes autônomas conta
 * como autônoma; qualquer outra (inclusive autor desconhecido) é `manual`,
 * que nunca fecha sozinha (fail-closed). Bot pela mesma regra do teto de PRs
 * abertos (`isBotPr`, #13185).
 */
export function prLane(pr: BotPrLike): PrLane {
  if (isBotPr(pr)) return "bot";
  if (AUTONOMOUS_PREFIXES.some((p) => pr.headRefName.startsWith(p))) return "autonomous";
  return "manual";
}

/**
 * Lê todas as páginas de um endpoint de lista do GitHub sem `--slurp` (#12765):
 * o `gh` do servidor 300 (2.46) não suporta a flag e a fila quebrava inteira
 * ali. Para quando uma página vem com menos que `perPage` itens. Teto de
 * páginas para nunca entrar em laço.
 */
export function fetchAllPages<T>(fetchPage: (page: number, perPage: number) => T[], perPage = 100, maxPages = 50): T[] {
  const all: T[] = [];
  for (let page = 1; page <= maxPages; page++) {
    const items = fetchPage(page, perPage);
    if (!Array.isArray(items)) throw new Error(`página ${page} não é array`);
    all.push(...items);
    if (items.length < perPage) return all;
  }
  throw new Error(`limite de ${maxPages} páginas atingido — leitura possivelmente truncada`);
}

export type ClosingDestination = "fechar-redundante" | "fechar-para-issue" | "fechar-reabrir-issue";
export type EscalationDestination = "briefing" | "fixer" | ClosingDestination;

export function isClosingDestination(d: EscalationDestination): d is ClosingDestination {
  return d === "fechar-redundante" || d === "fechar-para-issue" || d === "fechar-reabrir-issue";
}

export interface DestinationInput {
  ageMs: number;
  isDraft: boolean;
  labels: string[];
  mergeStateStatus?: string | null;
  /** `details.mergeable` do gate (`MERGEABLE`/`CONFLICTING`/`UNKNOWN`). */
  mergeable?: string | null;
  /** `details.checksVerdict` do gate — estado ATUAL do CI, não a 1ª razão da escalada. */
  checksVerdict?: string | null;
  /** `details.retidoParaEditor.retido` do gate (#10278); `null` = ilegível. */
  retido: boolean | null;
  /** Outra sessão viva reivindica a PR/issue (`details.sessionClaims.ok === false`). */
  claimed: boolean;
  /** `true` = todo arquivo que a PR muda já está igual no master. Só é calculado depois de 48h. */
  redundant: boolean;
  /** Issue de origem (`originIssue`); sem ela, `fechar-reabrir-issue` não tem para onde devolver. */
  issue: number | null;
  /**
   * Há quanto tempo `continuo-ci-fix-tentado` foi aplicada (eventos da PR).
   * Ausente/`null`/não finito = desconhecido: CI `pending` nunca fecha (#12804).
   */
  fixTriedAgeMs?: number | null;
  /** PR manual/de autor desconhecido (#13094): nunca recebe `fechar-*`. */
  manual?: boolean;
  /**
   * PR sem `continuo-escalado` (`kind: aberta`, #13094/#13181): nunca recebe
   * `fechar-para-issue`, e o atalho mecânico só vale passadas 6h.
   */
  aberta?: boolean;
}

/**
 * Pure (#12950): a escalada tem causa MECÂNICA que um fixer resolve sem
 * decisão do editor — conflito com o master ou CI vermelho. `pending` e
 * `error` não contam (o CI pode estar só na fila; checks ilegíveis são
 * fail-closed, #12804), e draft com `bloqueio-execucao` também não: o
 * bloqueio é real e espera o editor.
 */
export function isMechanicalEscalation(input: DestinationInput): boolean {
  if (input.isDraft && input.labels.includes("bloqueio-execucao")) return false;
  const conflict = input.mergeStateStatus === "DIRTY" || input.mergeable === "CONFLICTING";
  return conflict || input.checksVerdict === "fail" || input.checksVerdict === "blocked_by_conflict";
}

/**
 * Pure: destino da escalada. Antes de 24h (ou idade ilegível) é sempre
 * `briefing` (#12684), salvo causa mecânica (#12950). PR retida para o editor
 * (#10278, ou retenção ilegível) ou reivindicada por sessão viva nunca recebe
 * destino automático. PR manual (#13094) só recebe `briefing` ou `fixer`: um
 * destino de fechamento vira `briefing`.
 */
export function escalationDestination(input: DestinationInput): EscalationDestination {
  const dest = laneFreeDestination(input);
  return input.manual === true && isClosingDestination(dest) ? "briefing" : dest;
}

function laneFreeDestination(input: DestinationInput): EscalationDestination {
  if (input.retido !== false || input.claimed) return "briefing";
  // `redundant` só é calculado depois de 24h; antes disso é sempre `false`.
  const expired = Number.isFinite(input.ageMs) && input.ageMs > ESCALATION_EXPIRY_MS;
  if (expired && input.redundant) return "fechar-redundante";
  // #12950: causa mecânica sem tentativa de fixer vai ao fixer já, sem
  // esperar as 6h/24h (que ficam para o que exige decisão do editor). A
  // #12880 (CI vermelho no próprio teste) ficou 30h+ sem fixer nenhum.
  // PR `aberta` ou manual (#13181) só passadas 6h da última atividade: antes
  // disso o autor (editor ou rodada) ainda pode estar mexendo na branch.
  const shortcutWindowOk = !(input.aberta === true || input.manual === true) || input.ageMs > ESCALATION_QUEUE_AFTER_MS;
  if (Number.isFinite(input.ageMs) && shortcutWindowOk && isMechanicalEscalation(input) && !input.labels.includes(FIX_TRIED_LABEL)) {
    return "fixer";
  }
  if (!expired) return "briefing";
  if (input.isDraft && input.labels.includes("bloqueio-execucao")) {
    // Draft estacionado sem escalada (#13181) não fecha pela idade: só o
    // `continuo-escalado` dá prazo de validade ao bloqueio.
    return input.aberta === true ? "briefing" : "fechar-para-issue";
  }
  const fixTried = input.labels.includes(FIX_TRIED_LABEL);
  const conflict = input.mergeStateStatus === "DIRTY" || input.mergeable === "CONFLICTING";
  // `error` = o gate não leu os checks: dado ausente nunca fecha nem despacha
  // fixer (#12804). Conflito real (lido de outra fonte) segue valendo.
  if (input.checksVerdict === "error" && !conflict) return "briefing";
  // `pending` passadas 24h também é CI que não fecha sozinho;
  // `blocked_by_conflict` já é o conflito.
  const ciStuck = ["fail", "pending", "blocked_by_conflict"].includes(input.checksVerdict ?? "");
  // Só fecha pelo estado ATUAL: conflito ou CI parado depois de uma tentativa
  // de fixer. A label sozinha não fecha nada.
  if (conflict || ciStuck) {
    if (!fixTried) return "fixer";
    // Conserto ainda em curso (#12804 para `pending`; #13181 para qualquer
    // causa): espera a janela da tentativa antes de fechar. Idade
    // desconhecida nunca fecha.
    const age = input.fixTriedAgeMs;
    if (typeof age !== "number" || !Number.isFinite(age) || age <= PENDING_AFTER_FIX_MS) return "briefing";
    return input.issue ? "fechar-reabrir-issue" : "briefing";
  }
  // Draft sem bloqueio, CI verde, sem conflito: falta alguém dá-lo por pronto.
  // 1ª vez vai ao fixer (que marca ready se estiver verde); depois, editor.
  if (input.isDraft) return fixTried ? "briefing" : "fixer";
  return "briefing";
}

/**
 * Pure: issue de origem da PR — branch `fix-N`, depois a 1ª issue fechada pelo
 * corpo (`extractClosingIssueNumbers`, o mesmo parser do gate). Nunca o título:
 * `trem(#6300)`/`chore(#7130)` citam a issue do MECANISMO, não a de origem.
 */
export function originIssue(pr: { headRefName: string; body?: string | null }): number | null {
  // Resgate de órfão (#7130) não tem issue de origem própria.
  if (pr.headRefName.startsWith("continuo/rescue-")) return null;
  const branch = /(?:^|\/)fix-(\d+)(?:-|$)/.exec(pr.headRefName);
  if (branch) return Number(branch[1]);
  return extractClosingIssueNumbers(pr.body)[0] ?? null;
}

const CLOSING_WHY: Record<ClosingDestination, string> = {
  "fechar-redundante": "todo arquivo que esta PR altera já está igual no master — nada a mergear",
  "fechar-para-issue": "é draft com `bloqueio-execucao`: o bloqueio fica registrado na issue, não na lista de PRs",
  "fechar-reabrir-issue": "seguiu com conflito ou CI que não fecha depois de uma tentativa de fixer (`continuo-ci-fix-tentado`)",
};

export type QueueKind = "escalada" | "aberta";

/** Pure: texto do comentário de fechamento. */
export function closingComment(
  dest: ClosingDestination, pr: { headRefName: string }, since: string, issue: number | null, kind: QueueKind = "escalada",
): string {
  return [
    kind === "aberta"
      ? `Fechada pelo prazo de PR aberta (#13094): sem commit nem tentativa de fixer desde ${since}, mais de 24h.`
      : `Fechada pelo prazo de escalada (#12765, #13094): pendente desde ${since}, mais de 24h sem destino.`,
    "",
    `Motivo: ${CLOSING_WHY[dest]}.`,
    `A branch \`${pr.headRefName}\` foi preservada; \`gh pr reopen\` desfaz.`,
    issue ? `Issue de origem: #${issue}.` : "",
  ].filter(Boolean).join("\n");
}

/** Pure: dono/fila do item conforme o destino (antes era sempre "editor"). */
export function destinationOwner(dest: EscalationDestination): { owner: string; queue: string } {
  if (dest === "briefing") return { owner: "editor", queue: "briefing overnight/develop" };
  if (dest === "fixer") return { owner: "coordenador", queue: "dev-fixer overnight/develop" };
  return { owner: "coordenador", queue: "list-continuo-escalation-queue --apply" };
}

export interface OpenEscalatedPr {
  number: number;
  url: string;
  title: string;
  body: string | null;
  headRefName: string;
  isDraft: boolean;
  mergeStateStatus: string;
  labels: { name: string }[];
  /** Relógio de PR sem `continuo-escalado` (`--all-open`, #13094). */
  createdAt?: string;
  author?: { login?: string; is_bot?: boolean } | null;
}

export interface GateOutput {
  action?: string;
  reason?: string;
  details?: {
    checksVerdict?: string | null;
    mergeable?: string | null;
    retidoParaEditor?: { retido?: boolean | null } | null;
    sessionClaims?: { ok?: boolean; reason?: string } | null;
  };
}

/** Resultado da checagem de claim da issue de origem no session-registry (#13181). */
export type ClaimCheck =
  | { status: "free" }
  | { status: "claimed"; reason: string }
  | { status: "failed"; reason: string };

export interface QueueDeps {
  listPrs(): OpenEscalatedPr[];
  /**
   * #16481: PRs abertas do próprio repo e de autor confiável
   * (`fetchTrustedOpenPrNumbers`). Lança em falha de leitura.
   */
  trustedPrs(): Set<number>;
  events(pr: number): LabelEvent[];
  /**
   * `committedDate` do último commit da PR (`kind: aberta`, #13181); `null` =
   * PR sem commits. Lança em falha de leitura.
   */
  lastCommitAt(pr: number): string | null;
  /**
   * Claim viva na issue de origem (`originIssue`, da branch), excluindo a
   * sessão dona da PR (`continuo-owner-session` no corpo), como o gate faz
   * para as issues do corpo (#13181). Nunca lança: erro é `failed`.
   */
  issueClaimed(issue: number, body: string | null): ClaimCheck;
  /** Saída JSON do `check-continuo-merge-gate.ts`. Lança em falha. */
  gate(pr: number): GateOutput;
  /** `true`/`false` = verificado; `null` = não deu para verificar (nunca fecha). */
  redundant(headRefName: string): boolean | null;
  issueState(issue: number): { state: string; stateReason?: string | null };
  reopenIssue(issue: number): void;
  commentIssue(issue: number, body: string): void;
  closePr(pr: number, comment: string): void;
  now(): number;
}

export interface QueueItem {
  number: number;
  url: string;
  since: string;
  owner: string;
  queue: string;
  action?: string;
  reason?: string;
  expired: boolean;
  destination: EscalationDestination;
  issue: number | null;
  redundant_check?: "failed";
  /** `escalada` = `continuo-escalado`; `aberta` = só pela idade (`--all-open`, #13094). */
  kind: QueueKind;
  /** `bot` só aparece sem `--all-open` (com a flag, bot vai para `skipped`). */
  lane: PrLane;
  /** Reivindicada por sessão viva: só informação, nunca ação (#13094). */
  claimed?: true;
  /** Registro ou corpo ilegível: não deu para saber se há claim (#13181). */
  claims_check?: "failed";
  /** Motivo da claim ou da falha de leitura (#13181). */
  claim_reason?: string;
  /** #16481: fork, autor sem vínculo ou não verificado; sempre `briefing`. */
  untrusted?: true;
}

/**
 * Pure (#13181): lê `details.sessionClaims` do gate. `ok: false` só conta
 * como claim de sessão viva quando o motivo diz isso; o resto (registry ou
 * corpo ilegível, saída sem o campo) é `failed` — fail-closed, nunca `free`.
 */
export function gateClaimCheck(gate: GateOutput): ClaimCheck {
  const sc = gate.details?.sessionClaims;
  if (sc?.ok === true) return { status: "free" };
  const reason = typeof sc?.reason === "string" && sc.reason ? sc.reason : "sessionClaims ausente ou sem motivo na saída do gate";
  if (sc?.ok === false && /reivindicada pela sessão/.test(reason)) return { status: "claimed", reason };
  return { status: "failed", reason };
}

/** Pure: maior instante entre os ISO dados (já validados como parseáveis). */
function latestIso(values: string[]): string {
  return values.reduce((a, b) => (Date.parse(b) > Date.parse(a) ? b : a));
}

export interface QueueResult {
  queue: QueueItem[];
  applied: { number: number; destination: ClosingDestination; issue: number | null; reopened?: boolean }[];
  failures: { number: number; step: string; error: string }[];
  /** PRs de bot deixadas fora da triagem (`--all-open`, #13094). */
  skipped: { number: number; reason: "bot" }[];
}

export interface QueueOptions {
  /** Triagem de TODA PR aberta, não só `continuo-escalado` (#13094). */
  allOpen?: boolean;
}

/**
 * Monta a fila e, com `apply`, executa os destinos `fechar-*`. Falha de uma
 * PR fica em `failures` e não interrompe as demais. Só a listagem inicial
 * lança (sem ela não há fila nenhuma para relatar).
 */
export function runEscalationQueue(deps: QueueDeps, apply: boolean, opts: QueueOptions = {}): QueueResult {
  const prs = deps.listPrs();
  // Do not silently truncate a large queue.
  if (prs.length >= 1000) throw new Error("fila atingiu limite de paginação");
  const now = deps.now();
  const result: QueueResult = { queue: [], applied: [], failures: [], skipped: [] };
  // #16481: sem a consulta nada vai ao fixer nem é fechado; a fila sai assim mesmo.
  let trusted = new Set<number>();
  try {
    trusted = deps.trustedPrs();
  } catch (error) {
    console.error(`[list-continuo-escalation-queue] autoria das PRs não verificada, tudo vai para o briefing: ${error instanceof Error ? error.message : error}`);
  }
  for (const pr of prs) {
    let step = "events";
    try {
      const lane = prLane(pr);
      if (opts.allOpen && lane === "bot") {
        result.skipped.push({ number: pr.number, reason: "bot" });
        continue;
      }
      const events = deps.events(pr.number);
      const escalatedSince = escalationSince(events);
      if (!escalatedSince && !opts.allOpen) continue;
      const kind: QueueKind = escalatedSince ? "escalada" : "aberta";
      const fixTriedSince = labelSince(events, FIX_TRIED_LABEL);
      step = "since";
      // Idade ilegível é falha explícita, nunca uma PR que some da fila em
      // silêncio. O erro nomeia o campo que falhou (#13181).
      if (escalatedSince && !Number.isFinite(Date.parse(escalatedSince))) {
        throw new Error(`timestamp da label ${ESCALATION_LABEL} ilegível: ${JSON.stringify(escalatedSince)}`);
      }
      let since: string;
      if (escalatedSince) {
        since = escalatedSince;
      } else {
        // Sem a label, o relógio é a ÚLTIMA atividade (#13181), não só a
        // idade da PR: commit de fixer recente reinicia a contagem.
        if (!Number.isFinite(Date.parse(pr.createdAt ?? ""))) {
          throw new Error(`createdAt ilegível: ${JSON.stringify(pr.createdAt ?? null)}`);
        }
        if (fixTriedSince && !Number.isFinite(Date.parse(fixTriedSince))) {
          throw new Error(`timestamp da label ${FIX_TRIED_LABEL} ilegível: ${JSON.stringify(fixTriedSince)}`);
        }
        step = "last-commit";
        const lastCommit = deps.lastCommitAt(pr.number);
        if (lastCommit !== null && !Number.isFinite(Date.parse(lastCommit))) {
          throw new Error(`committedDate do último commit ilegível: ${JSON.stringify(lastCommit)}`);
        }
        since = latestIso([pr.createdAt!, ...(lastCommit ? [lastCommit] : []), ...(fixTriedSince ? [fixTriedSince] : [])]);
      }
      const ageMs = now - Date.parse(since);
      const overdue = ageMs > ESCALATION_QUEUE_AFTER_MS;
      // #13185: antes de 6h só entra o que vai ao fixer, e PR `aberta` ou
      // não-autônoma nunca vai ao fixer antes de 6h (`shortcutWindowOk`). O
      // gate (vários `gh`, até 180s) seria descartado: não roda.
      if (!overdue && (kind === "aberta" || lane !== "autonomous")) continue;
      step = "gate";
      const gate = deps.gate(pr.number);
      const labels = pr.labels.map((l) => l.name);
      const expired = Number.isFinite(ageMs) && ageMs > ESCALATION_EXPIRY_MS;
      const issue = originIssue(pr);
      const fixTriedAgeMs = fixTriedSince ? now - Date.parse(fixTriedSince) : null;
      // Claim: o gate cobre as issues do corpo; a issue de origem da branch
      // (`Refs #N` no corpo não fecha nada) é checada à parte (#13181).
      step = "claims";
      let claim = gateClaimCheck(gate);
      if (claim.status !== "claimed" && issue !== null) {
        const origin = deps.issueClaimed(issue, pr.body);
        if (origin.status === "claimed" || (origin.status === "failed" && claim.status === "free")) claim = origin;
      }
      step = "redundant";
      const untrusted = !trusted.has(pr.number);
      const redundant = expired && !untrusted ? deps.redundant(pr.headRefName) : false;
      const destination = untrusted ? "briefing" : escalationDestination({
        ageMs, isDraft: pr.isDraft, labels, mergeStateStatus: pr.mergeStateStatus,
        mergeable: gate.details?.mergeable, checksVerdict: gate.details?.checksVerdict,
        // Sem o campo, trata como retida (fail-closed): nunca fecha por dado ausente.
        retido: typeof gate.details?.retidoParaEditor?.retido === "boolean" ? gate.details.retidoParaEditor.retido : null,
        // Claim ilegível também segura (fail-closed): nunca fecha nem despacha.
        claimed: claim.status !== "free",
        redundant: redundant === true, issue, fixTriedAgeMs,
        manual: lane !== "autonomous",
        aberta: kind === "aberta",
      });
      // #12950: antes de 6h só entra o que tem causa mecânica (fixer já);
      // o resto segue esperando a janela do briefing.
      if (!overdue && destination !== "fixer") continue;
      result.queue.push({
        number: pr.number, url: pr.url, since, ...destinationOwner(destination),
        action: gate.action, reason: gate.reason, expired, destination, issue,
        ...(redundant === null ? { redundant_check: "failed" as const } : {}),
        kind, lane,
        ...(claim.status === "claimed" ? { claimed: true as const } : {}),
        ...(claim.status === "failed" ? { claims_check: "failed" as const } : {}),
        ...(claim.status !== "free" ? { claim_reason: claim.reason } : {}),
        ...(untrusted ? { untrusted: true as const } : {}),
      });
      if (!apply || !isClosingDestination(destination)) continue;
      // Issue primeiro, PR por último: falha no meio deixa a PR aberta e visível.
      let reopened = false;
      if (destination === "fechar-reabrir-issue" && issue) {
        step = "issue-reopen";
        const st = deps.issueState(issue);
        // Fechada como "não planejada" é decisão de alguém: só comenta, não reabre.
        if (st.state === "CLOSED" && st.stateReason !== "NOT_PLANNED") {
          deps.reopenIssue(issue);
          reopened = true;
        }
        step = "issue-comment";
        const why = kind === "aberta"
          ? "PR aberta há mais de 24h sem atividade, com conflito ou CI parado depois de uma tentativa de fixer (#13094)"
          : "prazo de escalada (#12765): seguiu escalada depois de uma tentativa de fixer";
        deps.commentIssue(issue,
          `PR #${pr.number} fechada pelo ${why}. Branch preservada: \`${pr.headRefName}\`.${reopened ? " A issue volta para a fila." : ""}`);
      }
      if (destination === "fechar-para-issue" && issue) {
        step = "issue-comment";
        deps.commentIssue(issue,
          `PR #${pr.number} (draft com \`bloqueio-execucao\`) fechada pelo prazo de escalada (#12765). O trabalho segue na branch \`${pr.headRefName}\`; o bloqueio continua nesta issue.`);
      }
      step = "pr-close";
      deps.closePr(pr.number, closingComment(destination, pr, since, issue, kind));
      result.applied.push({ number: pr.number, destination, issue, ...(reopened ? { reopened } : {}) });
    } catch (error) {
      result.failures.push({ number: pr.number, step, error: String(error instanceof Error ? error.message : error) });
    }
  }
  return result;
}

function gh(args: string[]): unknown {
  return JSON.parse(execFileSync("gh", args, { encoding: "utf8", timeout: 60_000, maxBuffer: GH_SPAWN_MAX_BUFFER }));
}

function ghRun(args: string[]): void {
  execFileSync("gh", args, { encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] });
}

/**
 * I/O: todo arquivo que a PR muda está igual no master? Busca para um
 * namespace próprio (`refs/escalation-check/*`) para não reescrever
 * `refs/remotes/origin/*` do checkout compartilhado. Diff vazio = `false`
 * (nada a provar; nunca fecha por ausência de evidência). Erro → `null`.
 */
export function isRedundant(headRefName: string, cwd?: string): boolean | null {
  const ns = "refs/escalation-check";
  try {
    execFileSync("git", ["fetch", "-q", "--refmap=", "origin", `+refs/heads/master:${ns}/master`, `+refs/heads/${headRefName}:${ns}/head`], { cwd, timeout: 120_000, stdio: ["ignore", "ignore", "pipe"] });
    // --no-renames: rename a→b listaria só b e esconderia a remoção de a.
    const files = execFileSync("git", ["diff", "--no-renames", "--name-only", `${ns}/master...${ns}/head`], { cwd, encoding: "utf8" })
      .split("\n").filter(Boolean);
    if (files.length === 0) return false;
    const same = spawnSync("git", ["--literal-pathspecs", "diff", "--no-renames", "--quiet", `${ns}/master`, `${ns}/head`, "--", ...files], { cwd });
    if (same.status === 0) return true;
    if (same.status === 1) return false;
    throw new Error(`git diff saiu ${same.status}`);
  } catch (e) {
    console.error(`[list-continuo-escalation-queue] redundância de ${headRefName} não verificada: ${e instanceof Error ? e.message : e}`);
    return null;
  }
}

/**
 * I/O (#13181): claim viva na issue de origem, com a mesma exclusão do gate
 * (`continuo-owner-session` do corpo: a sessão dona da PR não a protege de
 * si mesma). Nunca lança: qualquer erro vira `failed` (fail-closed).
 */
export function originIssueClaim(issue: number, body: string | null, now = Date.now()): ClaimCheck {
  try {
    const owners = typeof body === "string"
      ? [...body.matchAll(/^<!-- continuo-owner-session: ([A-Za-z0-9_-]+) -->$/gm)].map((m) => m[1])
      : [];
    if (owners.length > 1) return { status: "failed", reason: "identidade da sessão dona da PR ambígua" };
    const root = resolveRepoRoot();
    const health = checkSessionsScanHealth(root);
    if (!health.ok) return { status: "failed", reason: `registry ilegível: ${health.error}` };
    const owner = isIssueClaimedByOther(root, { repo: REPO, number: issue }, owners[0] ?? "", now);
    return owner
      ? { status: "claimed", reason: `${REPO}#${issue} (issue de origem) reivindicada pela sessão ${owner.sessionId} (${owner.kind}/${owner.machineTag})` }
      : { status: "free" };
  } catch (e) {
    return { status: "failed", reason: `erro ao consultar claims: ${e instanceof Error ? e.message : String(e)}` };
  }
}

if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "list-continuo-escalation-queue.ts", ["apply"])) process.exit(2); // #17730
if (isMainModule(import.meta.url)) {
  const apply = process.argv.includes("--apply");
  const allOpen = process.argv.includes("--all-open");
  try {
    const result = runEscalationQueue({
      listPrs: () => gh([
        "pr", "list", "--repo", REPO, "--state", "open", ...(allOpen ? [] : ["--label", ESCALATION_LABEL]), "--limit", "1000",
        "--json", "number,url,title,body,headRefName,isDraft,mergeStateStatus,labels,createdAt,author",
      ]) as OpenEscalatedPr[],
      trustedPrs: () => {
        const res = fetchTrustedOpenPrNumbers(REPO, (a, timeout) =>
          spawnSync("gh", a, { encoding: "utf8", timeout, maxBuffer: GH_SPAWN_MAX_BUFFER }));
        if ("error" in res) throw new Error(res.error);
        return res.trusted;
      },
      events: (n) => fetchAllPages((page, perPage) =>
        gh(["api", `repos/${REPO}/issues/${n}/events?per_page=${perPage}&page=${page}`]) as LabelEvent[]),
      gate: (n) => {
        const gate = spawnSync(process.execPath, ["--import", "tsx", "scripts/check-continuo-merge-gate.ts", "--pr", String(n)], { encoding: "utf8", timeout: 180_000 });
        if (gate.error || ![0, 1, 2].includes(gate.status ?? -1)) throw new Error(`gate #${n} falhou: ${gate.stderr || gate.error}`);
        try {
          return JSON.parse(gate.stdout);
        } catch {
          throw new Error(`gate #${n}: saída não é JSON`);
        }
      },
      lastCommitAt: (n) => {
        const view = gh(["pr", "view", String(n), "--repo", REPO, "--json", "commits"]) as { commits?: { committedDate?: string }[] };
        if (!Array.isArray(view.commits)) throw new Error(`commits ausente na PR #${n}`);
        const last = view.commits[view.commits.length - 1];
        if (!last) return null;
        if (typeof last.committedDate !== "string") throw new Error(`committedDate ausente no último commit da PR #${n}`);
        return last.committedDate;
      },
      issueClaimed: (issue, body) => originIssueClaim(issue, body),
      redundant: (b) => isRedundant(b),
      issueState: (n) => gh(["issue", "view", String(n), "--repo", REPO, "--json", "state,stateReason"]) as { state: string; stateReason?: string },
      reopenIssue: (n) => ghRun(["issue", "reopen", String(n), "--repo", REPO]),
      commentIssue: (n, body) => ghRun(["issue", "comment", String(n), "--repo", REPO, "--body", body]),
      closePr: (n, comment) => ghRun(["pr", "close", String(n), "--repo", REPO, "--comment", comment]),
      now: () => Date.now(),
    }, apply, { allOpen });
    console.log(JSON.stringify(apply ? result : { queue: result.queue, failures: result.failures, skipped: result.skipped }));
    if (result.failures.length > 0) {
      for (const f of result.failures) console.error(`[list-continuo-escalation-queue] #${f.number} falhou em ${f.step}: ${f.error}`);
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(`[list-continuo-escalation-queue] ${String(error)}`);
    process.exitCode = 1;
  }
}
