/**
 * capture-stage-usage.ts (#3441)
 *
 * Fecha o gap de instrumentação descrito em #3441: popula `cost_usd`/
 * `tokens_in`/`tokens_out`/`models` em `_internal/stage-status.json` com
 * dados REAIS, capturados via parsing pós-hoc do transcript da sessão Claude
 * Code local (`scripts/lib/session-transcript.ts`) — não estimativa, não
 * placeholder.
 *
 * Chamado pelo orchestrator logo APÓS marcar um stage `done` (o `--end` já
 * precisa estar gravado em `stage-status.json` — este script lê a janela
 * `[start, end]` do próprio stage e agrega todo `usage` de assistant message
 * dentro dela). Idempotente: re-rodar recomputa e sobrescreve os mesmos
 * campos; não toca `status`/`start`/`end`/`duration_ms`.
 *
 * Uso:
 *   npx tsx scripts/capture-stage-usage.ts --edition-dir data/editions/260508 --stage 1
 *   npx tsx scripts/capture-stage-usage.ts --edition-dir data/editions/260508 --stage 1 --dry-run
 *   # override explícito de janela (default: lê start/end do próprio row):
 *   npx tsx scripts/capture-stage-usage.ts --edition-dir ... --stage 1 \
 *     --start 2026-05-08T08:30:00Z --end 2026-05-08T08:48:00Z
 *   # análise pós-hoc de uma sessão que não é a corrente:
 *   npx tsx scripts/capture-stage-usage.ts --edition-dir ... --stage 1 --session-id <uuid>
 *   # comportamento pré-#5413 (soma TODAS as sessões da janela):
 *   npx tsx scripts/capture-stage-usage.ts --edition-dir ... --stage 1 --all-sessions
 *
 * #14115 — além dos totais, grava `model_usage` (por modelo) e `turn_stats`
 * (turnos do thread principal, contexto do 1º turno, mediana/máximo por
 * turno, cache_read x cache_creation). Com `--stage 4` e a sessão
 * identificada, deriva também o timing de cada ajuste do gate 4 (transcript
 * + watcher do preview) e grava no run-log, ver
 * `scripts/lib/stage4-adjust-derive.ts`. `--root-dir` (só teste) troca a
 * raiz do run-log.
 *
 * #5413 — por default conta só a sessão que invocou o script
 * (`CLAUDE_CODE_SESSION_ID`). Antes somava toda sessão Claude Code ativa no
 * mesmo repo dentro da janela do stage: medido na edição 260814, isso inflou
 * o total em 29% (303M de 1.001M vieram de 5 sessões paralelas). O resultado
 * agora sempre carrega `session_filter` e `sessions_excluded` — e
 * `subagent_tokens_in: null`, que significa SEM DISPATCH DE `Agent()` nesta
 * janela (até o #7084: NÃO REGISTRADO pelo harness — ver nota abaixo), nunca
 * "custou zero".
 *
 * Fail-soft (#738-adjacent, mesma disciplina de `update-stage-status.ts`):
 * qualquer condição impeditiva (sem timestamps, sem diretório de transcripts
 * local, sem entradas de usage na janela, fallback `all_sessions` por
 * `session_file_not_found` sem `--all-sessions` explícito — #6170 item 3)
 * imprime `source: "unavailable"` + `reason` e sai com status 0 — NUNCA
 * escreve zero/null nem custo de sessão alheia como se fosse dado real do
 * stage, e nunca bloqueia o pipeline.
 *
 * #6170 — `session_filter_reason` (`no_session_id` | `session_file_not_found`)
 * agora sobrevive ao persist em `stage-status.json` (item 1) e, quando o
 * motivo é `session_file_not_found` (a sessão tem id mas NUNCA escreveu
 * transcript — comprovado ao vivo nas edições 260826/260827, causado por
 * `claude --print --no-session-persistence` no runner agendado, ver
 * `scripts/edicao-agendada/run-scheduled-edicao.ts`), o script não grava mais o
 * agregado contaminado — degrada pra `source: "unavailable"` (item 3), a
 * menos que `--all-sessions` tenha sido pedido explicitamente. `no_session_id`
 * (env var ausente, sem sinal de qual sessão é a nossa) continua com o
 * best-effort de sempre — mais ambíguo, sem confirmação ao vivo de que é
 * sempre 100% alheio.
 *
 * Requer sessão LOCAL — `~/.claude/projects/` não existe (ou não reflete a
 * sessão corrente) em ambiente cloud/worktree efêmero. Ver
 * `scripts/lib/session-transcript.ts` pro detalhe do que é capturável — desde
 * o #7084, custo de subagente (`Agent()`, qualquer modo de isolamento
 * incluindo worktree) É capturado, lido de `{sessionId}/subagents/*.jsonl`;
 * `subagent_tokens_in: null` acima passou a significar "sem dispatch de
 * `Agent()` nesta janela", não mais "harness nunca registra" (era o caso até
 * o #5413).
 *
 * #17936: em sessão `agy` (`DIARIA_EDITION_BACKEND=agy`) o uso sai do
 * transcript do Antigravity (`scripts/lib/agy-transcript.ts`), sem varrer os do
 * Claude Code. `--transcripts-dir` ou `--all-sessions` voltam ao caminho do Claude.
 *
 * Output: JSON em stdout — `{ source: "session_transcript", ... }` em
 * sucesso, `{ source: "unavailable", reason, ... }` quando não há dado real
 * a capturar.
 */

import { existsSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs as parseArgsLib, isMainModule, refuseDryRunValue } from "./lib/cli-args.ts";
import { loadDoc, saveDoc, applyUpdate, type StageRow } from "./update-stage-status.ts";
import {
  collectUsageInWindow,
  currentSessionId,
  resolveTranscriptsDir,
  type CollectUsageOptions,
  type SessionFilterMode,
  type SessionFilterReason,
  type UsageWindowResult,
} from "./lib/session-transcript.ts";
import { editionDateMs, estimateCallCostUsd, shortModelName } from "./lib/pricing.ts";
import { PUBLICA_PHASES_FILE, parsePhaseEvents, videoPartMainThreadIntervals } from "./lib/diaria/publica-phases.ts";
import { modelUsageFromEntries, summarizeTurnStats, type ModelUsageMap, type TurnStats } from "./lib/usage-breakdown.ts";
import { isAgySession, readAgyUsage } from "./lib/agy-transcript.ts";
import {
  deriveAdjustTimings,
  dropAlreadyLogged,
  parseMainThreadTimeline,
  watcherCyclesFromRunLog,
} from "./lib/stage4-adjust-derive.ts";
import { logEvent, resolveRunLogPath } from "./lib/run-log.ts";
import { readRunLogLines, runLogExists } from "./lib/run-log-segments.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export interface CaptureResult {
  source: "session_transcript" | "agy_transcript" | "unavailable";
  reason?: string;
  path?: string;
  stage?: number;
  tokens_in?: number;
  tokens_out?: number;
  cost_usd?: number;
  cost_partial?: boolean;
  models?: string[];
  sessions_scanned?: number;
  entries_matched?: number;
  /** `current_session` | `all_sessions` — ver #5413. */
  session_filter?: SessionFilterMode;
  session_filter_reason?: SessionFilterReason;
  /** Sessões concorrentes com turnos na mesma janela que ficaram de fora. */
  sessions_excluded?: number;
  /**
   * `null` = sem dispatch de `Agent()` nesta janela, não zero. Campo
   * explícito de propósito: antes do #5413 esse custo não tinha campo nenhum
   * — ficava simplesmente ausente, e `tokens_in` era lido como se já fosse o
   * total do stage. O buraco não inflava o número, tornava-o incompleto sem
   * deixar rastro. Entre o #5413 e o #7084 o campo existia mas ficava
   * SEMPRE `null` (harness não gravava transcript de subagente nenhum); desde
   * o #7084 (`scripts/lib/session-transcript.ts`) o dado real é capturado de
   * `{sessionId}/subagents/*.jsonl` quando presente.
   */
  subagent_tokens_in?: number | null;
  subagent_tokens_out?: number | null;
  /**
   * Linhas de transcript que pareciam um evento JSON válido mas falharam
   * `JSON.parse` (#5423) — sinal de truncamento por escrita concorrente, não
   * escopado à janela do stage (linha malformada não tem timestamp legível).
   * `0` é o caso normal.
   */
  parse_errors?: number;
  /**
   * #12655: uso da sessão dentro da janela do stage que pertence a OUTRA
   * parte (o vídeo da `/diaria-publica` no thread principal, pela telemetria
   * `_internal/publica-phases.jsonl`) e ficou fora de `tokens_in`/`tokens_out`.
   * Ausente = nenhum intervalo de outra parte na janela.
   */
  excluded_other_parts?: { entries: number; tokens_in: number; tokens_out: number; labels: string[]; parse_problems?: string[] };
  /** #14115: `tokens_*`/`cost_usd` por modelo (chave = `shortModelName`). */
  model_usage?: ModelUsageMap;
  /** #14115: turnos do thread principal, contexto por turno e separação de cache. */
  turn_stats?: TurnStats;
  /**
   * #14115 item 3: ajustes do gate 4 derivados do transcript + watcher do
   * preview (só `--stage 4`). `derived` = pedidos seguidos de edição no
   * disco; `logged` = eventos novos gravados no run-log (re-rodar não
   * duplica); `error` = a derivação falhou (nunca bloqueia a captura).
   */
  stage4_adjusts?: { derived: number; logged: number; error?: string };
}

