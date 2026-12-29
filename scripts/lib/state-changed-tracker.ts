/**
 * state-changed-tracker.ts (#5476)
 *
 * Gate mecânico para o achado da rodada overnight 260816e: uma ação do
 * PRÓPRIO coordenador durante a rodada (aplicar label de classificação —
 * `not-this-week`, `trade-off-real`, `external-blocker`, etc. — ou
 * encerrar/remover uma claim de `session-registry`) muda a elegibilidade de
 * uma issue JÁ CONHECIDA da rodada, sem passar pelo mecanismo de
 * "re-varredura de convergência" da Fase 1 (que só cobre issues NOVAS
 * aparecendo em `gh issue list`).
 *
 * Este módulo dá ao coordenador um jeito determinístico de registrar essas
 * mudanças (`add`) e de resolvê-las depois de reavaliar dispatch (`remove`),
 * mais um checador (`checkStateChangedPending`) que a Fase 2 (compilação do
 * relatório final) roda antes de fechar a rodada: se sobrar pendência, a
 * rodada não deveria escrever o relatório ainda — precisa voltar pra Fase 1
 * e reavaliar aquela(s) issue(s) primeiro.
 *
 * **Não é gate de merge nem bloqueia o processo por si**: o "exit 1" é um
 * sinal pro humano/coordenador que lê a saída do script, não uma trava de
 * infraestrutura — mesma natureza advisory de
 * `scripts/check-overnight-token-instrumentation.ts` (ver esse arquivo como
 * referência de estilo), mas aqui o exit code É NÃO-ZERO quando há
 * pendência, porque a instrução (regra #5476 nos 3 SKILL.md) é "não escreva
 * o relatório final enquanto isso não voltar a exit 0".
 *
 * O array `state_changed_issues` vive dentro do `plan.json` da rodada
 * (`data/overnight/{AAMMDD}/plan.json` ou `data/develop/...`) — arquivo já
 * lido/escrito pelo coordenador ao longo da rodada. Ausência do campo é
 * tratada como `[]` (fail-open, compatível com `plan.json` legado de rodadas
 * anteriores ao #5476).
 *
 * Uso CLI (este arquivo é import-only — o entrypoint de linha de comando é
 * `scripts/check-state-changed-pending.ts`, ver esse arquivo pro `main()`):
 *   npx tsx scripts/check-state-changed-pending.ts --plan {path}
 *     → checa; imprime pendências (se houver) e sai 1, ou "ok" e sai 0.
 *   npx tsx scripts/check-state-changed-pending.ts --add-pending {N} --plan {path}
 *   npx tsx scripts/check-state-changed-pending.ts --remove-pending {N} --plan {path}
 *
 * @see scripts/check-overnight-token-instrumentation.ts (padrão de estilo)
 * @see .claude/skills/diaria-overnight/SKILL.md
 * @see .claude/skills/diaria-develop/SKILL.md
 * @see .claude/skills/diaria-continuo/SKILL.md
 *
 * ## Re-varredura de convergência (#5706, fundida aqui)
 *
 * O módulo cobria só pendências EXPLÍCITAS (`state_changed_issues`, acima).
 * A Fase 1 passo 6 tinha um segundo mecanismo — "antes de marcar
 * `goal.reached: true`, varrer TODAS as issues abertas via `gh issue list`
 * procurando issue nova em qualquer tier" — que existia só como prosa, sem
 * script/gate/contador forçando que rodasse. Numa sessão real (260819c) foi
 * pulada silenciosamente: 6 issues criadas durante a rodada nunca apareceram
 * na tabela/dispatch/relatório, e o coordenador só percebeu porque rodou (1)
 * — este módulo — viu "nenhuma pendência" e leu isso como se cobrisse (2),
 * quando são escopos diferentes.
 *
 * A opção 2 da issue (preferida pelo editor) funde os dois: em vez de duas
 * checagens de nome parecido convidando à confusão, um ÚNICO gate. As
 * funções abaixo (`collectKnownIssueNumbers`, `findMissingConvergenceIssues`,
 * `checkConvergenceScan`, `recordConvergenceScan`) implementam a parte
 * PURA/testável; a CLI (`scripts/check-state-changed-pending.ts`) busca as
 * issues abertas via `gh` e injeta aqui.
 *
 * Issue nova é reportada como "faltando" só quando `classifyExecTrack`
 * (fonte canônica de #5462/#5682, reusada aqui em vez de reimplementar a
 * regra) a classifica `overnight`/`develop` — issue já `agendada`,
 * `bloqueada` ou `fora-de-rodada` não é ruído: ela já foi triangulada pela
 * classificação determinística, mesmo sem estar em `target_set`/`tiers`, e
 * reportá-la de qualquer forma é exatamente o tipo de alarme permanente que
 * a issue pede pra evitar.
 */

import { readFileSync } from "node:fs";
import { writePlanJsonAtomic } from "./plan-local-shadow.ts";
import { classifyExecTrack, type ExecTrackInput } from "./issue-exec-track.ts";
import type { ItemAuthor } from "./trusted-item-author.ts";
import { normalizeIssues, type IssuesBearing } from "./plan-issues-normalize.ts";
import { isForeignPlanEntry, planEntryKey, studioNumberOfPlanEntry } from "./plan-issue-ref.ts";
import { DEFAULT_ISSUE_REPO } from "./issue-repos.ts";
import {
  compareIssueKeys,
  issueKeyOfPlanEntry,
  repoOfIssueKey,
  studioNumberOfIssueKey,
  toIssueKey,
  type IssueKey,
} from "./issue-key.ts";

