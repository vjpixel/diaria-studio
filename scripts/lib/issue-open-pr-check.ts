/**
 * scripts/lib/issue-open-pr-check.ts (#7788)
 *
 * Preflight de duplicidade contra PR ABERTA — a lacuna que
 * `scripts/lib/issue-duplicate-preflight.ts` (#7020/#7801) deixa por
 * desenho: aquele módulo só enxerga trabalho já MERGEADO
 * (`git log origin/master`). Uma PR aberta cobrindo a mesma issue — o
 * estado mais comum numa lane que abre PR a cada ~60min e drena a cada
 * ~120min (`/diaria-continuo`) — é invisível pra ele. Isso queimou
 * ~420k tokens de subagente na rodada overnight 260909 (#7788): dois
 * dispatches inteiros descobriram, já dentro da própria sessão, que uma PR
 * `continuo/fix-*` aberta já cobria o escopo.
 *
 * Este módulo é PURO — recebe a lista de PRs abertas já buscada
 * (`OpenPrInfo[]`, de `gh pr list --state open --json ...`) e devolve um
 * veredito. `scripts/lib/gh-open-pr-fetch.ts` faz o fetch real;
 * `scripts/check-issue-open-pr.ts` é o CLI fino que liga os dois — mesma
 * separação fetch/lógica/CLI já usada por `master-commit-fetch.ts` /
 * `issue-duplicate-preflight.ts` / `check-issue-duplicate-preflight.ts`.
 *
 * ## Duas vias de match, cada uma com ponto cego sozinha
 *
 * - **Número da issue** (`#N`, boundary de dígito — `#77` NUNCA casa com
 *   `#7788`, mesma técnica de `citesIssueNumber` em
 *   `issue-duplicate-preflight.ts`) no título/corpo da PR.
 * - **Padrão de branch** (`*fix-{N}*`, `*feat-{N}*`) — as duas PRs da
 *   rodada 260909 (`continuo/fix-7746-pr-cap`,
 *   `continuo/fix-7738-daily-send-queue`) só casam por esta via: o título
 *   delas não necessariamente cita `#N` (ex: PR do `continuo` só refere
 *   a issue no corpo, ou nem isso).
 *
 * ## Menção em prosa NÃO é cobertura de escopo (decisão deste módulo)
 *
 * Uma PR que apenas MENCIONA a issue (`relacionado a #7788`, `veja #7788`
 * — nenhum marcador `closes`/`fixes`/`resolves`) não é prova de que ela
 * RESOLVE a issue — é só uma citação, o mesmo tipo de sinal fraco que
 * `parseCommitCloseMarker` já trata como `refs`/`unknown` em vez de
 * `closes` no preflight de master. Por isso `matchKind: "mention-only"`
 * é reportado (visível pro coordenador) mas **não** eleva o veredito pra
 * `"open-pr-covers-scope"` sozinho — só `"closes-marker"` (marcador
 * explícito) ou `"branch-pattern"` (convenção de branch do repo, que É a
 * declaração de escopo da lane `continuo`/`develop`/`overnight`) contam
 * como cobertura. Isso evita o falso-positivo simétrico ao #7788: travar
 * o dispatch por causa de uma PR que só cita a issue de passagem.
 *
 * ## `cannot-verify` é um veredito de primeira classe
 *
 * Regra inegociável desta issue: falha de `gh` (indisponível, sem auth,
 * JSON malformado, rate limit) NUNCA pode virar "nenhuma PR aberta" — isso
 * transformaria uma falha de consulta em sinal verde, reintroduzindo em
 * silêncio o desperdício que a issue descreve (mesma classe do #7776 da
 * mesma rodada). Diferente de `master-commit-fetch.ts` (que é fail-soft
 * pra "sem indício de duplicidade" — comportamento aceito ali porque o
 * pior caso é um dispatch redundante que o item 14 (preflight do
 * subagente) ainda pega), aqui a superfície explícita é 3 vereditos
 * distintos, e quem decide "erro de fetch" é sempre `cannot-verify`, nunca
 * `no-open-pr` — ver `scripts/lib/gh-open-pr-fetch.ts` e
 * `scripts/check-issue-open-pr.ts`.
 *
 * @see scripts/lib/gh-open-pr-fetch.ts (fetch real via `gh pr list`)
 * @see scripts/check-issue-open-pr.ts (CLI)
 * @see scripts/lib/issue-duplicate-preflight.ts (preflight irmão — trabalho MERGEADO)
 * @see context/overnight-dispatch-rules.md item 14 (rede de segurança no subagente)
 * @see context/overnight-dispatch-rules.md item 16 (checklist de 3 perguntas pra PR alheia)
 * @see context/overnight-dispatch-rules.md item 21 (preflight de duplicidade do coordenador)
 */