/**
 * Campos de diagnóstico do #5413, num só lugar — os dois retornos de
 * `captureUsageForWindow` (sucesso e `no_usage_records_in_window`) precisam
 * carregar exatamente o mesmo conjunto. Duplicar isso à mão foi o que fez o
 * `sessions_excluded` sumir do branch vazio na primeira versão desta issue.
 */
function describeWindowFilter(
  window: UsageWindowResult,
): Pick<
  CaptureResult,
  | "session_filter"
  | "session_filter_reason"
  | "sessions_excluded"
  | "subagent_tokens_in"
  | "subagent_tokens_out"
  | "parse_errors"
  | "excluded_other_parts"
> {
  return {
    session_filter: window.sessionFilter,
    ...(window.sessionFilter === "all_sessions"
      ? { session_filter_reason: window.filterReason }
      : {}),
    sessions_excluded: window.sessionsExcluded,
    subagent_tokens_in: window.subagentTokensIn,
    subagent_tokens_out: window.subagentTokensOut,
    parse_errors: window.parseErrors,
    ...(window.excludedByInterval && window.excludedByInterval.labels.length + window.excludedByInterval.entries > 0
      ? {
          excluded_other_parts: {
            entries: window.excludedByInterval.entries,
            tokens_in: window.excludedByInterval.tokensIn,
            tokens_out: window.excludedByInterval.tokensOut,
            labels: window.excludedByInterval.labels,
          },
        }
      : {}),
  };
}

/**
 * Núcleo puro: dado a janela [start, end] + diretório de transcripts +
 * edition id (pra resolver pricing intro/standard), retorna o resultado
 * agregado — SEM tocar disco de `stage-status.json`. Separado do CLI pra ser
 * testável sem fixtures de stage-status.
 */
