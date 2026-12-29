#!/usr/bin/env npx tsx
/**
 * coordinator-usage-estimate.ts (#6634)
 *
 * Fecha o buraco que motivou a #6634: o evento `coordinator_tokens_estimate`
 * (contrato #3453 Rec 1/#4815) saiu `unavailable` em 9/9 ocorrências reais
 * porque a emissão dependia de o coordenador (LLM) derivar um número que o
 * harness não entrega por tool call nenhuma — e o fallback `context_size_proxy`
 * previsto no SKILL.md nunca tinha implementação.
 *
 * Este script é a implementação do fallback. Ele não pergunta nada ao
 * harness: lê o transcript LOCAL da própria sessão coordenadora
 * (`~/.claude/projects/{cwd}/{sessionId}.jsonl`, mesma fonte real que
 * `capture-stage-usage.ts` usa pra kind "edicao" desde o #3441 — os turnos
 * `type: "assistant"` carregam `message.usage` com input/output/cache) e
 * soma o usage da janela. **É a MAIOR fatia da rodada que o painel mostrava
 * como `-`**: input re-billing + cache_read a cada turno do coordenador
 * (#6634 item 1).
 *
 * ## Semântica do número emitido (delta, não cumulativo)
 *
 * O evento é emitido ao fim de CADA fase/onda/transição, e o
 * `aggregate-session-tokens.ts` SOMA os eventos da categoria — então o
 * `tokens` gravado é o DELTA desde o último evento com número da mesma
 * (edition, agent), não o total acumulado (cumulativo somaria N vezes o
 * mesmo contexto). A base vem do próprio `data/run-log.jsonl`: o
 * `cumulative_tokens` do último `coordinator_tokens_estimate` com `tokens`
 * finito para a mesma edition + agent — nunca o `tokens` dele, que é delta
 * (#10490). Detalhes, todos documentados no `details` do evento:
 * - `cumulative_tokens` — o total da sessão até o checkpoint (o que o painel
 *   da #6634 chama de contexto acumulado; fica no evento pra leitura direta
 *   sem re-somar deltas).
 * - Sessão reiniciada entre checkpoints (crash/resume, novo transcript):
 *   `cumulative < base` → o delta emitido é o `cumulative` da sessão nova
 *   (o gasto da sessão anterior até o último checkpoint já foi contado; o
 *   intervalo entre checkpoint e crash não é recuperável — subestima, nunca
 *   inventa).
 * - `source: "context_size_proxy"` — nome do contrato (#3453), mas o número
 *   é usage REAL da API via transcript, não estimativa por chars/4; o
 *   "proxy" é por ser pós-hoc e limitado ao que o transcript registra
 *   (exclui subagentes, #5413 — que têm evento próprio, `subagent_metrics`).
 *
 * ## Só o thread principal (#16468) — quebra de série
 *
 * A janela do transcript inclui `{sessionId}/subagents/*.jsonl` (#7084); este
 * script soma só as entradas com `isSidechain` falso. Até a #16468 os
 * subagentes entravam aqui E no evento próprio deles: números anteriores (e
 * qualquer fração de coordenador derivada deles) estão inflados e não são
 * comparáveis. O evento novo leva `cumulative_scope: "main_thread"`. O
 * `cumulative_tokens` de um evento sem esse campo NÃO vira base: numa sessão em
 * andamento, a base é o thread principal do transcript até o `timestamp`
 * daquele evento, sem delta negativo nem salto.
 *
 * ## Fail-soft (mesma disciplina do capture-stage-usage #6170)
 *
 * Qualquer condição impeditiva — `CLAUDE_CODE_SESSION_ID` ausente, transcript
 * da sessão não encontrado, zero entradas de usage na janela — grava o evento
 * com `{"tokens": null, "source": "unavailable", "reason": ...}` e sai 0:
 * a LACUNA vira telemetria (`n/d` no painel) em vez de buraco silencioso,
 * que é exatamente o item 2 da #6634. NUNCA grava zero como se fosse consumo
 * real, NUNCA contamina com sessão concorrente (transcript filtrado por
 * sessionId; `session_file_not_found` → unavailable, nunca fallback
 * `all_sessions`), NUNCA lança.
 *
 * Uso (um comando por checkpoint — nada pra derivar, é isso que fecha o
 * "coordenador esquece/erra a deriva" da causa raiz):
 *   npx tsx scripts/coordinator-usage-estimate.ts --edition 260902 --agent overnight --phase fase_0
 *   npx tsx scripts/coordinator-usage-estimate.ts --edition 260902 --agent develop --phase "onda w3" \
 *     --since 2026-09-02T03:00:00Z   # janela explícita (default: sessão inteira)
 *   npx tsx scripts/coordinator-usage-estimate.ts ... --dry-run   # imprime, não grava
 *
 * `--agent` aceita só overnight|develop|continuo (kinds com coordenador —
 * `edicao` não emite este evento, tem `capture-stage-usage.ts`).
 *
 * @see .claude/skills/diaria-overnight/SKILL.md (Fase 0 passo 1 — contrato)
 * @see scripts/lib/session-transcript.ts (leitura de usage do transcript)
 * @see scripts/lib/run-log.ts (append do evento)
 * @see scripts/aggregate-session-tokens.ts (consumidor — categoria coordinator)
 */