import { keepLatestPerName, type PrCheckNode } from "./pr-checks-gate.ts";
import { citesIssueInRepo } from "./issue-duplicate-preflight.ts";
import { evaluatePrRetido, RETIDO_PARA_EDITOR_LABEL } from "./pr-retido-para-editor.ts";
import { isTrustedListedPr } from "./trusted-item-author.ts";
import { EXECUTION_BLOCK_LABEL } from "./continuo-stuck-pr.ts";

/** Estado agregado de CI da PR — `"unknown"` cobre tanto "sem
 * `statusCheckRollup` no payload" quanto "payload malformado"; nunca
 * confundido com `"pending"` (que significa "há checks, ainda rodando"). */
export type OpenPrCiState = "green" | "pending" | "failing" | "unknown";

/** Nó de CI compartilhado com o gate, incluindo nome e timestamp para supersessão. */
export type OpenPrCheckRunLike = PrCheckNode;

/** Uma PR aberta, no shape mínimo que `gh pr list --json
 * number,title,body,headRefName,author,updatedAt,statusCheckRollup,isDraft,labels`
 * produz. */
export interface OpenPrInfo {
  number: number;
  title: string;
  body: string;
  headRefName: string;
  author: { login: string; is_bot?: boolean } | null;
  /** #16481: ausente = não confiável para agir sobre a PR. */
  isCrossRepository?: boolean;
  /** ISO 8601. */
  updatedAt: string;
  statusCheckRollup?: OpenPrCheckRunLike[] | null;
  /** #12950 item 3: opcionais para o payload antigo seguir válido. */
  isDraft?: boolean;
  labels?: { name: string }[] | null;
}

/** `unknown` (sinal fraco, só citação em prosa) < `branch-pattern` <
 * `closes-marker` (sinal mais forte — marcador explícito de fechamento). */
export type OpenPrMatchKind = "closes-marker" | "branch-pattern" | "mention-only";

export interface OpenPrMatch {
  number: number;
  title: string;
  headRefName: string;
  author: string | null;
  updatedAt: string;
  ciState: OpenPrCiState;
  matchKind: OpenPrMatchKind;
  isDraft: boolean;
  labels: string[];
  /** #12950 item 3: `evaluatePrRetido` (label OU marcador no corpo, #10278).
   * `null` = labels ilegíveis, fail-closed (tratado como retida). */
  retido: boolean | null;
  /** #16481: PR do próprio repo e de autor confiável (`isTrustedListedPr`). */
  confiavel: boolean;
  /** #16481: fork declarado; não conta como cobertura da issue. */
  fork: boolean;
}

/**
 * #12950 item 3: o que a rodada que PULA a issue (`pr-em-voo`) faz com a PR
 * que a cobre, para ela não ficar órfã. Antes, overnight/develop pulavam a
 * issue e ninguém assumia a PR: #12896/#12897 (aprovadas, CI verde) e
 * #12880 (CI vermelho) ficaram 1-2 dias paradas enquanto a rodada seguinte
 * as citava como `pr-em-voo`.
 *
 * - `merge-via-gate2`: CI verde, sem draft nem retenção. A rodada passa a PR
 *   pelos gates de merge (review independente, CI, retenção, caminho
 *   sensível) e mergeia se passar. "Aprovada" é decidido por esses gates,
 *   não aqui: o payload de `gh pr list` não traz o veredito do review.
 * - `despachar-fixer`: CI vermelho. A rodada despacha o fixer no branch da PR.
 * - `aguardar-ci`: CI pendente ou ilegível, PR atualizada há até
 *   `AGUARDAR_CI_MAX_HOURS`. Reavaliar no próximo re-scan; nunca vira
 *   bloqueio definitivo.
 * - `editor`: PR de fork, de autor sem vínculo ou sem esses campos (#16481),
 *   draft, `bloqueio-execucao`, retida (label ou marcador no
 *   corpo, `evaluatePrRetido`; ilegível conta como retida), branch fora das
 *   lanes autônomas (`overnight/`, `develop/`, `continuo/`), issue
 *   reivindicada por sessão ativa (dono vivo; `null` = não deu pra checar,
 *   fail-closed), ou CI pendente/ilegível parado há mais de
 *   `AGUARDAR_CI_MAX_HOURS` (`updatedAt`; ilegível também). A rodada não a
 *   toca.
 */