export interface PlanWithStateChanged {
  state_changed_issues?: unknown;
  [key: string]: unknown;
}

export type StateChangedCheckResult =
  | { status: "ok" }
  | {
      status: "pending";
      /** Pendências do repo default (número legado). */
      issues: number[];
      /** #10618 — pendências de OUTRO repo, como `owner/repo#N`. Presente só
       * quando há alguma (shape legado intacto para planos só do studio). */
      foreign?: string[];
      /** #10618 — entradas cuja identidade não dá pra ler (`"lixo"`,
       * `{ number: 3, repo: "x" }`), em JSON. Bloqueiam o gate: uma pendência
       * ilegível é pendência, nunca "nada pendente". Presente só quando há. */
      unreadable?: string[];
    };

/**
 * Pure: pendências do repo DEFAULT em `state_changed_issues`, como número
 * legado. Aceita toda forma de identidade do studio (#10618, fatia 2): `21`,
 * `"21"`, `"#21"`, `"vjpixel/diaria-studio#21"`, `{ number: 21 }`,
 * `{ ref: "vjpixel/diaria-studio#21" }` — antes só o número cru contava e as
 * outras formas sumiam do gate. Ausente/não-array → `[]`, nunca lança.
 * Deduplicado, na ordem de 1ª aparição.
 */
export function readStateChangedIssues(plan: PlanWithStateChanged): number[] {
  const raw = plan.state_changed_issues;
  if (!Array.isArray(raw)) return [];
  const out: number[] = [];
  for (const v of raw) {
    const n = studioNumberOfPlanEntry(v);
    if (n !== null && !out.includes(n)) out.push(n);
  }
  return out;
}

/**
 * #10618 (fatia 2) — entradas de `state_changed_issues` sem identidade
 * legível (nem studio nem outro repo). Devolvidas CRUAS: as regravações de
 * `add`/`remove` as preservam (nunca somem numa reescrita) e o gate as conta
 * como pendência (`unreadable`), pra alguém olhar o plano.
 */
export function readStateChangedUnreadable(plan: PlanWithStateChanged): unknown[] {
  const raw = plan.state_changed_issues;
  if (!Array.isArray(raw)) return [];
  return raw.filter((v) => planEntryKey(v) === null);
}

/**
 * #10618 (fatia 2) — pendências de OUTRO repo gravadas em
 * `state_changed_issues` como `"owner/repo#N"` (string). Nunca entram em
 * `readStateChangedIssues` (que só devolve número = diaria-studio), mas
 * também nunca são descartadas: uma pendência é pendência, de qualquer repo.
 * Entradas do repo default (inclusive `"#21"`) ficam fora daqui — são lidas
 * por `readStateChangedIssues` e regravadas como número.
 */
export function readStateChangedForeignIssues(plan: PlanWithStateChanged): string[] {
  const raw = plan.state_changed_issues;
  if (!Array.isArray(raw)) return [];
  const out = new Set<string>();
  for (const v of raw) {
    // Qualquer forma (string qualificada, `{ ref }`, `{ number, repo }`) —
    // a regravação normaliza pra `"owner/repo#N"`.
    if (!isForeignPlanEntry(v)) continue;
    const key = planEntryKey(v);
    if (key) out.add(key);
  }
  return [...out].sort();
}

/**
 * Pure: array com `issueNumber` adicionado, deduplicado (no-op se já
 * presente). Não muta a lista original.
 */
export function addStateChangedIssue(issues: number[], issueNumber: number): number[] {
  if (issues.includes(issueNumber)) return issues;
  return [...issues, issueNumber];
}

/**
 * Pure: array com `issueNumber` removido, idempotente (no-op se ausente).
 * Não muta a lista original.
 */
export function removeStateChangedIssue(issues: number[], issueNumber: number): number[] {
  return issues.filter((n) => n !== issueNumber);
}

/**
 * Pure: veredito de checagem a partir da lista já lida. `pending` lista as
 * issues explicitamente — nunca só "há pendências", pra a mensagem de erro
 * ser acionável.
 */
export function checkStateChangedIssues(
  issues: number[],
  foreign: string[] = [],
  unreadable: unknown[] = [],
): StateChangedCheckResult {
  if (issues.length === 0 && foreign.length === 0 && unreadable.length === 0) return { status: "ok" };
  const sorted = [...issues].sort((a, b) => a - b);
  return {
    status: "pending",
    issues: sorted,
    ...(foreign.length > 0 ? { foreign: [...foreign].sort() } : {}),
    ...(unreadable.length > 0 ? { unreadable: unreadable.map((v) => JSON.stringify(v)) } : {}),
  };
}

/** #10618 — regrava `state_changed_issues` na forma canônica: números do
 * studio, depois `"owner/repo#N"` de outro repo, depois as entradas
 * ilegíveis CRUAS (preservadas, nunca descartadas numa reescrita). */
function rewriteStateChanged(plan: PlanWithStateChanged, studio: number[], foreign: string[]): void {
  plan.state_changed_issues = [...studio, ...foreign, ...readStateChangedUnreadable(plan)];
}