import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { isMainModule, parseArgs, refuseDryRunValue } from "./lib/cli-args.ts";
import { logEvent, resolveRunLogPath } from "./lib/run-log.ts";
import {
  claudeProjectsDir,
  collectUsageInWindow,
  currentSessionId,
  resolveTranscriptsDir,
  type UsageEntry,
} from "./lib/session-transcript.ts";
import { findTranscript } from "./lib/effective-model-probe.ts";
import { editionMatches, resolveEmitterEdition } from "./lib/overnight-round-edition.ts";
import { readRunLogLines } from "./lib/run-log-segments.ts";
import { resolveMainCheckoutRoot } from "./lib/main-checkout-root.ts";

/** Kinds que têm coordenador e emitem `coordinator_tokens_estimate`. */
export const COORDINATOR_KINDS = ["overnight", "develop", "continuo"] as const;
export type CoordinatorKind = (typeof COORDINATOR_KINDS)[number];

export const COORDINATOR_ESTIMATE_MESSAGE = "coordinator_tokens_estimate";

export const MAIN_THREAD_SCOPE = "main_thread";

/** Último checkpoint numerado da série, como lido do run-log. */
export interface CoordinatorCheckpoint {
  cumulative: number;
  /** `false` = evento anterior à #16468: `cumulative` inclui os subagentes. */
  mainThread: boolean;
  /** `timestamp` do evento, quando legível. */
  timestamp: string | null;
}

/** Detalhes que o evento carrega — sobrenome de cada via, consumido pelo aggregate. */
export interface CoordinatorEstimateDetails {
  phase: string;
  /** Delta desde o último evento com número; `null` = não foi possível medir. */
  tokens: number | null;
  source: "context_size_proxy" | "unavailable";
  /** Só em `ok`: total da sessão até o checkpoint (in+out, billed input inclui cache). */
  cumulative_tokens?: number;
  /** Só em `ok`: o que `cumulative_tokens` soma (#16468). Ausente = série antiga, com subagentes. */
  cumulative_scope?: typeof MAIN_THREAD_SCOPE;
  /** Só em `unavailable`: por que não mediu. */
  reason?: "no_session_id" | "session_file_not_found" | "no_usage_entries";
  /**
   * Sessão que gravou o evento (#11164), quando conhecida — é o que deixa
   * `check-overnight-token-instrumentation.ts --plan` separar duas rodadas da
   * mesma edição no mesmo dia. Ausente em `no_session_id`.
   */
  session_id?: string;
}

export type CoordinatorEstimate =
  | {
      status: "ok";
      /** Delta a ser gravado em `details.tokens`. */
      tokens: number;
      /** Total da sessão até o checkpoint. */
      cumulativeTokens: number;
      sessionId: string;
    }
  | {
      status: "unavailable";
      reason: NonNullable<CoordinatorEstimateDetails["reason"]>;
    };

/**
 * Pure: delta a gravar a partir do cumulativo atual e da base ACUMULADA lida
 * do run-log (`cumulative_tokens` do último evento numerado da mesma
 * edition+agent, ver `lastCoordinatorCumulativeBase`; `null` se não há nenhum). `cumulative < base` = sessão reiniciou entre os
 * checkpoints — o delta honesto disponível é o cumulativo da sessão nova
 * (ver docstring, nunca negativo).
 */