export type OrphanPrAction = "merge-via-gate2" | "despachar-fixer" | "aguardar-ci" | "editor";

const AUTONOMOUS_LANE_RE = /^(?:overnight|develop|continuo)\//;

/** #12950 item 6: CI pendente/ilegível há mais que isto deixa de ser espera. */
export const AGUARDAR_CI_MAX_HOURS = 6;

export interface OrphanPrActionContext {
  /** Issue (ou branch) reivindicada por OUTRA sessão ativa no
   * `session-registry` (`is-claimed`). `null` = consulta falhou. Ausente =
   * não consultado (só em testes de unidade da regra de CI). */
  claimedByActiveSession?: boolean | null;
  /** Relógio injetável; default `new Date()`. */
  now?: Date;
}

export function orphanPrAction(
  match: Pick<OpenPrMatch, "ciState" | "isDraft" | "labels" | "headRefName" | "retido" | "updatedAt" | "confiavel">,
  ctx: OrphanPrActionContext = {},
): OrphanPrAction {
  if (match.confiavel !== true) return "editor";
  if (!AUTONOMOUS_LANE_RE.test(match.headRefName)) return "editor";
  if (match.isDraft || match.labels.includes(EXECUTION_BLOCK_LABEL)) return "editor";
  // Fail-closed: `retido: null` (labels ilegíveis) conta como retida.
  if (match.retido !== false || match.labels.includes(RETIDO_PARA_EDITOR_LABEL)) return "editor";
  // Dono vivo: não assumir a PR de outra sessão (#12950 item 6, review).
  if (ctx.claimedByActiveSession === true || ctx.claimedByActiveSession === null) return "editor";
  if (match.ciState === "failing") return "despachar-fixer";
  if (match.ciState === "green") return "merge-via-gate2";
  const updatedMs = Date.parse(match.updatedAt);
  if (Number.isNaN(updatedMs)) return "editor";
  const ageHours = ((ctx.now ?? new Date()).getTime() - updatedMs) / (60 * 60 * 1000);
  return ageHours > AGUARDAR_CI_MAX_HOURS ? "editor" : "aguardar-ci";
}

export type OpenPrCheckVerdict = "no-open-pr" | "open-pr-covers-scope" | "cannot-verify";

export interface OpenPrCheckResult {
  verdict: OpenPrCheckVerdict;
  issueNumber: number;
  /** Todo match encontrado, incluindo `mention-only` (visível pro
   * coordenador mesmo quando não eleva o veredito). Ordenado por força de
   * match (`closes-marker` > `branch-pattern` > `mention-only`), depois
   * por `updatedAt` desc. */
  matches: OpenPrMatch[];
  /** Só presente quando `verdict === "cannot-verify"`. */
  error?: string;
  /** #12950 item 3: só com `open-pr-covers-scope`; ação para a PR do topo. */
  orphanAction?: OrphanPrAction;
  recommendation: string;
}

/** `#N` sem dígito colado antes/depois (evita `#77` casar dentro de
 * `#7788`) e citado como issue DESTE repo — delega a `citesIssueInRepo` de
 * `issue-duplicate-preflight.ts` (#10618; a cópia local existia só pela
 * colisão de arquivo da PR #7803, já mergeada). */
function citesIssue(text: string, issueNumber: number, repo?: string): boolean {
  // #10618 (fatia 4, review P3): `owner/outro#N` não é a issue #N deste repo.
  return citesIssueInRepo(text, issueNumber, repo);
}