function readPlan(planPath: string): PlanWithStateChanged {
  const raw = readFileSync(planPath, "utf8");
  return JSON.parse(raw) as PlanWithStateChanged;
}

function writePlan(planPath: string, plan: PlanWithStateChanged): void {
  // #13687: atômico como os demais escritores do plano (log-event,
  // record-overnight-wave, trem): o bisync de data/ nunca copia um plan.json
  // pela metade ("source file is being updated").
  writePlanJsonAtomic(planPath, `${JSON.stringify(plan, null, 2)}\n`);
}

/** I/O: lê o plan.json, aplica `add`, grava de volta. */
export function addPendingToPlan(planPath: string, issueNumber: number): void {
  const plan = readPlan(planPath);
  const current = readStateChangedIssues(plan);
  // #10618: preserva pendências de outro repo e entradas ilegíveis.
  rewriteStateChanged(plan, addStateChangedIssue(current, issueNumber), readStateChangedForeignIssues(plan));
  writePlan(planPath, plan);
}

/** I/O: lê o plan.json, aplica `remove`, grava de volta.
 *
 * #10618: preserva as pendências de outro repo (`"owner/repo#N"`) e as
 * entradas ilegíveis — antes a regravação filtrava o array pra números e
 * apagaria essas entradas. Remove a issue em QUALQUER forma do studio
 * (`21`, `"#21"`, `"vjpixel/diaria-studio#21"`, `{ ref }`). */
export function removePendingFromPlan(planPath: string, issueNumber: number): void {
  const plan = readPlan(planPath);
  const current = readStateChangedIssues(plan);
  rewriteStateChanged(plan, removeStateChangedIssue(current, issueNumber), readStateChangedForeignIssues(plan));
  writePlan(planPath, plan);
}

/** #10618 — `add` de pendência de OUTRO repo (`ref` já canônico
 * `owner/repo#N`). Preserva as numéricas. Idempotente. */
export function addForeignPendingToPlan(planPath: string, ref: string): void {
  const plan = readPlan(planPath);
  const foreign = readStateChangedForeignIssues(plan);
  const next = foreign.includes(ref) ? foreign : [...foreign, ref];
  rewriteStateChanged(plan, readStateChangedIssues(plan), next);
  writePlan(planPath, plan);
}

/** #10618 — `remove` de pendência de OUTRO repo. Preserva as numéricas. */
export function removeForeignPendingFromPlan(planPath: string, ref: string): void {
  const plan = readPlan(planPath);
  const foreign = readStateChangedForeignIssues(plan).filter((r) => r !== ref);
  rewriteStateChanged(plan, readStateChangedIssues(plan), foreign);
  writePlan(planPath, plan);
}

/** I/O: lê o plan.json e devolve o veredito de checagem. */
export function checkStateChangedPending(planPath: string): StateChangedCheckResult {
  const plan = readPlan(planPath);
  return checkStateChangedIssues(
    readStateChangedIssues(plan),
    readStateChangedForeignIssues(plan),
    readStateChangedUnreadable(plan),
  );
}

// ---------------------------------------------------------------------------
// Re-varredura de convergência (#5706)
// ---------------------------------------------------------------------------

/** Issue aberta, já normalizada (labels como strings, body cru) — formato
 * de entrada de `findMissingConvergenceIssues`/`checkConvergenceScan`, mesmo
 * shape que `ExecTrackInput` sem o `now` (que é passado à parte). */
export interface ConvergenceScanIssue {
  number: number;
  labels: string[];
  body?: string | null;
  /** #16365 — ver `ExecTrackInput.author`. */
  author?: ItemAuthor | null;
}

export interface PlanWithGoal {
  goal?: {
    target_set?: unknown;
    tiers?: unknown;
    [key: string]: unknown;
  };
  issues?: unknown;
  /** `--bugs` (#3375) — quando `true`, a rodada restringiu deliberadamente
   * o conjunto-alvo a issues com label `bug`; todo o resto está FORA DE
   * ESCOPO por desenho, não "pulado por bloqueio". Ver uso em
   * `filterIssuesByRoundScope`. */
  bugs_only?: unknown;
  /** `--priority` (#3499) — lista de labels de prioridade (`["P0","P1"]`)
   * às quais a rodada restringiu o conjunto-alvo, ou `null`/ausente se a
   * flag não foi usada. Mesmo tratamento de escopo do `bugs_only`. */
  priority_filter?: unknown;
  /** `--issues N,M,...` do develop (#6616-adjacente) — lista fechada de
   * números que restringiu o conjunto-alvo da rodada. Mesmo tratamento de
   * escopo do `bugs_only`/`priority_filter`: issue aberta fora desta lista
   * nunca entrou em `issues[]`/`goal.tiers` por DESENHO (a sessão pediu
   * exatamente essas issues, não o backlog inteiro) — sem este campo, toda
   * rodada `--issues` reportava o backlog inteiro fora da lista como "novo
   * não-triangulado", o mesmo ruído permanente que motivou `bugs_only`/
   * `priority_filter` (#5706/#5713), só que pra `--issues` em vez de
   * `--bugs`/`--priority`. */
  issues_filter?: unknown;
  [key: string]: unknown;
}