export function computeCheckpointDelta(cumulative: number, lastCumulativeBase: number | null): number {
  if (lastCumulativeBase === null) return cumulative;
  if (cumulative >= lastCumulativeBase) return cumulative - lastCumulativeBase;
  return cumulative;
}

/**
 * Pure: base ACUMULADA para o próximo delta — o `details.cumulative_tokens` do
 * último evento `coordinator_tokens_estimate` numerado da mesma edition +
 * agent (varre de trás pra frente — o mais recente vence). Linhas malformadas
 * são ignoradas, mesmo padrão de `countTokenInstrumentationEvents`. `null` =
 * nenhum evento numerado ainda.
 *
 * #10490: até aqui a base era `details.tokens`, que é um DELTA. A partir do 3º
 * checkpoint o delta anterior virava base acumulada (acumulados 100/150/200 →
 * eventos 100/50/150, soma 300 contra 200 reais). `cumulative_tokens` é o total
 * da sessão no checkpoint, a base certa para `computeCheckpointDelta`.
 * Evento numerado SEM `cumulative_tokens` (gravado à mão, anterior ao campo)
 * cai no `tokens` como antes — único dado disponível.
 *
 * `sessionId` (#11164): evento com `details.session_id` de OUTRA sessão é
 * pulado — duas rodadas da mesma edição no mesmo dia (300 + Zenbook) não
 * podem usar o acumulado uma da outra como base.
 *
 * Evento SEM `session_id` (#11217): com `sessionId` conhecido, também é
 * pulado — mesma regra de `eventMatchesSession`
 * (`check-overnight-token-instrumentation.ts`) e de `indexExistingEvents`
 * (`subagent-usage-metrics.ts`, #11182). O caso que morde: outra máquina com
 * código defasado grava o acumulado dela sem o campo, e a sessão nova o usaria
 * como base, registrando um delta menor que o real. Só quando `sessionId` é
 * desconhecido (null/vazio) o evento legado ainda serve de base.
 */
export function lastCoordinatorCumulativeBase(
  lines: string[],
  edition: string,
  agent: CoordinatorKind,
  sessionId?: string | null,
): number | null {
  return lastCoordinatorCheckpoint(lines, edition, agent, sessionId)?.cumulative ?? null;
}

/** Como `lastCoordinatorCumulativeBase`, com o escopo e o horário do evento (#16468). */
export function lastCoordinatorCheckpoint(
  lines: string[],
  edition: string,
  agent: CoordinatorKind,
  sessionId?: string | null,
): CoordinatorCheckpoint | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    let obj: unknown;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (typeof obj !== "object" || obj === null) continue;
    const rec = obj as Record<string, unknown>;
    if (rec.message !== COORDINATOR_ESTIMATE_MESSAGE) continue;
    // #13612: com sessão, a outra grafia do mesmo dia (261118 × 261118b) é a mesma série de checkpoints.
    if (!editionMatches(rec.edition, edition, sessionId)) continue;
    if (rec.agent !== agent) continue;
    const details = rec.details as
      | { tokens?: unknown; cumulative_tokens?: unknown; cumulative_scope?: unknown; session_id?: unknown }
      | null
      | undefined;
    if (sessionId && details?.session_id !== sessionId) continue;
    // `Number(null)` é 0 — um evento `unavailable` ({tokens: null}) seria lido
    // como base 0 e o próximo delta viraria o cumulativo inteiro de novo.
    // Só um `number` finito conta como base (mesmo critério do aggregate).
    const delta = details?.tokens;
    if (typeof delta !== "number" || !Number.isFinite(delta)) continue;
    const cumulative = details?.cumulative_tokens;
    return {
      cumulative: typeof cumulative === "number" && Number.isFinite(cumulative) ? cumulative : delta,
      mainThread: details?.cumulative_scope === MAIN_THREAD_SCOPE,
      timestamp: typeof rec.timestamp === "string" ? rec.timestamp : null,
    };
  }
  return null;
}

/**
 * Orquestração pura de decisão: dado o resultado do `collectUsageInWindow`,
 * da sessão e da base do run-log, decide o estimate. Separada do I/O pra
 * teste não precisar de transcript real.
 */