/** `closes`/`fixes`/`resolves #N` (case-insensitive) — inclui as formas no
 * PASSADO (`closed`/`fixed`/`resolved`), que o GitHub também reconhece como
 * keyword de auto-close e que aparecem com frequência em prosa de commit/PR
 * ("Fixed #7788"). Achado no self-review desta PR (#7788): a 1ª versão só
 * cobria `close[s]`/`fix[es]`/`resolve[s]`, perdendo `closed`/`fixed`/
 * `resolved` — mais completo que o `parseCommitCloseMarker` irmão em
 * `issue-duplicate-preflight.ts` (que só reconhece `closes` literal), mas
 * ainda não pretende ser o dicionário completo de keywords do GitHub
 * (ex: "close by", plurais de terceira pessoa incomuns) — os 6 verbos aqui
 * cobrem o vocabulário observado neste repo. */
function hasClosesMarker(text: string, issueNumber: number): boolean {
  return new RegExp(
    `\\b(close[sd]?|fix(?:e[sd])?|resolve[sd]?)\\s+(?<!\\d)#${issueNumber}(?!\\d)`,
    "i",
  ).test(text);
}

/** Convenção de branch das lanes autônomas (`continuo/fix-N-slug`,
 * `overnight/fix-N-slug`, `develop/feat-N-slug`, `develop/blast-N-slug`,
 * ou a variante FUNDIDA `develop/fix-NNNN-MMMM-slug` documentada em
 * `.claude/skills/diaria-develop/SKILL.md`) — extrai TODOS os números de
 * issue que a branch declara, não só o primeiro: a convenção permite tanto
 * `fix-7746-and-7738` (prefixo repetido — não coberto aqui, não observado
 * na prática) quanto `fix-7746-7738` (números encadeados direto após o
 * MESMO prefixo — é o padrão real de unidade fundida, e a 1ª versão deste
 * regex perdia o 2º número silenciosamente; achado no self-review desta
 * PR). Também cobre `blast-N` (cat. D do develop), que a 1ª versão não
 * reconhecia de forma alguma. */
function branchDeclaredIssueNumbers(headRefName: string): number[] {
  const out: number[] = [];
  const re = /\b(?:fix|feat|blast)-([0-9]+(?:-[0-9]+)*)\b/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(headRefName)) !== null) {
    for (const part of m[1].split("-")) {
      const n = Number(part);
      if (Number.isInteger(n) && n > 0) out.push(n);
    }
  }
  return out;
}

/** Deriva `OpenPrCiState` de `statusCheckRollup` — versão minimalista do
 * mesmo raciocínio de `evaluatePrChecksGate`
 * (`scripts/lib/pr-checks-gate.ts`): payload ausente/malformado é `"unknown"`,
 * nunca lido como "0 checks reprovados" nem como "pending". Usado só pra
 * dar contexto ao coordenador (checklist item 16 #2 — "CI verde/rodando?")
 * — não decide o veredito de duplicidade em si. */
export function deriveOpenPrCiState(rollup: OpenPrCheckRunLike[] | null | undefined): OpenPrCiState {
  if (!Array.isArray(rollup)) return "unknown";
  if (rollup.length === 0) return "pending";
  const FAIL_STATES = new Set(["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STALE", "STARTUP_FAILURE"]);
  const PASS_STATES = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
  let sawPending = false;
  for (const node of keepLatestPerName(rollup)) {
    const conclusion = (node.conclusion ?? node.state ?? "").toUpperCase();
    const status = (node.status ?? "").toUpperCase();
    if (conclusion && FAIL_STATES.has(conclusion)) return "failing";
    if (status && status !== "COMPLETED") { sawPending = true; continue; }
    if (conclusion && !PASS_STATES.has(conclusion)) { sawPending = true; }
  }
  return sawPending ? "pending" : "green";
}

const MATCH_KIND_STRENGTH: Record<OpenPrMatchKind, number> = {
  "closes-marker": 2,
  "branch-pattern": 1,
  "mention-only": 0,
};

/**
 * Veredito puro: dada a issue e a lista de PRs abertas já buscadas, decide
 * se há uma PR cobrindo o escopo. Nunca lança, nunca faz I/O.
 */