export function captureUsageForWindow(
  transcriptsDir: string,
  start: string | undefined,
  end: string | undefined,
  editionId: string,
  opts: CollectUsageOptions & {
    /**
     * `true` só quando o chamador pediu `--all-sessions` explicitamente
     * (análise pós-hoc deliberada) — nesse caso o fallback pra `all_sessions`
     * é o comportamento PEDIDO, não um acidente de sessão não-identificável,
     * e o guard de `session_file_not_found` abaixo (#6170) não se aplica.
     * `false`/omitido (default, caminho automático do pipeline) é onde o
     * guard vale.
     */
    explicitAllSessions?: boolean;
  } = {},
): CaptureResult {
  if (!start || !end) {
    return { source: "unavailable", reason: "missing_stage_timestamps" };
  }
  if (!existsSync(transcriptsDir)) {
    return { source: "unavailable", reason: "no_local_transcripts_dir" };
  }
  const window = collectUsageInWindow(transcriptsDir, start, end, opts);

  // #6170 item 3 — `session_file_not_found` prova que a sessão-alvo (via
  // `CLAUDE_CODE_SESSION_ID` ou `--session-id`) NUNCA escreveu transcript
  // nenhum: o arquivo procurado simplesmente não existe no diretório. Isso
  // significa que 0% das entradas somadas em `all_sessions` podem ser dela —
  // sempre 100% de sessões concorrentes, nunca uma mistura. Diferente de
  // `no_session_id` (variável de ambiente ausente — mais ambíguo, ocorre em
  // invocação manual/CLI standalone; preserva o best-effort de sempre) e
  // diferente de `--all-sessions` explícito (`opts.explicitAllSessions`,
  // pedido deliberado de análise agregada pós-hoc — o chamador SABE que está
  // pedindo a soma de tudo), aqui há certeza de contaminação total. Gravar
  // esse número seria "pior que zero" — mesma disciplina do #5475
  // (`no_usage_records_in_window` abaixo já trata isso pro caso de sessão
  // corretamente identificada mas sem turnos na janela).
  //
  // Achado ao vivo que motivou este guard: edições 260826 e 260827 — Stage 0
  // e Stage 1 rodados via `claude --print --no-session-persistence`
  // (`scripts/edicao-agendada/run-scheduled-edicao.ts`, um spawn novo por stage
  // pra contexto limpo) nunca persistem transcript em `~/.claude/projects/`.
  // `session_filter_reason` bateu `session_file_not_found` nas duas edições
  // (não `no_session_id` — a hipótese original da issue); o Stage 1 de
  // 260826 atribuiu 14,08M de tokens de duas sessões alheias antes deste fix.
  if (
    !opts.explicitAllSessions &&
    window.sessionFilter === "all_sessions" &&
    window.filterReason === "session_file_not_found"
  ) {
    return {
      source: "unavailable",
      reason: "session_filter_fallback_session_file_not_found",
      sessions_scanned: window.sessionsScanned,
      ...describeWindowFilter(window),
    };
  }

  if (window.entries.length === 0) {
    // `sessions_excluded` importa MAIS aqui do que no caminho de sucesso: a
    // sessão corrente sem turno na janela + uma concorrente COM turnos é
    // exatamente o caso em que "custo zero" e "o stage não foi medido" se
    // parecem. Omitir o campo neste branch tornaria os dois indistinguíveis —
    // que é o defeito que esta issue existe pra matar, reintroduzido no lugar
    // onde menos se olharia.
    return {
      source: "unavailable",
      reason: "no_usage_records_in_window",
      sessions_scanned: window.sessionsScanned,
      ...describeWindowFilter(window),
    };
  }

  const fallbackDateMs = editionDateMs(editionId);
  const costOf = (entry: (typeof window.entries)[number]): number | null => {
    const entryDateMs = new Date(entry.timestamp).getTime();
    const dateMs = Number.isFinite(entryDateMs) ? entryDateMs : fallbackDateMs;
    const usage = {
      input_tokens: entry.inputTokens,
      output_tokens: entry.outputTokens,
      cache_creation_input_tokens: entry.cacheCreationInputTokens,
      cache_read_input_tokens: entry.cacheReadInputTokens,
    };
    return estimateCallCostUsd(usage, entry.model, dateMs);
  };
  let costUsd = 0;
  let costPartial = false;
  for (const entry of window.entries) {
    const callCost = costOf(entry);
    if (callCost === null) {
      costPartial = true; // modelo não-Claude (ex: Gemini) — tokens contam, custo não
      continue;
    }
    costUsd += callCost;
  }

  const models = [...new Set(window.models.map(shortModelName))].sort();

  return {
    source: "session_transcript",
    tokens_in: window.tokensIn,
    tokens_out: window.tokensOut,
    cost_usd: Math.round(costUsd * 1_000_000) / 1_000_000,
    cost_partial: costPartial,
    models,
    sessions_scanned: window.sessionsScanned,
    entries_matched: window.entries.length,
    ...describeWindowFilter(window),
    model_usage: modelUsageFromEntries(window.entries, costOf),
    turn_stats: summarizeTurnStats(window.entries),
  };
}

/**
 * #17936: mesma janela, lida da conversa do `agy`. Sem `cost_usd`: a assinatura
 * não cobra por chamada e o Gemini não tem preço na tabela.
 *
 * `subagent_tokens_*: null` aqui quer dizer NÃO MEDIDO (`agy-agent.ts` não
 * deixa transcript), e não "sem dispatch".
 */