export function decideEstimate(
  input: {
    sessionId: string | null;
    sessionFilter: "current_session" | "all_sessions";
    filterReason?: "no_session_id" | "session_file_not_found";
    usageEntries: number;
    tokensIn: number;
    tokensOut: number;
    lastFiniteTokens: number | null;
  },
): CoordinatorEstimate {
  if (!input.sessionId) return { status: "unavailable", reason: "no_session_id" };
  if (input.sessionFilter !== "current_session") {
    // `session_file_not_found`: a sessão não persistiu transcript (agendado
    // com --no-session-persistence, cloud) — medir "all_sessions" aqui
    // contamina com sessão concorrente (#5413/#6170). Unavailable, nunca.
    return { status: "unavailable", reason: "session_file_not_found" };
  }
  if (input.usageEntries === 0) return { status: "unavailable", reason: "no_usage_entries" };
  const cumulative = input.tokensIn + input.tokensOut;
  return {
    status: "ok",
    tokens: computeCheckpointDelta(cumulative, input.lastFiniteTokens),
    cumulativeTokens: cumulative,
    sessionId: input.sessionId,
  };
}

export function estimateToDetails(
  estimate: CoordinatorEstimate,
  phase: string,
  sessionId?: string | null,
): CoordinatorEstimateDetails {
  if (estimate.status === "ok") {
    return {
      phase,
      tokens: estimate.tokens,
      source: "context_size_proxy",
      cumulative_tokens: estimate.cumulativeTokens,
      cumulative_scope: MAIN_THREAD_SCOPE,
      session_id: estimate.sessionId,
    };
  }
  const sessionField = sessionId ? { session_id: sessionId } : {};
  return { phase, tokens: null, source: "unavailable", reason: estimate.reason, ...sessionField };
}

/**
 * Diretório de transcripts que contém `{sessionId}.jsonl` (#9874). Primeiro o
 * derivado do cwd (caso normal); se o arquivo não está lá, varre
 * `~/.claude/projects/*` pelo mesmo nome. O cwd do comando nem sempre é o cwd
 * em que a sessão nasceu (coordenador que fez `cd` num worktree, subagente
 * rodando no worktree em nome da sessão-mãe), e `encodeProjectDirName` não
 * reproduz a codificação do harness para paths com `.` (`.claude/worktrees` →
 * `--claude-worktrees`). Casar pelo session id (UUID) não mistura sessão
 * concorrente — é o mesmo arquivo, só achado por outro caminho. Sem achado,
 * devolve o diretório do cwd e o chamador cai em `session_file_not_found`.
 */
export function locateSessionTranscriptsDir(sessionId: string, cwd: string, homeDir?: string): string {
  const primary = resolveTranscriptsDir(cwd, homeDir);
  if (existsSync(join(primary, `${sessionId}.jsonl`))) return primary;
  // `findTranscript` faz `readdirSync` sem proteção: `~/.claude/projects`
  // ilegível (permissão, EIO) não pode furar o "NUNCA lança" do script —
  // cai no `primary` e o chamador emite `session_file_not_found`.
  let found: string | null = null;
  try {
    found = findTranscript(sessionId, claudeProjectsDir(homeDir));
  } catch {
    found = null;
  }
  return found ? dirname(found) : primary;
}

/** "Billed input" (input + cache) e output de um conjunto de entradas. */
function sumUsage(entries: UsageEntry[]): { tokensIn: number; tokensOut: number } {
  let tokensIn = 0;
  let tokensOut = 0;
  for (const e of entries) {
    tokensIn += e.inputTokens + e.cacheCreationInputTokens + e.cacheReadInputTokens;
    tokensOut += e.outputTokens;
  }
  return { tokensIn, tokensOut };
}

/**
 * Roda o estimate completo (leitura de transcript + run-log) e devolve o
 * resultado pronto pra virar evento. `rootDir`/`cwd`/`homeDir`/`env`
 * injetáveis pra teste; defaults = produção.
 */