export type ConvergenceScanResult =
  | { status: "ok"; novas_encontradas: 0 }
  | { status: "missing"; issues: number[]; novas_encontradas: number };

/** Pure: extrai os números do repo DEFAULT de um valor arbitrário do
 * `plan.json` — aceita array de números, de objetos `{ number }`/`{ ref }` e,
 * desde a #10618 (fatia 2), de strings do studio (`"21"`, `"#21"`,
 * `"vjpixel/diaria-studio#21"`). Entrada de OUTRO repo e entrada ilegível são
 * ignoradas (nunca lança) — quem precisa contá-las usa `extractIssueKeys`.
 * Serve tanto pra `goal.target_set`/`goal.tiers[*]` quanto pro `issues[]`
 * top-level legado, que pode guardar registros `{ number, ... }` por issue
 * em vez de números crus.
 *
 * Exportado (#5718) pra reuso por `develop-target-set-coverage.ts`, que
 * precisa da mesma extração pra ler `goal.target_set` isoladamente (sem os
 * outros campos que `collectKnownIssueNumbers` funde). */
export function extractIssueNumbers(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  const out: number[] = [];
  for (const entry of value) {
    // #10618 (fatia 2): só números do repo DEFAULT. Entrada de outro repo
    // (`"vjpixel/diaria-design#21"`, `{ ref }`, `{ number, repo }`) nunca
    // vira o número do diaria-studio — ver `scripts/lib/plan-issue-ref.ts`.
    // Número cru e `{ number }` sem `repo` seguem como sempre.
    const n = studioNumberOfPlanEntry(entry);
    if (n !== null) out.push(n);
  }
  return out;
}

/**
 * #10618 (fatia 2) — como `extractIssueNumbers`, mas devolve a identidade
 * canônica `owner/repo#N` de TODA entrada (repo default e outros). Usado por
 * gates que precisam cobrir issue de outro repo sem confundi-la com o número
 * do diaria-studio (ex.: `develop-target-set-coverage.ts`).
 */
export function extractIssueKeys(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    const key = planEntryKey(entry);
    if (key) out.push(key);
  }
  return out;
}

/**
 * Pure: conjunto de todo número de issue já conhecido pelo plano — a união
 * de `goal.target_set`, todos os arrays de `goal.tiers` (1a/1b/2/3, ou
 * qualquer chave presente — nunca hardcoda os nomes de tier, pra não
 * quebrar se a partição mudar) e o `issues[]` top-level. Issue aberta fora
 * desse conjunto é candidata a "nova" — ainda passa por `classifyExecTrack`
 * antes de virar ruído (ver `findMissingConvergenceIssues`).
 *
 * `plan.issues` passa por `normalizeIssues` (`./plan-issues-normalize.ts`,
 * #4817/#4860) em vez de `extractIssueNumbers` puro — achado no self-review
 * do #5706: `/diaria-develop` grava `issues` como DICT chaveado por número
 * (`{ "4800": {...} }`), não array, e é a ÚNICA fonte de "conhecido" que
 * sobra quando `policy: "table_only"` (`goal.target_set`/`goal.tiers` ficam
 * vazios a sessão inteira nessa política — ver develop/SKILL.md). Sem essa
 * normalização, todo plano `table_only` do develop leria `known` como vazio
 * e reportaria toda issue aberta como "nova" — exatamente a classe de falso
 * positivo que este gate existe pra evitar.
 */
export function collectKnownIssueNumbers(plan: PlanWithGoal): Set<number> {
  const known = new Set<number>();
  const goal = plan.goal;
  if (goal && typeof goal === "object") {
    for (const n of extractIssueNumbers(goal.target_set)) known.add(n);
    const tiers = goal.tiers;
    if (tiers && typeof tiers === "object" && !Array.isArray(tiers)) {
      for (const tierIssues of Object.values(tiers as Record<string, unknown>)) {
        for (const n of extractIssueNumbers(tierIssues)) known.add(n);
      }
    }
  }
  // Cast seguro: `PlanWithGoal.issues` é `unknown` de propósito (o plano
  // pode ter qualquer shape) — `normalizeIssues` já faz toda a checagem em
  // runtime (`Array.isArray`/`typeof === "object"`), então o cast só
  // silencia a checagem estrutural do TS, não pula validação real.
  for (const issue of normalizeIssues<{ number: number }>(
    plan as IssuesBearing<{ number: number }>,
  )) {
    // #10618: entrada de outro repo não torna "conhecido" o número do studio.
    const n = studioNumberOfPlanEntry(issue);
    if (n !== null) known.add(n);
  }
  return known;
}

/**
 * Pure: normaliza `plan.bugs_only`/`plan.priority_filter`/`plan.issues_filter`
 * (#3375/#3499/#6616-adjacente) — mesmo fail-open documentado nos três
 * campos: ausente/shape errado vira "sem filtro" (`bugsOnly: false`,
 * `priorityFilter: null`, `issuesFilter: null`), nunca lança.
 */