export function captureAgyUsageForWindow(
  conversationId: string | null,
  start: string | undefined,
  end: string | undefined,
  opts: { excludeIntervals?: ReadonlyArray<{ start: number; end: number; label?: string }>; home?: string } = {},
): CaptureResult {
  if (!start || !end) return { source: "unavailable", reason: "missing_stage_timestamps" };
  const read = readAgyUsage(conversationId, opts.home);
  if (!read.ok) return { source: "unavailable", reason: read.reason };

  const startMs = Date.parse(start);
  const endMs = Date.parse(end);
  const entries: typeof read.entries = [];
  const excluded = { entries: 0, tokens_in: 0, tokens_out: 0 };
  const labels = new Set<string>();
  for (const e of read.entries) {
    const ts = Date.parse(e.timestamp);
    if (!(ts >= startMs && ts <= endMs)) continue;
    const other = opts.excludeIntervals?.find((i) => ts >= i.start && ts <= i.end);
    if (!other) {
      entries.push(e);
      continue;
    }
    excluded.entries++;
    excluded.tokens_in += e.inputTokens + e.cacheReadInputTokens;
    excluded.tokens_out += e.outputTokens;
    if (other.label) labels.add(other.label);
  }
  const common: Partial<CaptureResult> = {
    session_filter: "current_session",
    parse_errors: read.parseErrors,
    ...(excluded.entries ? { excluded_other_parts: { ...excluded, labels: [...labels].sort() } } : {}),
  };
  if (entries.length === 0) return { source: "unavailable", reason: "no_usage_records_in_window", ...common };

  return {
    source: "agy_transcript",
    tokens_in: entries.reduce((n, e) => n + e.inputTokens + e.cacheReadInputTokens, 0),
    tokens_out: entries.reduce((n, e) => n + e.outputTokens, 0),
    cost_partial: true,
    models: [...new Set(entries.map((e) => shortModelName(e.model)))].sort(),
    sessions_scanned: 1,
    entries_matched: entries.length,
    sessions_excluded: 0,
    subagent_tokens_in: null,
    subagent_tokens_out: null,
    ...common,
    model_usage: modelUsageFromEntries(entries, () => null),
    turn_stats: summarizeTurnStats(entries),
  };
}

/**
 * #9594: a row já tem custo/tokens gravados? Mesmo critério do invariante
 * `stage-usage-captured` (#5475) — basta um dos dois.
 *
 * @pure
 */
export function hasCapturedUsage(row: Pick<StageRow, "cost_usd" | "tokens_in">): boolean {
  return row.cost_usd !== undefined || row.tokens_in !== undefined;
}

/**
 * #12655: intervalos em que o thread principal da `/diaria-publica` trabalhou
 * na parte de VÍDEO (telemetria `publica-phases`), para tirar da janela das
 * Etapas 5/6. Arquivo ausente = nada a tirar. Arquivo ilegível ou linha fora
 * do schema vira `problems` (vai para `excluded_other_parts.parse_problems`
 * no resultado, além do aviso no stderr): a separação pode estar incompleta.
 * Tarefa sem fim gravado sai rotulada `(aberta)` e vai só até o próximo
 * `start` do thread principal (`videoPartMainThreadIntervals`).
 */
export function publicaVideoIntervals(
  editionDir: string,
  sessionId: string | null,
  windowEnd: string | undefined,
): { intervals: Array<{ start: number; end: number; label: string }>; problems: string[] } | undefined {
  const path = resolve(editionDir, PUBLICA_PHASES_FILE);
  if (!existsSync(path)) return undefined;
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (e) {
    const msg = `${path} ilegível (${(e as Error).message}): uso do vídeo não separado do stage`;
    console.error(`[aviso] ${msg}`);
    return { intervals: [], problems: [msg] };
  }
  const { events, problems } = parsePhaseEvents(raw);
  for (const p of problems) console.error(`[aviso] ${path}: ${p}`);
  const openUntil = windowEnd ? Date.parse(windowEnd) : Date.now();
  return {
    intervals: videoPartMainThreadIntervals(events, sessionId, openUntil).map((i) => ({
      start: i.start,
      end: i.end,
      label: `${i.phase}/${i.part}${i.open ? " (aberta)" : ""}`,
    })),
    problems,
  };
}

/** Lê o run-log linha a linha; linha inválida é pulada (append-only, muitos produtores). */
function readRunLogEntries(path: string): Array<Record<string, unknown>> {
  if (!runLogExists(path)) return [];
  const out: Array<Record<string, unknown>> = [];
  for (const line of readRunLogLines(path)) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // linha parcial — ignora
    }
  }
  return out;
}