export function estimateCoordinatorUsage(opts: {
  edition: string;
  agent: CoordinatorKind;
  sinceIso?: string;
  sessionId?: string | null;
  rootDir?: string;
  cwd?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  now?: Date;
}): CoordinatorEstimate {
  const { edition, agent, sinceIso } = opts;
  const rootDir = opts.rootDir ?? resolveMainCheckoutRoot(); // #17819
  const env = opts.env ?? process.env;
  const sessionId = opts.sessionId !== undefined ? opts.sessionId : currentSessionId(env);

  const logPath = resolveRunLogPath(rootDir);
  const checkpoint = lastCoordinatorCheckpoint(
    readRunLogLines(logPath),
    edition,
    agent,
    sessionId,
  );

  if (!sessionId) return { status: "unavailable", reason: "no_session_id" };
  const transcriptsDir = locateSessionTranscriptsDir(sessionId, opts.cwd ?? rootDir, opts.homeDir);
  const endIso = (opts.now ?? new Date()).toISOString();
  const startIso = sinceIso ?? "1970-01-01T00:00:00Z";
  let window: ReturnType<typeof collectUsageInWindow>;
  try {
    window = collectUsageInWindow(transcriptsDir, startIso, endIso, { sessionId, onlyTargetSession: true });
  } catch {
    return { status: "unavailable", reason: "session_file_not_found" };
  }
  // #16468: subagentes têm evento próprio (`subagent_metrics`).
  const main = window.entries.filter((e) => !e.isSidechain);
  const totals = sumUsage(main);
  let lastFiniteTokens: number | null = checkpoint?.cumulative ?? null;
  if (checkpoint && !checkpoint.mainThread) {
    // Evento antigo (com subagentes): a base é o thread principal até a hora
    // dele. Sem hora legível, delta 0 em vez de recontar a sessão.
    const at = Date.parse(checkpoint.timestamp ?? "");
    const before = sumUsage(Number.isFinite(at) ? main.filter((e) => Date.parse(e.timestamp) <= at) : main);
    lastFiniteTokens = before.tokensIn + before.tokensOut;
  }
  return decideEstimate({
    sessionId,
    sessionFilter: window.sessionFilter,
    filterReason: window.sessionFilter === "all_sessions" ? window.filterReason : undefined,
    usageEntries: main.length,
    tokensIn: totals.tokensIn,
    tokensOut: totals.tokensOut,
    lastFiniteTokens,
  });
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function main(): void {
  if (refuseDryRunValue(process.argv.slice(2), "coordinator-usage-estimate")) { process.exitCode = 2; return; } // #17711
  const { values, flags } = parseArgs(process.argv.slice(2));
  const agent = values.agent as CoordinatorKind;
  const resolved = resolveEmitterEdition(values);
  if ("error" in resolved || !agent || !(COORDINATOR_KINDS as readonly string[]).includes(agent)) {
    if ("error" in resolved) console.error(`[coordinator-usage-estimate] ${resolved.error}`);
    console.error(
      `[coordinator-usage-estimate] uso: --edition {AAMMDD} | --plan {plan.json} --agent {${COORDINATOR_KINDS.join("|")}} --phase {nome} [--since ISO] [--session-id UUID] [--dry-run]`,
    );
    process.exit(2);
  }
  if (resolved.note) console.error(`[coordinator-usage-estimate] ${resolved.note}`);
  const edition = resolved.edition;
  const phase = values.phase ?? "checkpoint";
  const sessionId = values["session-id"] ?? currentSessionId(process.env);
  // #15121: run-log do checkout principal, mesmo com o cwd preso num worktree.
  const rootDir = resolveMainCheckoutRoot();
  const result = estimateCoordinatorUsage({
    edition,
    agent,
    sinceIso: values.since,
    sessionId,
    rootDir,
  });
  const details = estimateToDetails(result, phase, sessionId);
  if (flags.has("dry-run")) {
    console.log(JSON.stringify({ edition, agent, message: COORDINATOR_ESTIMATE_MESSAGE, details }, null, 2));
    return;
  }
  logEvent({
    edition,
    stage: null,
    agent,
    level: "info",
    message: COORDINATOR_ESTIMATE_MESSAGE,
    details,
  }, rootDir);
  console.log(
    result.status === "ok"
      ? `✓ ${COORDINATOR_ESTIMATE_MESSAGE} gravado: phase="${phase}" tokens=${details.tokens} (cumulativo ${details.cumulative_tokens}, source ${details.source})`
      : `✓ ${COORDINATOR_ESTIMATE_MESSAGE} gravado: phase="${phase}" tokens=null (${details.reason}, source ${details.source})`,
  );
  // ok e unavailable são telemetria válida — a lacuna virou evento (#6634 item 2).
  process.exit(0);
}

if (isMainModule(import.meta.url)) {
  main();
}