export function assessOpenPrCoverage(
  issueNumber: number,
  prs: readonly OpenPrInfo[],
  /** Repo das PRs/da issue (#10618); ausente = o diaria-studio. */
  repo?: string,
  /** #12950: claim da issue e relógio para `orphanPrAction`. */
  orphanCtx: OrphanPrActionContext = {},
): OpenPrCheckResult {
  const matches: OpenPrMatch[] = [];

  for (const pr of prs) {
    const title = pr.title ?? "";
    const body = pr.body ?? "";
    const branchNumbers = branchDeclaredIssueNumbers(pr.headRefName ?? "");

    let matchKind: OpenPrMatchKind | null = null;
    if (hasClosesMarker(title, issueNumber) || hasClosesMarker(body, issueNumber)) {
      matchKind = "closes-marker";
    } else if (branchNumbers.includes(issueNumber)) {
      matchKind = "branch-pattern";
    } else if (citesIssue(title, issueNumber, repo) || citesIssue(body, issueNumber, repo)) {
      matchKind = "mention-only";
    }

    if (matchKind === null) continue;

    matches.push({
      number: pr.number,
      title,
      headRefName: pr.headRefName ?? "",
      author: pr.author?.login ?? null,
      updatedAt: pr.updatedAt ?? "",
      ciState: deriveOpenPrCiState(pr.statusCheckRollup),
      matchKind,
      isDraft: pr.isDraft === true,
      labels: Array.isArray(pr.labels)
        ? pr.labels.map((l) => (l && typeof l.name === "string" ? l.name : "")).filter((n) => n !== "")
        : [],
      retido: evaluatePrRetido({ labels: pr.labels, body: pr.body }).retido,
      confiavel: isTrustedListedPr(pr),
      fork: pr.isCrossRepository === true,
    });
  }

  matches.sort((a, b) => {
    const strengthDiff = MATCH_KIND_STRENGTH[b.matchKind] - MATCH_KIND_STRENGTH[a.matchKind];
    if (strengthDiff !== 0) return strengthDiff;
    return (b.updatedAt || "").localeCompare(a.updatedAt || "");
  });

  // #16481: PR de fork não segura a issue (segue visível em `matches`).
  const coveringMatches = matches.filter((m) => m.matchKind !== "mention-only" && !m.fork);

  if (coveringMatches.length > 0) {
    const top = coveringMatches[0];
    const orphanAction = orphanPrAction(top, orphanCtx);
    return {
      verdict: "open-pr-covers-scope",
      issueNumber,
      matches,
      orphanAction,
      recommendation:
        `PR #${top.number} (branch ${top.headRefName}, autor ${top.author ?? "desconhecido"}, ` +
        `CI ${top.ciState}, atualizada ${top.updatedAt || "data desconhecida"}) parece cobrir #${issueNumber} ` +
        `(match: ${top.matchKind}). PR de lane autônoma (overnight/, develop/, continuo/): seguir o ` +
        `orphanAction (${orphanAction}) ANTES das perguntas 2 e 3 do checklist do item 16 de ` +
        `context/overnight-dispatch-rules.md, pulando a issue como pr-em-voo (#12950). PR de terceiro/manual: ` +
        `aplicar o checklist de 3 perguntas (autor conhecido? CI verde/rodando? atualizada nas últimas ` +
        `~24-48h?) — as 3 juntas justificam esperar; falhando qualquer uma, tratar como se a PR não existisse.`,
    };
  }

  if (matches.length > 0) {
    // Só mention-only: visível, mas não é razão pra travar o dispatch.
    return {
      verdict: "no-open-pr",
      issueNumber,
      matches,
      recommendation:
        `Nenhuma PR aberta parece RESOLVER #${issueNumber} — ${matches.length} PR(s) só a MENCIONAM em prosa ` +
        `(matchKind mention-only), sem marcador de fechamento nem branch na convenção fix-N/feat-N. ` +
        `Não tratado como cobertura de escopo; dispatch segue normal.`,
    };
  }

  return {
    verdict: "no-open-pr",
    issueNumber,
    matches: [],
    recommendation: `Nenhuma PR aberta cita #${issueNumber} nem segue a convenção de branch fix-${issueNumber}/feat-${issueNumber}. Dispatch normal.`,
  };
}