/**
 * #14115 item 3: deriva do transcript da sessão + ciclos do watcher do
 * preview a perna pedido→edição de cada ajuste do gate 4 e grava um evento
 * por ajuste no run-log (formato do `log-stage4-adjust-timing.ts`, com
 * `source: "derived-transcript"`). Janela: do `gate_at` (ou `start`, quando o
 * `gate_at` não é uma data) ao `end` da Etapa 4. Só com a sessão
 * identificada: o transcript precisa ser o da própria edição. Fail-soft:
 * erro vira `error`, nunca lança.
 */
export function deriveStage4Adjusts(opts: {
  transcriptsDir: string;
  sessionId: string;
  editionId: string;
  row: Pick<StageRow, "start" | "gate_at" | "end">;
  rootDir: string;
  dryRun: boolean;
}): { derived: number; logged: number; error?: string } {
  try {
    const sessionFile = resolve(opts.transcriptsDir, `${opts.sessionId}.jsonl`);
    if (!existsSync(sessionFile)) return { derived: 0, logged: 0, error: "session_file_not_found" };
    const gateMs = opts.row.gate_at ? Date.parse(opts.row.gate_at) : NaN;
    const startMs = Number.isFinite(gateMs) ? gateMs : Date.parse(opts.row.start ?? "");
    const endMs = Date.parse(opts.row.end ?? "");
    const logPath = resolveRunLogPath(opts.rootDir);
    const runLog = readRunLogEntries(logPath);
    const derived = deriveAdjustTimings({
      timeline: parseMainThreadTimeline(readFileSync(sessionFile, "utf8")),
      cycles: watcherCyclesFromRunLog(runLog, opts.editionId),
      windowStartMs: startMs,
      windowEndMs: endMs,
    });
    const fresh = dropAlreadyLogged(derived, runLog, opts.editionId);
    if (!opts.dryRun) {
      for (const d of fresh) {
        logEvent(
          {
            edition: opts.editionId,
            stage: 4,
            agent: "capture-stage-usage",
            level: d.withinTarget10s ? "info" : "warn",
            message: "gate revisao: timing do ajustar (derivado do transcript)",
            details: { description: null, ...d },
          },
          opts.rootDir,
        );
      }
    }
    return { derived: derived.length, logged: opts.dryRun ? 0 : fresh.length };
  } catch (e) {
    return { derived: 0, logged: 0, error: (e as Error).message };
  }
}

