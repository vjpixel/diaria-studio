#!/usr/bin/env npx tsx
/**
 * aggregate-session-tokens.ts (#6445)
 *
 * Visão consolidada de consumo de token/custo por TIPO DE SESSÃO
 * (edicao/overnight/develop/continuo), que hoje exige abrir 3 fontes
 * separadas com 3 formatos diferentes:
 *
 * 1. **Edição** — `scripts/aggregate-costs.ts` lê `_internal/stage-status.json`
 *    de cada `data/editions/{AAMMDD}/` (tokens REAIS via transcript local,
 *    #3441). É a única fonte com split `tokens_in`/`tokens_out` e `$` por
 *    modelo.
 * 2. **Overnight/develop** — eventos `subagent_metrics` (implementação),
 *    `coordinator_tokens_estimate` (coordenador) e `review_metrics`/
 *    `fleet_review_metrics` (review pós-rodada/pré-merge) em
 *    `data/run-log.jsonl`, `agent: "overnight" | "develop"` (#3453/#4815).
 *    Só total de tokens: o harness reporta um total por invocação de
 *    `Agent()`, sem split in/out. **Esse total (`subagent_tokens`, bloco
 *    `<usage>`) JÁ INCLUI `cache_read` — confirmado empiricamente (#6633,
 *    02/09/2026: 2 dispatches de `Agent()` controlados, comparando o
 *    `<usage>` retornado contra o transcript real do subagente) — mas não é
 *    soma através dos turnos internos do dispatch: aproxima o tamanho do
 *    contexto (`input + cache_creation + cache_read`) só do turno FINAL do
 *    subagente (erro < 0,05% nos 2 casos medidos), então subestima dispatches
 *    com muitos turnos internos em vez de excluir cache_read por completo —
 *    ver a nota "Não compare os percentuais" em `formatSessionTokensSummary`
 *    para o detalhe e por que isso ainda torna as bases incomparáveis com
 *    "Edição" (que soma todos os turnos da sessão).
 * 3. **Continuo** — os MESMOS 2 eventos que overnight/develop (coordenador +
 *    implementação; sem review — `/diaria-continuo` não tem Fase 1.5 própria),
 *    `agent: "continuo"`, um dia por rotação (`data/continuo/{AAMMDD}/`).
 *
 * A "edição" do campo `edition` em eventos overnight/develop/continuo é o
 * **dia da rodada** (`data/overnight/{AAMMDD}/`, não necessariamente a
 * edição editorial publicada nesse dia) — mesma convenção que
 * `continuo-cost-summary.ts` já assume; este script segue o padrão em vez
 * de reabrir a distinção.
 *
 * **A coluna "Dia" é um DIA DE CALENDÁRIO, não um id de rodada (#6638).**
 * Várias rodadas do mesmo dia recebem sufixo de rotação (`260814`, `260814b`,
 * `260814c` — até `260828g` observado ao vivo), e até o #6638 cada sufixo
 * virava uma LINHA própria da tabela: o painel dizia "dia" e mostrava
 * rodada. `roundDayFromEdition` normaliza o sufixo antes de agregar, de modo
 * que 1 linha = 1 (kind, dia civil), com a contagem de rodadas preservada em
 * `rounds`. Isso também conserta a janela `--since/--until`, que comparava
 * strings: `"260814c" > "260814"` fazia `--until 260814` DESCARTAR as rodadas
 * b e c daquele mesmo dia.
 *
 * `source: "unavailable"` (harness não expôs tokens por invocação, ou
 * coordenador esqueceu o checkpoint) NUNCA é somado como zero — os eventos
 * caem em `unavailableCount` por kind/categoria, sempre reportado ao lado
 * do total, para nunca confundir "consumiu 0" com "não foi possível medir".
 *
 * **Rodada que não emitiu evento NENHUM não vira zero nem n/d: virava
 * AUSÊNCIA (#6634).** Até o #6634 uma rodada cujo coordenador esqueceu os 4
 * checkpoints simplesmente não aparecia em linha nenhuma — o painel lia
 * "rodada barata" onde havia "rodada não instrumentada" (caso 260811, 0
 * eventos `subagent_metrics`, #5009). Desde o #6634, as rodadas que
 * RODARAM são descobertas em `data/{overnight,develop,continuo}/{roundId}/`
 * (dir com `plan.json`) e as que não contribuíram com nenhum evento de
 * custo aparecem em `roundsWithoutEvents`, marcadas na tabela como
 * `(N rodada(s) sem evento)` ao lado do total — e uma rodada muda sozinha
 * ganha linha própria em vez de sumir.
 *
 * Uso:
 *   npx tsx scripts/aggregate-session-tokens.ts
 *   npx tsx scripts/aggregate-session-tokens.ts --since 260801 --until 260828
 *   npx tsx scripts/aggregate-session-tokens.ts --json
 *   npx tsx scripts/aggregate-session-tokens.ts --out data/session-tokens-summary.md
 *   npx tsx scripts/aggregate-session-tokens.ts --alarm-pct 40
 *
 * `--alarm-pct N` (default 50): se um kind consumir mais de N% do total do
 * dia, o relatório imprime uma linha de warning para aquele dia (#6445 item
 * 3 — "sem bloquear nada", puramente informativo).
 *
 * @see scripts/aggregate-costs.ts (fonte "edicao")
 * @see scripts/continuo-cost-summary.ts (mesma extração de evento pro kind continuo isolado)
 * @see scripts/check-overnight-token-instrumentation.ts (presença, não soma)
 */

import { existsSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { resolveRunLogPath } from "./lib/run-log.ts";
import { editionsRoot } from "./lib/edition-paths.ts";
import { aggregateCosts } from "./aggregate-costs.ts";
import { readRunLogLines } from "./lib/run-log-segments.ts";
import { resolveMainCheckoutRoot } from "./lib/main-checkout-root.ts";
refuseDryRunEntrypoint(import.meta.url, "aggregate-session-tokens.ts"); // #17821

// ---------------------------------------------------------------------------
// Tipos
// ---------------------------------------------------------------------------

export type SessionKind = "edicao" | "overnight" | "develop" | "continuo";

export const SESSION_LOG_KINDS: readonly Exclude<SessionKind, "edicao">[] = [
  "overnight",
  "develop",
  "continuo",
] as const;

/** Categorias de gasto dentro de uma rodada overnight/develop/continuo (#4815). */
export type TokenCategory = "coordinator" | "implementation" | "review";

interface RunLogLine {
  agent?: string;
  edition?: string;
  message?: string;
  details?: {
    tokens?: number | null;
    subagent_tokens?: number | null;
    review_tokens?: number | null;
    fleet_tokens?: number | null;
    source?: string;
  };
}

/** Mapa mensagem de run-log → categoria + qual campo de `details` carrega o valor. */
const MESSAGE_TO_CATEGORY: Record<string, { category: TokenCategory; field: keyof NonNullable<RunLogLine["details"]> }> = {
  coordinator_tokens_estimate: { category: "coordinator", field: "tokens" },
  subagent_metrics: { category: "implementation", field: "subagent_tokens" },
  review_metrics: { category: "review", field: "review_tokens" },
  fleet_review_metrics: { category: "review", field: "fleet_tokens" },
};

export interface CategoryTotals {
  tokens: number;
  eventCount: number;
  unavailableCount: number;
}

function emptyCategoryTotals(): CategoryTotals {
  return { tokens: 0, eventCount: 0, unavailableCount: 0 };
}

export interface KindDayTotals {
  kind: SessionKind;
  /** Dia CIVIL `AAMMDD` — sufixo de rodada já normalizado (#6638). */
  day: string;
  /**
   * Ids de origem que caíram neste dia, ordenados (`["260814", "260814b"]`).
   * A normalização do dia funde rodadas; sem isto a informação "foram 3
   * rodadas de overnight nesse dia" sumiria da tabela. 1 elemento é o caso
   * normal (inclusive toda linha de `edicao`).
   *
   * **São as rodadas que CONTRIBUÍRAM dado, não as que rodaram**: rodada que
   * não emitiu nenhum dos 4 eventos de custo não aparece aqui — desde o
   * #6634 ela aparece em `roundsWithoutEvents` (antes deste fix ela sumia
   * por inteiro da contagem).
   */
  rounds: string[];
  /**
   * Rodadas que RODARAM (descobertas via `plan.json` sob
   * `data/{overnight,develop,continuo}/{roundId}/`) mas não emitiram NENHUM
   * evento de custo reconhecido (#6634). Ausente = nenhuma. É a distinção
   * "rodada barata" vs "rodada não instrumentada": total baixo com
   * `roundsWithoutEvents` populado é instrumentação faltando, não consumo
   * baixo. `edicao` nunca popula (não tem coordenador/rodadas de run-log).
   */
  roundsWithoutEvents?: string[];
  totalTokens: number;
  /** Split in/out — só populado para `kind: "edicao"` (única fonte com dado real). */
  tokensIn?: number;
  tokensOut?: number;
  costUsd?: number;
  costEstimated?: boolean;
  /** Categorias coordinator/implementation/review — vazio para `kind: "edicao"`. */
  categories: Partial<Record<TokenCategory, CategoryTotals>>;
}

export interface SessionTokensSummary {
  generatedAt: string;
  since: string | null;
  until: string | null;
  alarmPct: number;
  /** Uma entrada por (kind, day) que teve QUALQUER dado. */
  rows: KindDayTotals[];
  /** Dias com pelo menos 1 kind excedendo `alarmPct` do total do dia. */
  alarms: { day: string; kind: SessionKind; pct: number }[];
}

// ---------------------------------------------------------------------------
// Dia civil vs id de rodada (#6638)
// ---------------------------------------------------------------------------

/** `AAMMDD` seguido do sufixo de rotação da N-ésima rodada do dia (`b`, `c`, ...). */
const ROUND_ID_RE = /^(\d{6})[a-z]+$/;

/**
 * Pura: dia civil `AAMMDD` de um id de rodada/edição.
 *
 * `"260814c"` → `"260814"`; `"260814"` → `"260814"`.
 *
 * **Devolve a entrada intacta quando ela não casa com o formato** — vale para
 * ids que não são rodadas (`"replay-scorer-a"`, `"2604"` e outros diretórios
 * que convivem em `data/editions/`), que devem continuar sendo sua própria
 * linha em vez de colapsar em algo que não são. Silenciosamente inventar um
 * dia para eles seria pior que mostrá-los como estão.
 */
export function roundDayFromEdition(edition: string): string {
  const m = ROUND_ID_RE.exec(edition);
  return m ? m[1] : edition;
}

// ---------------------------------------------------------------------------
// Extração de run-log.jsonl (overnight/develop/continuo)
// ---------------------------------------------------------------------------

/**
 * Pure: agrega as linhas já lidas de `run-log.jsonl` em `KindDayTotals[]`,
 * uma entrada por (kind, dia civil) — rodadas do mesmo dia somam na mesma
 * entrada (#6638). Linhas malformadas ou de agent/message fora do escopo são
 * ignoradas silenciosamente (mesmo padrão de
 * `countTokenInstrumentationEvents`/`sumContinuoTokenEstimates`).
 */
export function aggregateRunLogByKindAndDay(
  lines: string[],
  opts: { since?: string; until?: string } = {},
): KindDayTotals[] {
  const byKey = new Map<string, KindDayTotals>();

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let event: RunLogLine;
    try {
      event = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const kind = event.agent as SessionKind | undefined;
    if (!kind || !(SESSION_LOG_KINDS as readonly string[]).includes(kind)) continue;
    const roundId = event.edition;
    if (!roundId) continue;
    // Filtra pelo dia CIVIL, nunca pelo id bruto: com `260814c` a comparação
    // de string excluía a rodada de um `--until 260814` (#6638).
    const day = roundDayFromEdition(roundId);
    if (opts.since && day < opts.since) continue;
    if (opts.until && day > opts.until) continue;
    const mapping = event.message ? MESSAGE_TO_CATEGORY[event.message] : undefined;
    if (!mapping) continue;

    const key = `${kind}|${day}`;
    let row = byKey.get(key);
    if (!row) {
      row = { kind, day, rounds: [], totalTokens: 0, categories: {} };
      byKey.set(key, row);
    }
    if (!row.rounds.includes(roundId)) {
      row.rounds.push(roundId);
      row.rounds.sort();
    }
    let cat = row.categories[mapping.category];
    if (!cat) {
      cat = emptyCategoryTotals();
      row.categories[mapping.category] = cat;
    }
    cat.eventCount += 1;

    const raw = event.details?.[mapping.field];
    if (raw === null || raw === undefined) {
      cat.unavailableCount += 1;
      continue;
    }
    const tokens = Number(raw);
    if (!Number.isFinite(tokens)) {
      cat.unavailableCount += 1;
      continue;
    }
    cat.tokens += tokens;
    row.totalTokens += tokens;
  }

  return [...byKey.values()];
}

// ---------------------------------------------------------------------------
// Fonte "edicao" (aggregate-costs.ts)
// ---------------------------------------------------------------------------

/**
 * Converte `EditionCost[]` (schema de `aggregate-costs.ts`) em `KindDayTotals[]`
 * do kind `"edicao"` — 1 linha por edição, somando todos os stages.
 */
export function editionCostsToKindDayTotals(
  editions: { edition: string; totals: { durationMs: number; costUsd: number; costEstimated: boolean; tokensIn: number; tokensOut: number } }[],
): KindDayTotals[] {
  return editions.map((e) => ({
    kind: "edicao" as const,
    day: roundDayFromEdition(e.edition),
    rounds: [e.edition],
    totalTokens: e.totals.tokensIn + e.totals.tokensOut,
    tokensIn: e.totals.tokensIn,
    tokensOut: e.totals.tokensOut,
    costUsd: e.totals.costUsd,
    costEstimated: e.totals.costEstimated,
    categories: {},
  }));
}

// ---------------------------------------------------------------------------
// Fusão por (kind, dia civil) (#6638)
// ---------------------------------------------------------------------------

/**
 * Pura: garante o invariante "1 linha = 1 (kind, dia civil)" sobre a UNIÃO das
 * duas fontes, somando o que colidir.
 *
 * `aggregateRunLogByKindAndDay` já funde dentro do run-log pela chave do seu
 * `Map`; esta função existe para que o invariante valha por construção sobre
 * o conjunto final — hoje só alcança edições (nenhum diretório
 * `data/editions/` usa sufixo de rodada, então na prática é no-op ali), e
 * passa a valer sozinha no dia em que uma passar a usar.
 */
export function mergeKindDayTotals(rows: KindDayTotals[]): KindDayTotals[] {
  const byKey = new Map<string, KindDayTotals>();
  for (const row of rows) {
    const key = `${row.kind}|${row.day}`;
    const acc = byKey.get(key);
    if (!acc) {
      // Cópia PROFUNDA das categorias: `{ ...row.categories }` copiaria só o
      // objeto externo, deixando cada `CategoryTotals` compartilhado com a
      // entrada — e o `+=` do ramo de fusão abaixo mutaria a linha original.
      const categories: KindDayTotals["categories"] = {};
      for (const [name, cat] of Object.entries(row.categories) as [TokenCategory, CategoryTotals][]) {
        categories[name] = { ...cat };
      }
      byKey.set(key, { ...row, rounds: [...row.rounds], roundsWithoutEvents: row.roundsWithoutEvents ? [...row.roundsWithoutEvents] : undefined, categories });
      continue;
    }
    acc.totalTokens += row.totalTokens;
    for (const id of row.rounds) if (!acc.rounds.includes(id)) acc.rounds.push(id);
    acc.rounds.sort();
    if (row.tokensIn !== undefined) acc.tokensIn = (acc.tokensIn ?? 0) + row.tokensIn;
    if (row.tokensOut !== undefined) acc.tokensOut = (acc.tokensOut ?? 0) + row.tokensOut;
    if (row.costUsd !== undefined) acc.costUsd = (acc.costUsd ?? 0) + row.costUsd;
    // Custo do dia é estimado se QUALQUER parcela dele for — nunca apresentar
    // como medido um total que carrega estimativa dentro.
    if (row.costEstimated) acc.costEstimated = true;
    for (const [name, cat] of Object.entries(row.categories) as [TokenCategory, CategoryTotals][]) {
      const target = acc.categories[name] ?? (acc.categories[name] = emptyCategoryTotals());
      target.tokens += cat.tokens;
      target.eventCount += cat.eventCount;
      target.unavailableCount += cat.unavailableCount;
    }
    for (const id of row.roundsWithoutEvents ?? []) {
      if (!acc.roundsWithoutEvents?.includes(id)) (acc.roundsWithoutEvents ??= []).push(id);
    }
    acc.roundsWithoutEvents?.sort();
  }
  return [...byKey.values()];
}

// ---------------------------------------------------------------------------
// Rodadas que rodaram sem emitir evento algum (#6634)
// ---------------------------------------------------------------------------

/** Raiz de dados por kind — onde um dir `{roundId}/plan.json` prova que a rodada rodou. */
const ROUND_DATA_DIR: Record<Exclude<SessionKind, "edicao">, string> = {
  overnight: "data/overnight",
  develop: "data/develop",
  continuo: "data/continuo",
};

/**
 * Descobre as rodadas que RODARAM no período: diretório `data/{kind}/{roundId}/`
 * contendo `plan.json` (a rodada passou da Fase 0 — mesmo critério de
 * `continuo-cost-summary.ts`, que só considera dias com `plan.json`).
 *
 * Entradas que não provam rodada são ignoradas fail-soft: arquivos soltos no
 * kind dir (`data/overnight/issues-raw.json`, `pp.mjs` — observado ao vivo),
 * dir sem `plan.json` (abortada antes da Fase 0 gravar), kind dir ausente
 * inteiro (worktree de teste, clone fresco). Janela por DIA CIVIL via
 * `roundDayFromEdition`, mesma semântica dos eventos (#6638).
 */
export function discoverRanRounds(
  rootDir: string,
  opts: { since?: string; until?: string } = {},
): Partial<Record<Exclude<SessionKind, "edicao">, string[]>> {
  const out: Partial<Record<Exclude<SessionKind, "edicao">, string[]>> = {};
  for (const [kind, rel] of Object.entries(ROUND_DATA_DIR) as [Exclude<SessionKind, "edicao">, string][]) {
    const kindDir = resolve(rootDir, rel);
    if (!existsSync(kindDir)) continue;
    let entries: string[];
    try {
      entries = readdirSync(kindDir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const day = roundDayFromEdition(entry);
      if (opts.since && day < opts.since) continue;
      if (opts.until && day > opts.until) continue;
      let isFile = false;
      try {
        isFile = statSync(resolve(kindDir, entry, "plan.json")).isFile();
      } catch {
        continue;
      }
      if (!isFile) continue;
      (out[kind] ??= []).push(entry);
    }
  }
  for (const ids of Object.values(out)) ids!.sort();
  return out;
}

/**
 * Pure: marca nas linhas agregadas as rodadas que rodaram sem emitir evento
 * nenhum (#6634). Rodada muda numa linha existente entra em
 * `roundsWithoutEvents`; rodada muda num (kind, dia) SEM linha alguma ganha
 * linha própria com `totalTokens: 0` — é o caso que antes SUMIA da tabela
 * (regressão: linha ausente era lida como "não houve rodada"/"rodada barata").
 */
export function markUninstrumentedRounds(
  rows: KindDayTotals[],
  ranRounds: Partial<Record<Exclude<SessionKind, "edicao">, string[]>>,
): KindDayTotals[] {
  // Cópia defensiva: as linhas de entrada vêm de `mergeKindDayTotals` (que já
  // copia), mas a função é exportada e o `push` abaixo mutaria a entrada.
  // Anotação explícita: sem ela o `map` infere `roundsWithoutEvents` como
  // propriedade OBRIGATÓRIA `string[] | undefined` (o literal sempre a
  // escreve), e aí o literal de linha nova abaixo — que legitimamente a omite
  // ("ausente = nenhuma") — deixa de ser atribuível ao próprio elemento do
  // array. `KindDayTotals` a declara opcional; é esse o contrato.
  const out: KindDayTotals[] = rows.map((r) => ({
    ...r,
    rounds: [...r.rounds],
    roundsWithoutEvents: r.roundsWithoutEvents ? [...r.roundsWithoutEvents] : undefined,
  }));
  for (const [kind, ids] of Object.entries(ranRounds) as [Exclude<SessionKind, "edicao">, string[]][]) {
    for (const id of ids) {
      const day = roundDayFromEdition(id);
      let row = out.find((r) => r.kind === kind && r.day === day);
      if (!row) {
        row = { kind, day, rounds: [], totalTokens: 0, categories: {} };
        out.push(row);
      }
      if (row.rounds.includes(id)) continue; // contribuiu com evento — instrumentada
      if (!row.roundsWithoutEvents?.includes(id)) {
        (row.roundsWithoutEvents ??= []).push(id);
        row.roundsWithoutEvents.sort();
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Alarmes (#6445 item 3)
// ---------------------------------------------------------------------------

/**
 * Pure: para cada dia com ≥2 kinds e total > 0, sinaliza os kinds cuja
 * fatia excede `alarmPct` do total do dia. Nunca bloqueia nada — puramente
 * informativo, consumido pelo relatório e (opcionalmente) pelo Studio.
 */
export function computeAlarms(rows: KindDayTotals[], alarmPct: number): { day: string; kind: SessionKind; pct: number }[] {
  const byDay = new Map<string, KindDayTotals[]>();
  for (const row of rows) {
    if (!byDay.has(row.day)) byDay.set(row.day, []);
    byDay.get(row.day)!.push(row);
  }

  const alarms: { day: string; kind: SessionKind; pct: number }[] = [];
  for (const [day, dayRows] of byDay) {
    // Um único kind no dia sempre "consome" 100% por definição — não há
    // nada pra comparar, então não é sinal de desequilíbrio (ver docstring).
    if (dayRows.length < 2) continue;
    const dayTotal = dayRows.reduce((acc, r) => acc + r.totalTokens, 0);
    if (dayTotal <= 0) continue;
    for (const row of dayRows) {
      const pct = (row.totalTokens / dayTotal) * 100;
      if (pct > alarmPct) alarms.push({ day, kind: row.kind, pct });
    }
  }
  alarms.sort((a, b) => a.day.localeCompare(b.day) || b.pct - a.pct);
  return alarms;
}

// ---------------------------------------------------------------------------
// Janela default (#6445 item 2 — "últimos 14 dias" no painel do Studio)
// ---------------------------------------------------------------------------

/**
 * Pura: `AAMMDD` de `days` dias atrás de `now`, no calendário civil UTC (não
 * BRT — a mesma imprecisão de fuso de ±3h que já existe em todo o resto
 * deste script, que agrega por `edition`/`day` como string, nunca timestamp
 * exato; irrelevante para uma janela de 14 dias). Usada como default do
 * `since` do painel `/painel/tokens` do Studio (#6445) quando nenhum
 * `--since` explícito é passado — o CLI standalone (`main()` abaixo)
 * continua sem limitar por padrão, comportamento inalterado.
 */
export function defaultSinceAammdd(now: Date, days: number): string {
  const past = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
  const yy = String(past.getUTCFullYear() % 100).padStart(2, "0");
  const mm = String(past.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(past.getUTCDate()).padStart(2, "0");
  return `${yy}${mm}${dd}`;
}

// ---------------------------------------------------------------------------
// Orquestração
// ---------------------------------------------------------------------------

export interface BuildSummaryOptions {
  rootDir: string;
  since?: string;
  until?: string;
  alarmPct?: number;
}

export function buildSessionTokensSummary(opts: BuildSummaryOptions, now: Date = new Date()): SessionTokensSummary {
  const { rootDir, since, until, alarmPct = 50 } = opts;

  const logPath = resolveRunLogPath(rootDir);
  const lines = readRunLogLines(logPath);
  const logRows = aggregateRunLogByKindAndDay(lines, { since, until });

  const editionsDir = resolve(rootDir, editionsRoot());
  const editions = aggregateCosts({ editionsDir, since, until });
  const editionRows = editionCostsToKindDayTotals(editions);

  const rows = markUninstrumentedRounds(mergeKindDayTotals([...editionRows, ...logRows]), discoverRanRounds(rootDir, { since, until })).sort(
    (a, b) => a.day.localeCompare(b.day) || a.kind.localeCompare(b.kind),
  );

  const alarms = computeAlarms(rows, alarmPct);

  return {
    generatedAt: now.toISOString(),
    since: since ?? null,
    until: until ?? null,
    alarmPct,
    rows,
    alarms,
  };
}

// ---------------------------------------------------------------------------
// Formatação (markdown)
// ---------------------------------------------------------------------------

function fmtTokens(n: number): string {
  if (!n) return "-";
  if (n < 1000) return String(Math.round(n));
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}

function fmtCost(usd: number | undefined, estimated: boolean | undefined): string {
  if (!usd) return "-";
  const val = usd < 0.01 ? usd.toFixed(4) : usd.toFixed(2);
  return estimated ? `~$${val}` : `$${val}`;
}

const KIND_LABEL: Record<SessionKind, string> = {
  edicao: "Edição",
  overnight: "Overnight",
  develop: "Develop",
  continuo: "Contínuo",
};

function formatByDayTable(rows: KindDayTotals[]): string {
  if (rows.length === 0) return "_Sem dados._";
  const days = [...new Set(rows.map((r) => r.day))].sort();
  const lines = [
    "| Dia | Kind | Tokens (total) | Custo | Coord. | Impl. | Review |",
    "|---|---|---:|---:|---:|---:|---:|",
  ];
  for (const day of days) {
    for (const row of rows.filter((r) => r.day === day).sort((a, b) => a.kind.localeCompare(b.kind))) {
      const coord = row.categories.coordinator;
      const impl = row.categories.implementation;
      const review = row.categories.review;
      const coordStr = coord ? `${fmtTokens(coord.tokens)}${coord.unavailableCount ? ` (${coord.unavailableCount} n/d)` : ""}` : "-";
      const implStr = impl ? `${fmtTokens(impl.tokens)}${impl.unavailableCount ? ` (${impl.unavailableCount} n/d)` : ""}` : "-";
      const reviewStr = review ? `${fmtTokens(review.tokens)}${review.unavailableCount ? ` (${review.unavailableCount} n/d)` : ""}` : "-";
      // `×N` = N rodadas do mesmo dia somadas nesta linha (#6638). Sem isso a
      // fusão apagaria a diferença entre um dia de 1 rodada e um de 7.
      const kindStr = row.rounds.length > 1 ? `${KIND_LABEL[row.kind]} ×${row.rounds.length}` : KIND_LABEL[row.kind];
      // Rodada que rodou sem emitir evento nenhum (#6634) — nunca lida como
      // "rodada barata": o total baixo vem de instrumentação faltando.
      const silent = row.roundsWithoutEvents?.length ?? 0;
      const totalStr = `${fmtTokens(row.totalTokens)}${silent ? ` (${silent} rodada${silent > 1 ? "s" : ""} sem evento)` : ""}`;
      lines.push(
        `| ${day} | ${kindStr} | ${totalStr} | ${fmtCost(row.costUsd, row.costEstimated)} | ${coordStr} | ${implStr} | ${reviewStr} |`,
      );
    }
  }
  return lines.join("\n");
}

function formatByKindTotals(rows: KindDayTotals[]): string {
  const byKind = new Map<SessionKind, number>();
  for (const row of rows) {
    byKind.set(row.kind, (byKind.get(row.kind) ?? 0) + row.totalTokens);
  }
  if (byKind.size === 0) return "_Sem dados._";
  const grandTotal = [...byKind.values()].reduce((a, b) => a + b, 0);
  const lines = ["| Kind | Tokens (total) | % do total |", "|---|---:|---:|"];
  const kindOrder: SessionKind[] = ["edicao", ...SESSION_LOG_KINDS];
  for (const kind of kindOrder) {
    const tokens = byKind.get(kind);
    if (tokens === undefined) continue;
    const pct = grandTotal > 0 ? ((tokens / grandTotal) * 100).toFixed(1) : "0.0";
    lines.push(`| ${KIND_LABEL[kind]} | ${fmtTokens(tokens)} | ${pct}% |`);
  }
  return lines.join("\n");
}

function formatAlarms(alarms: SessionTokensSummary["alarms"], alarmPct: number): string {
  if (alarms.length === 0) return `_Nenhum kind excedeu ${alarmPct}% do total de um dia no período._`;
  return alarms
    .map((a) => `- **${a.day}**: ${KIND_LABEL[a.kind]} consumiu ${a.pct.toFixed(1)}% do total do dia (limiar: ${alarmPct}%).`)
    .join("\n");
}

export function formatSessionTokensSummary(summary: SessionTokensSummary): string {
  return `# Token Usage Summary — sessões diar.ia.br (#6445)

Gerado em ${summary.generatedAt}
Período: ${summary.since ?? "início"} a ${summary.until ?? "hoje"}

## Totais por tipo de sessão

${formatByKindTotals(summary.rows)}

## Alarmes (kind > ${summary.alarmPct}% do total do dia)

${formatAlarms(summary.alarms, summary.alarmPct)}

## Detalhe por dia e kind

${formatByDayTable(summary.rows)}

---
_Fontes: \`_internal/stage-status.json\` por edição (kind "Edição", via \`aggregate-costs.ts\`) + \`data/run-log.jsonl\` eventos \`subagent_metrics\`/\`coordinator_tokens_estimate\`/\`review_metrics\`/\`fleet_review_metrics\` filtrados por \`agent ∈ {overnight, develop, continuo}\` (#3453/#4815)._
_"n/d" ao lado de uma categoria = eventos com \`source: "unavailable"\` (harness não expôs tokens, ou coordenador esqueceu o checkpoint) — NUNCA contados como zero, só reportados à parte para não subestimar o consumo em silêncio._
_"(N rodada(s) sem evento)" ao lado do total = rodada que rodou (tem \`plan.json\` sob \`data/{overnight,develop,continuo}/\`) mas não emitiu NENHUM evento de custo (#6634) — é "não instrumentada", não "barata"; a rodada inteiramente muda ganha linha própria com total \`-\`._
_"Dia" é dia CIVIL: rodadas do mesmo dia (\`260814\`, \`260814b\`, \`260814c\`) somam numa linha só, e \`×N\` ao lado do kind diz quantas foram (#6638)._
_"Edição" tem split real \`tokens_in\`/\`tokens_out\` e \`$\` por modelo (via transcript local); overnight/develop/continuo só têm o total por invocação, sem split in/out._
_**Não compare os percentuais entre kinds:** as duas fontes medem bases diferentes, por DOIS motivos (#6633). (1) Cobertura: "Edição" soma \`input + cache_creation + cache_read\` do transcript e NÃO inclui subagentes (#5413); overnight/develop/continuo somam o total por subagente e não incluem o coordenador (#6634). (2) Forma da agregação — **confirmado empiricamente em 02/09/2026, 2 dispatches controlados via \`Agent()\`** (\`subagent_tokens\` do bloco \`<usage>\` comparado contra o transcript real do subagente): \`subagent_tokens\` JÁ INCLUI \`cache_read\` (dominou 65% e 99,8% do total nos 2 dispatches medidos — não é excluído, ao contrário do que uma hipótese anterior desta issue levantava), mas não é uma SOMA através dos turnos do próprio dispatch — aproxima o tamanho do contexto do turno FINAL (\`input + cache_creation + cache_read\` só desse turno, dentro de ~0,05% de erro nos 2 casos medidos). "Edição" soma \`input + cache_creation + cache_read\` de TODOS os turnos da sessão. Um subagente com N turnos internos paga cache_creation/cache_read em CADA turno, mas \`subagent_tokens\` reflete só o turno final — então overnight/develop/continuo subestima o custo real de dispatches com mais turnos, por um fator que cresce com o nº de turnos (não é um fator fixo, então não dá pra corrigir multiplicando por uma constante)._
`;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function main(): void {
  const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const { values, flags } = parseArgs(process.argv.slice(2));
  const alarmPct = values["alarm-pct"] ? Number(values["alarm-pct"]) : 50;

  const summary = buildSessionTokensSummary({
    rootDir: resolveMainCheckoutRoot(ROOT), // #17819
    since: values.since,
    until: values.until,
    alarmPct: Number.isFinite(alarmPct) ? alarmPct : 50,
  });

  if (flags.has("json")) {
    process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
    return;
  }

  const md = formatSessionTokensSummary(summary);
  if (values.out) {
    const outPath = resolve(values.out.startsWith("data/") ? resolveMainCheckoutRoot(ROOT) : ROOT, values.out);
    writeFileSync(outPath, md, "utf8");
    console.log(`✓ session tokens summary gravado em ${outPath}`);
  } else {
    process.stdout.write(md);
  }
}

if (isMainModule(import.meta.url)) {
  main();
}