export function readRoundScopeFilters(plan: PlanWithGoal): {
  bugsOnly: boolean;
  priorityFilter: string[] | null;
  /** Números do diaria-studio do `--issues`. `null` = SEM filtro (campo
   * ausente ou ilegível — toda issue do studio em escopo). `[]` = filtro
   * presente que não cita nenhuma issue do studio (ex.: só
   * `"vjpixel/diaria-design#22"`) — NENHUMA issue do studio em escopo; nunca
   * confundir com `null`. */
  issuesFilter: number[] | null;
  /** #10618 (fatia 3): o mesmo filtro como `IssueKey` (todos os repos) —
   * `null` exatamente quando `issuesFilter` é `null` (sem filtro). Presente,
   * restringe cada repo às chaves dele (ver `findMissingForeignConvergenceKeys`). */
  issuesFilterKeys: Set<IssueKey> | null;
} {
  const bugsOnly = plan.bugs_only === true;
  const rawPriority = plan.priority_filter;
  const priorityFilter =
    Array.isArray(rawPriority) && rawPriority.every((p) => typeof p === "string")
      ? (rawPriority as string[])
      : null;
  const rawIssues = plan.issues_filter;
  // #10618 (fatia 3): além de número (legado = studio), aceita a string
  // QUALIFICADA `"owner/repo#N"`. String numérica (`"6616"`, `"#6616"`) segue
  // sendo shape errado, como sempre foi. Qualquer item ilegível desliga o
  // filtro inteiro (fail-open documentado acima).
  let issuesFilter: number[] | null = null;
  let issuesFilterKeys: Set<IssueKey> | null = null;
  if (Array.isArray(rawIssues)) {
    const keys = rawIssues.map((n) =>
      typeof n === "number" ? toIssueKey(n) : typeof n === "string" && /^[^#\s]+\/[^#\s]+#\d+$/.test(n.trim()) ? toIssueKey(n) : null,
    );
    if (keys.every((k): k is IssueKey => k !== null)) {
      issuesFilterKeys = new Set(keys);
      issuesFilter = keys.map(studioNumberOfIssueKey).filter((n): n is number => n !== null);
    }
  }
  return { bugsOnly, priorityFilter, issuesFilter, issuesFilterKeys };
}

/**
 * Pure: filtra `openIssues` pelos mesmos critérios `--bugs`/`--priority`/
 * `--issues` que restringiram o conjunto-alvo da rodada
 * (#3375/#3499/#6616-adjacente) — issue fora do filtro nunca entrou em
 * `issues[]`/`goal.tiers` por DESENHO (fora de escopo do modo, não "pulada
 * por bloqueio"; ver `.claude/skills/diaria-develop/SKILL.md`
 * e `.claude/skills/diaria-overnight/SKILL.md`, passo 3/Fase 0 passo 3).
 * Sem este filtro, `findMissingConvergenceIssues` reportava toda issue
 * elegível fora do filtro como "nova não-triangulada" em TODA rodada
 * `--bugs`/`--priority`/`--issues` — ruído permanente que ensina a ignorar
 * o gate (achado de review do #5706/#5713, mesma classe encontrada de novo
 * pra `--issues` numa sessão real que só tinha 3 issues em escopo e viu o
 * gate listar o backlog aberto inteiro como "novo").
 */
export function filterIssuesByRoundScope(
  openIssues: ConvergenceScanIssue[],
  plan: PlanWithGoal,
): ConvergenceScanIssue[] {
  const { bugsOnly, priorityFilter, issuesFilter } = readRoundScopeFilters(plan);
  if (!bugsOnly && !priorityFilter && !issuesFilter) return openIssues;
  return openIssues.filter((issue) => {
    if (bugsOnly && !issue.labels.includes("bug")) return false;
    if (priorityFilter && !issue.labels.some((l) => priorityFilter.includes(l))) return false;
    if (issuesFilter && !issuesFilter.includes(issue.number)) return false;
    return true;
  });
}

/**
 * Pure: entre as issues abertas passadas, devolve os números das que NÃO
 * estão em `known` E que `classifyExecTrack` classifica como `overnight`/
 * `develop` (isto é: trabalho real pendente de triagem). Uma issue ausente
 * de `known` mas já `agendada`/`bloqueada`/`fora-de-rodada` não entra —
 * ela já foi triangulada pela classificação determinística, mesmo nunca
 * tendo passado pelo `target_set`/`tiers` desta sessão (ex: criada e
 * imediatamente marcada `on-hold` por outra sessão concorrente).
 */
export function findMissingConvergenceIssues(
  openIssues: ConvergenceScanIssue[],
  known: Set<number>,
  now?: Date,
): number[] {
  const missing: number[] = [];
  for (const issue of openIssues) {
    if (known.has(issue.number)) continue;
    const input: ExecTrackInput = { labels: issue.labels, body: issue.body, author: issue.author, now };
    const track = classifyExecTrack(input);
    if (track === "overnight" || track === "develop") {
      missing.push(issue.number);
    }
  }
  return missing.sort((a, b) => a - b);
}

// ---------------------------------------------------------------------------
// Convergência multi-repo (#10618, fatia 3)
// ---------------------------------------------------------------------------

/**
 * Pure: toda chave `owner/repo#N` que o plano conhece — a mesma união de
 * `collectKnownIssueNumbers` (`goal.target_set`, `goal.tiers[*]`, `issues`),
 * mas com identidade, incluindo as entradas de outro repo.
 */
export function collectKnownIssueKeys(plan: PlanWithGoal): Set<IssueKey> {
  const known = new Set<IssueKey>();
  const add = (entry: unknown) => {
    const key = issueKeyOfPlanEntry(entry);
    if (key) known.add(key);
  };
  const goal = plan.goal;
  if (goal && typeof goal === "object") {
    if (Array.isArray(goal.target_set)) goal.target_set.forEach(add);
    const tiers = goal.tiers;
    if (tiers && typeof tiers === "object" && !Array.isArray(tiers)) {
      for (const tierIssues of Object.values(tiers as Record<string, unknown>)) {
        if (Array.isArray(tierIssues)) tierIssues.forEach(add);
      }
    }
  }
  normalizeIssues<unknown>(plan as IssuesBearing<unknown>).forEach(add);
  return known;
}

/**
 * Pure: repos que NÃO são o diaria-studio e aparecem no plano (entradas
 * conhecidas, `issues_filter` e pendências `state_changed_issues` de outro
 * repo). São os repos que a re-varredura de convergência precisa varrer além
 * do default: a rodada que pegou issue do diaria-design tem de ver também a
 * issue NOVA do diaria-design. Plano só-studio → `[]` (nenhuma chamada extra).
 */
export function foreignReposOfPlan(plan: PlanWithGoal): string[] {
  const repos = new Set<string>();
  const keys: IssueKey[] = [...collectKnownIssueKeys(plan)];
  const { issuesFilterKeys } = readRoundScopeFilters(plan);
  if (issuesFilterKeys) keys.push(...issuesFilterKeys);
  for (const raw of readStateChangedForeignIssues(plan as PlanWithStateChanged)) {
    const key = toIssueKey(raw);
    if (key) keys.push(key);
  }
  for (const key of keys) {
    const repo = repoOfIssueKey(key);
    if (repo !== DEFAULT_ISSUE_REPO) repos.add(repo);
  }
  return [...repos].sort();
}

/**
 * Pure (#10618, fatia 4): repos extras que a re-varredura de convergência
 * varre — os de `foreignReposOfPlan` MAIS todo repo da allowlist
 * `issue_repos` que não é o default. Desde a fatia 4 o diaria-design entra
 * por padrão na fila do overnight/contínuo/develop (`--repos all`), então
 * uma issue nova do design criada no meio da rodada tem de ser vista mesmo
 * quando o plano ainda não tem nenhuma entrada do design. Repo citado no
 * plano mas fora da allowlist continua na lista (o chamador o reporta como
 * "fora de issue_repos", nunca o consulta).
 */
export function convergenceReposOfPlan(plan: PlanWithGoal, allowlist: readonly string[]): string[] {
  const repos = new Set(foreignReposOfPlan(plan));
  for (const repo of allowlist) {
    if (repo !== DEFAULT_ISSUE_REPO) repos.add(repo);
  }
  return [...repos].sort();
}

/**
 * Pure (#10618, fatia 3): convergência de UM repo que não é o diaria-studio.
 * Mesmo critério de `checkConvergenceScan` (filtros de escopo da rodada,
 * `classifyExecTrack` = `overnight`/`develop`), mas por chave: issue aberta
 * do `repo` fora das chaves conhecidas do plano é "nova". Com `--issues`
 * presente (`issuesFilterKeys !== null`), só as chaves DESTE repo citadas no
 * filtro estão em escopo — um filtro só com números do studio diz que a
 * rodada pediu issues do studio, então este repo inteiro fica fora de escopo
 * (devolve `[]`). Sem filtro, toda issue aberta do repo entra na comparação.
 */
export function findMissingForeignConvergenceKeys(
  plan: PlanWithGoal,
  repo: string,
  openIssues: ConvergenceScanIssue[],
  now?: Date,
): IssueKey[] {
  const known = collectKnownIssueKeys(plan);
  const { bugsOnly, priorityFilter, issuesFilterKeys } = readRoundScopeFilters(plan);
  const missing: IssueKey[] = [];
  for (const issue of openIssues) {
    const key = toIssueKey({ repo, number: issue.number });
    if (!key || known.has(key)) continue;
    if (bugsOnly && !issue.labels.includes("bug")) continue;
    if (priorityFilter && !issue.labels.some((l) => priorityFilter.includes(l))) continue;
    if (issuesFilterKeys && !issuesFilterKeys.has(key)) continue;
    const track = classifyExecTrack({ labels: issue.labels, body: issue.body, author: issue.author, now });
    if (track === "overnight" || track === "develop") missing.push(key);
  }
  return missing.sort(compareIssueKeys);
}

/** Pure: veredito de convergência a partir do plano já parseado + issues
 * abertas já buscadas (I/O de busca fica no chamador — CLI ou teste).
 * Aplica `filterIssuesByRoundScope` antes de comparar contra `known`
 * (#3375/#3499 — ver esse helper para o motivo). */
export function checkConvergenceScan(
  plan: PlanWithGoal,
  openIssues: ConvergenceScanIssue[],
  now?: Date,
): ConvergenceScanResult {
  const known = collectKnownIssueNumbers(plan);
  const scoped = filterIssuesByRoundScope(openIssues, plan);
  const missing = findMissingConvergenceIssues(scoped, known, now);
  if (missing.length === 0) return { status: "ok", novas_encontradas: 0 };
  return { status: "missing", issues: missing, novas_encontradas: missing.length };
}

/**
 * I/O: grava `goal.last_convergence_scan = { at, novas_encontradas }` no
 * `plan.json` (item 3 da issue #5706) — registro de QUANDO a última
 * varredura completa rodou e quantas issues novas ela achou, análogo ao
 * contador puro `rescans_done` mas com timestamp explícito. Cria `goal` como
 * objeto vazio se ainda não existir (plano legado/parcial) em vez de lançar.
 *
 * #10618 (fatia 3): `reposNaoVarridos` (`"owner/repo (motivo)"`) grava também
 * `repos_nao_varridos` — a varredura "completa" que não alcançou um repo do
 * plano fica registrada como parcial, não como zero issue nova. Lista vazia
 * não grava o campo (shape de sempre).
 */
export function recordConvergenceScan(
  planPath: string,
  novasEncontradas: number,
  at: string = new Date().toISOString(),
  reposNaoVarridos: readonly string[] = [],
  opts: { countRescan?: boolean } = {},
): void {
  const plan = readPlan(planPath) as PlanWithGoal;
  const goal = (plan.goal && typeof plan.goal === "object" ? plan.goal : {}) as Record<
    string,
    unknown
  >;
  goal.last_convergence_scan = {
    at,
    novas_encontradas: novasEncontradas,
    ...(reposNaoVarridos.length > 0 ? { repos_nao_varridos: [...reposNaoVarridos] } : {}),
  };
  // #17819: o contador mora na raiz do plano (overnight) ou em `goal`
  // (develop). Só observabilidade: nenhuma lógica de parada o lê (#5272).
  if (opts.countRescan) {
    const holder = typeof goal.rescans_done === "number" ? goal : (plan as unknown as Record<string, unknown>);
    const previous = holder.rescans_done;
    holder.rescans_done = (typeof previous === "number" && Number.isFinite(previous) ? previous : 0) + 1;
  }
  plan.goal = goal;
  writePlan(planPath, plan);
}

// ---------------------------------------------------------------------------
// Re-classificação de issue JÁ no plano, não trabalhada por esta sessão (#10407)
// ---------------------------------------------------------------------------

/**
 * Motivos terminais de "não trabalhada por esta sessão" sujeitos à
 * re-classificação (#10407). `deixado-para-o-300` (e o alias legado
 * `deixado-para-o-helios`, #7682) é exclusivo do develop: a sessão deixou a
 * issue pro `300` porque ela era `overnight` NAQUELE momento.
 * `claimed-por-outra-sessao` só entra quando o chamador pede
 * (`includeClaimed`) — numa rodada overnight/continuo, issue re-roteada pra
 * develop/bloqueada não é trabalho da rodada, e acusá-la seria ruído
 * permanente.
 */
export const UNWORKED_300_MOTIVOS: ReadonlySet<string> = new Set([
  "deixado-para-o-300",
  "deixado-para-o-helios",
]);
export const UNWORKED_CLAIMED_MOTIVO = "claimed-por-outra-sessao";

/** Tracks que o `300` nunca pega sozinho — re-roteamento pra um deles deixa a
 * issue num buraco se a sessão já a marcou como "não minha". */
const RETRACK_HOLE_TRACKS: ReadonlySet<string> = new Set(["develop", "bloqueada"]);

export interface RetrackedUnworkedIssue {
  /** Número no repo DELA (`key` diz qual; ausente = diaria-studio). */
  number: number;
  /** #10618 (fatia 3): `owner/repo#N` — só nas entradas de OUTRO repo
   * (`findRetrackedUnworkedForeignIssues`); ausente no studio (shape de sempre). */
  key?: IssueKey;
  /** Motivo terminal gravado no plano (`deixado-para-o-300`, ...). */
  motivo: string;
  /** `exec_track_painel` gravado no plano, ou `null` se ausente. */
  track_gravado: string | null;
  /** Track atual por `classifyExecTrack` sobre as labels/body de agora. */
  track_atual: string;
}

interface PlanIssueEntryLike {
  number?: unknown;
  status?: unknown;
  motivo?: unknown;
  exec_track_painel?: unknown;
}

/** Pure: motivo terminal "não trabalhada" de uma entrada, ou `null`. Aceita
 * as formas vistas em `plan.json`: `status: "pulada"` ou
 * `"fora-da-rodada-por-track"` + `motivo`
 * (develop 261018) e o motivo gravado direto em `status` (forma que
 * `findDeixadoPara300Buraco` também aceita). */
function unworkedMotivo(entry: PlanIssueEntryLike, includeClaimed: boolean): string | null {
  const candidates: unknown[] = [["pulada", "fora-da-rodada-por-track"].includes(String(entry.status)) ? entry.motivo : undefined, entry.status];
  for (const c of candidates) {
    if (typeof c !== "string") continue;
    if (c === "bloqueio-externo") return c; // #11301: revalidar bloqueio inicial
    if (UNWORKED_300_MOTIVOS.has(c)) return c;
    if (includeClaimed && c === UNWORKED_CLAIMED_MOTIVO) return c;
  }
  return null;
}

/**
 * Pure (#10407): entradas de `plan.issues` com status terminal "não
 * trabalhada por esta sessão" cujo track ATUAL (`classifyExecTrack` sobre as
 * labels de agora) virou `develop`/`bloqueada` e difere do
 * `exec_track_painel` gravado. Caso real (develop 261018): #10385/#10387/
 * #10393 gravadas `pulada`/`deixado-para-o-300`/`overnight`, re-roteadas pra
 * `develop` pelo overnight do `300` no meio da sessão — o gate de
 * convergência só olhava issue NOVA e deu "ok", a sessão fechou com
 * `Goal: atingido` e 3 issues develop abertas. Mesmo princípio do #5586:
 * herança não dispensa reverificação.
 *
 * #11301 item 2: também revalida `bloqueio-externo` contra qualquer track
 * atual diferente de bloqueada, sinalizando decisão inicial obsoleta antes
 * de o coordenador reaplicar o bloqueio. Não depende de comentários nem
 * substitui o guard de escrita de route-issue (item 1).
 *
 * Issue fechada (ausente de `openIssues`) não entra — saiu do backlog.
 * Track gravado já igual ao atual não entra — a sessão já sabia (e
 * `deixado-para-o-300` em track develop gravado é coberto por
 * `validate-develop-plan-motivo.ts`, #5907 b).
 */
export function findRetrackedUnworkedIssues(
  plan: PlanWithGoal,
  openIssues: ConvergenceScanIssue[],
  opts: { now?: Date; includeClaimed?: boolean } = {},
): RetrackedUnworkedIssue[] {
  const byNumber = new Map<number, ConvergenceScanIssue>();
  for (const issue of openIssues) byNumber.set(issue.number, issue);
  const out: RetrackedUnworkedIssue[] = [];
  const seen = new Set<number>();
  for (const entry of normalizeIssues<PlanIssueEntryLike>(
    plan as IssuesBearing<PlanIssueEntryLike>,
  )) {
    if (!entry) continue;
    // #10618: `openIssues` vem do repo default; entrada de outro repo com o
    // mesmo número nunca casa com ela. A identidade sai de
    // `studioNumberOfPlanEntry` (aceita `{ ref }` do studio sem `number`).
    const n = studioNumberOfPlanEntry(entry);
    if (n === null) continue;
    if (seen.has(n)) continue;
    const motivo = unworkedMotivo(entry, opts.includeClaimed === true);
    if (!motivo) continue;
    const open = byNumber.get(n);
    if (!open) continue;
    const trackAtual = classifyExecTrack({ labels: open.labels, body: open.body, author: open.author, now: opts.now });
    // #11301 item 2: bloqueio inicial pode ter sido removido por outra sessão.
    // O estado atual basta para exigir re-triagem; não escreve roteamento.
    if (motivo === "bloqueio-externo" ? trackAtual === "bloqueada" : !RETRACK_HOLE_TRACKS.has(trackAtual)) continue;
    const trackGravado =
      typeof entry.exec_track_painel === "string" ? entry.exec_track_painel : null;
    if (trackGravado === trackAtual) continue;
    seen.add(n);
    out.push({ number: n, motivo, track_gravado: trackGravado, track_atual: trackAtual });
  }
  return out.sort((a, b) => a.number - b.number);
}

/**
 * Pure (#10618, fatia 3): `findRetrackedUnworkedIssues` para UM repo que não
 * é o diaria-studio. `openIssues` são as issues abertas DESSE repo (a mesma
 * busca `gh issue list -R` da convergência); só as entradas do plano cuja
 * chave é desse repo são cruzadas — a design#21 nunca é julgada pelas labels
 * da studio#21, nem o contrário. Saída com `key` (`owner/repo#N`).
 */
export function findRetrackedUnworkedForeignIssues(
  plan: PlanWithGoal,
  repo: string,
  openIssues: ConvergenceScanIssue[],
  opts: { now?: Date; includeClaimed?: boolean } = {},
): RetrackedUnworkedIssue[] {
  const byKey = new Map<IssueKey, ConvergenceScanIssue>();
  for (const issue of openIssues) {
    const key = toIssueKey({ repo, number: issue.number });
    if (key) byKey.set(key, issue);
  }
  const out: RetrackedUnworkedIssue[] = [];
  const seen = new Set<IssueKey>();
  for (const entry of normalizeIssues<PlanIssueEntryLike>(plan as IssuesBearing<PlanIssueEntryLike>)) {
    if (!entry) continue;
    const key = issueKeyOfPlanEntry(entry);
    if (!key || repoOfIssueKey(key) === DEFAULT_ISSUE_REPO || seen.has(key)) continue;
    const motivo = unworkedMotivo(entry, opts.includeClaimed === true);
    if (!motivo) continue;
    const open = byKey.get(key);
    if (!open) continue; // outro repo, ou issue fechada
    const trackAtual = classifyExecTrack({ labels: open.labels, body: open.body, author: open.author, now: opts.now });
    // #11301 item 2: bloqueio inicial pode ter sido removido por outra sessão.
    // O estado atual basta para exigir re-triagem; não escreve roteamento.
    if (motivo === "bloqueio-externo" ? trackAtual === "bloqueada" : !RETRACK_HOLE_TRACKS.has(trackAtual)) continue;
    const trackGravado = typeof entry.exec_track_painel === "string" ? entry.exec_track_painel : null;
    if (trackGravado === trackAtual) continue;
    seen.add(key);
    out.push({ number: open.number, key, motivo, track_gravado: trackGravado, track_atual: trackAtual });
  }
  return out.sort((a, b) => compareIssueKeys(a.key as IssueKey, b.key as IssueKey));
}