async function main(): Promise<void> {
  if (refuseDryRunValue(process.argv.slice(2), "capture-stage-usage")) { process.exitCode = 2; return; } // #17711
  const { values, flags } = parseArgsLib(process.argv.slice(2));
  const editionDirRaw = values["edition-dir"];
  const stageRaw = values["stage"];
  if (!editionDirRaw || !stageRaw) {
    console.error(
      "Uso: npx tsx scripts/capture-stage-usage.ts --edition-dir <path> --stage N " +
        "[--start ISO] [--end ISO] [--transcripts-dir <path>] [--dry-run] " +
        "[--session-id <id>] [--all-sessions] [--if-missing] [--root-dir <path>]",
    );
    process.exit(2);
  }
  const stage = parseInt(stageRaw, 10);
  if (isNaN(stage)) {
    console.error("--stage precisa ser um número");
    process.exit(2);
  }

  const editionDir = resolve(ROOT, editionDirRaw);
  const editionId = editionDir.replace(/[/\\]$/, "").split(/[\\/]/).pop() ?? "";
  const doc = loadDoc(editionDir, editionId);
  const row: StageRow | undefined = doc.rows.find((r) => r.stage === stage);

  // `doc.rows` só cobre STAGES (0-6, ver makeInitialDoc) — um --stage fora
  // desse conjunto não tem onde persistir, mesmo que o transcript tenha dado
  // real. Falhar cedo aqui evita reportar `source: "session_transcript"`
  // (sucesso) sem gravar nada, o que seria enganoso pro caller.
  if (!row) {
    console.log(JSON.stringify({ source: "unavailable", reason: "stage_not_tracked", stage }));
    return;
  }

  // #9594: `--if-missing` = backstop idempotente. O §6b-7 do Stage 6 re-captura o
  // Stage 5 (mesma sessão em /diaria-5-publicacao) só quando ele ficou sem
  // custo — nunca sobrescreve uma captura que já deu certo.
  if (flags.has("if-missing") && hasCapturedUsage(row)) {
    console.log(JSON.stringify({ source: "skipped", reason: "already_captured", stage }));
    return;
  }

  const start = values["start"] ?? row.start;
  const end = values["end"] ?? row.end;
  const transcriptsDir = values["transcripts-dir"] ?? resolveTranscriptsDir(process.cwd());

  // #5413: por default conta só a sessão que invocou este script — ele roda
  // via Bash tool DE DENTRO da sessão da edição, então `CLAUDE_CODE_SESSION_ID`
  // identifica o transcript certo. `--all-sessions` recupera o comportamento
  // antigo (varre o diretório inteiro) pra uso pontual em análise pós-hoc.
  const sessionId = flags.has("all-sessions")
    ? null
    : (values["session-id"] ?? currentSessionId());

  const videoParts = stage === 5 || stage === 6 ? publicaVideoIntervals(editionDir, sessionId, end) : undefined;
  const agy = isAgySession() && !flags.has("all-sessions") && !values["transcripts-dir"];
  const result = agy
    ? captureAgyUsageForWindow(sessionId, start, end, { excludeIntervals: videoParts?.intervals })
    : captureUsageForWindow(transcriptsDir, start, end, editionId, {
        sessionId,
        explicitAllSessions: flags.has("all-sessions"),
        excludeIntervals: videoParts?.intervals,
      });
  result.stage = stage;
  if (videoParts?.problems.length) {
    result.excluded_other_parts = {
      ...(result.excluded_other_parts ?? { entries: 0, tokens_in: 0, tokens_out: 0, labels: [] }),
      parse_problems: videoParts.problems,
    };
  }

  if (result.source === "unavailable") {
    console.log(JSON.stringify(result));
    return; // fail-soft: nunca bloqueia, nunca escreve dado fabricado
  }

  if (!flags.has("dry-run")) {
    const newDoc = applyUpdate(
      doc,
      {
        stage,
        status: row.status, // preserva status existente — este script nunca transiciona stage
        cost_usd: result.cost_usd,
        tokens_in: result.tokens_in,
        tokens_out: result.tokens_out,
        models: result.models,
        // #5413: a procedência viaja junto com o número. Sem isso o
        // diagnóstico existiria só no stdout desta invocação e sumiria —
        // quem investigar uma anomalia de custo semanas depois via
        // `aggregate-costs.ts` não teria como saber se o stage foi medido
        // isolado ou somando sessão concorrente.
        session_filter: result.session_filter,
        // #6170: propaga o motivo do fallback pra `all_sessions` até o
        // persist — `StageRow`/`applyUpdate` tratam a presença da chave
        // (mesmo `undefined`) como o sinal pra limpar um motivo de um
        // fallback anterior quando este `session_filter` for `current_session`.
        session_filter_reason: result.session_filter_reason,
        sessions_excluded: result.sessions_excluded,
        subagent_tokens_in: result.subagent_tokens_in,
        subagent_tokens_out: result.subagent_tokens_out,
        parse_errors: result.parse_errors,
        model_usage: result.model_usage, // #14115
        turn_stats: result.turn_stats, // #14115
      },
      new Date().toISOString(),
    );
    saveDoc(editionDir, newDoc);
    result.path = resolve(editionDir, "_internal", "stage-status.json");
  }

  // #14115 item 3: o playbook já roda este script ao fechar a Etapa 4; é
  // daqui que a medição do loop "ajustar" sai, sem depender do orchestrator.
  if (!agy && stage === 4 && sessionId && result.session_filter === "current_session") {
    result.stage4_adjusts = deriveStage4Adjusts({
      transcriptsDir,
      sessionId,
      editionId,
      row: { start, gate_at: row.gate_at, end },
      // `--root-dir` só para teste: aponta o run-log para um tmpdir.
      rootDir: values["root-dir"] ?? ROOT,
      dryRun: flags.has("dry-run"),
    });
  }

  console.log(JSON.stringify(result));
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error("Fatal:", e);
    process.exit(1);
  });
}
