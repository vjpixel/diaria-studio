/**
 * scripts/lib/stage-status.ts — lógica de `update-stage-status.ts` (#960)
 *
 * Movida do CLI `scripts/update-stage-status.ts` em #14001, sem mudança de
 * comportamento: o CLI ficou com o parse de argumentos e o `main()` e
 * reexporta este módulo. Os comandos citados abaixo seguem sendo o CLI.
 *
 * Mantém `stage-status.md` na raiz da edição com visão unificada de tempo +
 * custo por stage, atualizado **incrementalmente** durante o pipeline. Editor
 * que abre o Drive durante runs longos (30+ min) vê o progresso ao invés de
 * só ver o resultado final.
 *
 * Substitui (eventualmente) `_internal/cost.md` (visível só pós-pipeline) +
 * o medidor por mtime (`stage-timing`, removido na #16520).
 *
 * Uso:
 *   # Inicializar (todos stages = pending) — chamado pelo orchestrator no Stage 0:
 *   npx tsx scripts/update-stage-status.ts --edition-dir data/editions/260508 --init
 *
 *   # Atualizar uma linha — chamado pelo orchestrator ao terminar cada stage:
 *   npx tsx scripts/update-stage-status.ts --edition-dir data/editions/260508 \
 *     --stage 1 --status done \
 *     [--start "2026-05-08T08:30:00Z"] [--end "2026-05-08T08:48:00Z"] \
 *     [--duration-ms 1080000] [--cost-usd 0.45] \
 *     [--tokens-in 1200000] [--tokens-out 85000] \
 *     [--models "haiku-4-5,opus-4-7"]
 *
 * Idempotente: re-rodar com mesmo `--stage` atualiza a linha existente em vez
 * de duplicar. Falha de IO não bloqueia (best-effort, observabilidade).
 *
 * Output: JSON `{ path, stage_updated, totals }` em stdout.
 */

import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
} from "node:fs";
import { resolve } from "node:path";
import { fmtTimeBrt, fmtDuration } from "./format.ts";
import { isKitReviewStatus } from "./kit-review-record.ts";
import {
  KIT_PUBLISHED_FILE,
  KIT_REVIEW_FILE,
  KIT_STATE_UNREADABLE,
  loadKitPublished,
  loadKitReview,
} from "./newsletter-publish-state.ts";
import { editionAammddFromDir } from "./edition-scheduled-at.ts";
import { getMachineId } from "./machine-id.ts"; // #3119: tageia o doc com a máquina que iniciou a run
import type { SessionFilterReason } from "./session-transcript.ts"; // #6170
import type { ModelUsageMap, TurnStats } from "./usage-breakdown.ts"; // #14115

export type StageStatus = "pending" | "running" | "done" | "failed";

/** #9597: o que uma execução CLI individual do stage consumiu. */
export interface CliRunLogEntry {
  num_turns?: number;
  /** `terminal_reason`/`subtype` da execução (ex: `success`, `error_max_turns`). */
  terminal_reason?: string;
  cost_usd?: number;
  /** #14115: tokens/custo por modelo DESTA execução (do `modelUsage` do envelope). */
  model_usage?: ModelUsageMap;
}

export interface StageRow {
  stage: number;
  status: StageStatus;
  start?: string; // ISO
  end?: string;
  gate_at?: string; // ISO — when gate was presented to editor (#1517)
  duration_ms?: number; // total (start → end), includes gate wait
  pipeline_ms?: number; // pipeline only (start → gate_at), excludes gate wait (#1517)
  cost_usd?: number;
  tokens_in?: number;
  tokens_out?: number;
  models?: string[];
  /**
   * Procedência do número acima (#5413). Sem isto, `tokens_in`/`cost_usd`
   * ficam sem como ser auditados depois: `aggregate-costs.ts` compara custo
   * entre edições semanas mais tarde e não teria como saber se aquele stage
   * foi medido com a sessão isolada ou somando sessões concorrentes.
   *
   * `all_sessions` = número possivelmente contaminado (comportamento
   * pré-#5413, ou fallback). `sessions_excluded > 0` sob `current_session` =
   * quanta contaminação o filtro evitou. `subagent_tokens_in: null` = sem
   * dispatch de `Agent()` nesta janela, nunca zero (até o #7084 significava
   * "harness não registra custo de subagente"; desde o #7084 o dado é
   * capturado quando existe — ver `scripts/lib/session-transcript.ts`).
   *
   * `cli_json` (#8560) — origem DIFERENTE das outras duas: não vem do
   * transcript local (`~/.claude/projects/`), vem do próprio stdout
   * `--output-format json` do processo `claude --print` que rodou o stage.
   * Usado pelos Stages spawnados isolados por
   * `scripts/lib/edition-stage-runner.ts` (1-4), onde `--no-session-persistence`
   * garante que NENHUM transcript é escrito — `session_filter: "cli_json"`
   * nunca é contaminação (não há sessão concorrente a excluir; é a medição
   * exata daquele processo isolado), por isso não participa dos sinais de
   * `checkTranscriptContamination` (`scripts/lib/control-edition-guard.ts`)
   * do mesmo jeito que `"all_sessions"` participa.
   */
  session_filter?: "current_session" | "all_sessions" | "cli_json";
  /**
   * Motivo do fallback pra `all_sessions` (#6170) — `"no_session_id"` (env
   * var ausente no ponto de chamada) ou `"session_file_not_found"` (arquivo
   * de transcript não localizado). `session-transcript.ts` documenta que
   * `all_sessions` SEMPRE carrega este campo em memória; antes deste tipo
   * existir aqui, `StageRow` não declarava o campo e ele era descartado no
   * persist — a linha ficava com `session_filter: "all_sessions"` sem rastro
   * do porquê, impedindo diagnosticar de onde veio um custo contaminado
   * (achado ao vivo: edição 260826, Stage 1 atribuiu 91% do custo a uma
   * sessão alheia sem esse motivo registrado). Ausente sob `current_session`
   * (não se aplica).
   */
  session_filter_reason?: SessionFilterReason;
  sessions_excluded?: number;
  subagent_tokens_in?: number | null;
  subagent_tokens_out?: number | null;
  /**
   * Linhas de transcript que pareciam um evento JSON válido mas falharam
   * `JSON.parse` (#5423) — sinal de truncamento por escrita concorrente. Ver
   * `parseErrors` em `scripts/lib/session-transcript.ts` e `CaptureResult`
   * em `scripts/capture-stage-usage.ts`. `0`/ausente é o caso normal.
   */
  parse_errors?: number;
  /**
   * #9222: turnos consumidos pelo processo `claude --print` do stage (do
   * envelope `--output-format json`) — base medida pro teto `MAX_TURNS` de
   * `edition-stage-runner.ts`. Ausente quando o stage não foi spawnado ou o
   * stdout não parseou.
   */
  num_turns?: number;
  /** #9222: `terminal_reason`/`subtype` do CLI quando != `success` (ex: `error_max_turns`). */
  terminal_reason?: string;
  /**
   * #9312: quantas execuções `claude --print` do stage estão SOMADAS em
   * `cost_usd`/`tokens_*`/`num_turns` (retry do background-wait, re-run
   * manual depois de `error_max_turns`). Ausente = 1 execução, ou valor vindo
   * de transcript (`session_filter` ≠ `cli_json`).
   */
  cli_runs?: number;
  /**
   * #9597: registro POR execução `claude --print` do stage (append-only, na
   * ordem), pra distinguir 1 execução de 120 turnos de 2 execuções que somam
   * >120 — `num_turns` é soma e `terminal_reason` guarda só a última.
   * Ausente em linhas anteriores ao #9597 (retrocompatível).
   */
  cli_run_log?: CliRunLogEntry[];
  /**
   * #9222: motivo persistente da falha de captura de usage (antes só ia pro
   * `onProgress`, sem rastro) — ex: stdout não parseou. Limpo (`undefined`)
   * numa captura bem-sucedida posterior.
   */
  usage_capture_error?: string;
  /**
   * #14115: `tokens_in`/`tokens_out`/`cost_usd` quebrados POR MODELO (chave =
   * `shortModelName`). Sob `cli_json` vem do `modelUsage` do envelope e soma
   * entre execuções como o total (#9312); sob transcript é recalculado a cada
   * captura. Ausente em linhas anteriores ao #14115: os totais acima seguem
   * sendo a fonte, este campo só os detalha.
   */
  model_usage?: ModelUsageMap;
  /**
   * #14115: turnos e contexto do caminho do transcript (sessão interativa):
   * `num_turns` do thread principal, contexto do 1º turno, mediana e máximo
   * por turno, e a separação cache_read x cache_creation. Não confundir com
   * `num_turns` do topo da linha, que é o do envelope CLI (#9222). Ausente sob
   * `cli_json` (o envelope não traz contexto por turno).
   */
  turn_stats?: TurnStats;
}

export interface StageStatusDoc {
  edition: string;
  rows: StageRow[];
  generated_at: string;
  /**
   * ISO timestamp do início da run atual (#1304). Setado em `--init` e
   * preservado em todos `applyUpdate` subsequentes. Usado por
   * `collect-edition-signals.ts` pra filtrar log entries de runs anteriores
   * da mesma edition ID (caso de teste: `/diaria-test` re-executado).
   * Opcional pra back-compat — docs pré-#1304 não tinham esse campo.
   */
  run_started_at?: string;
  /**
   * Hostname da máquina que iniciou esta run (#3119 — `getMachineId()` de
   * `scripts/lib/machine-id.ts`, mesmo padrão de `Plan.machine_id` do
   * `/diaria-develop`, #3033). `data/editions/{AAMMDD}/_internal/stage-status.json`
   * sincroniza entre máquinas via junction `data/` do Google Drive (ver CLAUDE.md §
   * Setup) — sem este campo, a statusLine de uma máquina não tem como saber
   * se uma edição "em curso" no disco é da PRÓPRIA sessão ou de uma rodada
   * concorrente em outra máquina. Setado em `makeInitialDoc()` e preservado
   * em todo `applyUpdate` subsequente (mesmo tratamento do `run_started_at`).
   * Ausente em docs legados pré-#3119 → tratar como "identidade desconhecida",
   * nunca filtrar (fail-open) — ver `isForeignStageStatusDoc` em
   * `overnight-statusline.ts`.
   */
  machine_id?: string;
}

export const STAGES = [0, 1, 2, 3, 4, 5, 6] as const;

export const STAGE_LABELS: Record<number, string> = {
  0: "Setup + dedup",
  1: "Pesquisa",
  2: "Escrita",
  3: "Imagens",
  4: "Revisão",
  5: "Publicação",
  6: "Agendamento",
};

// ---------------------------------------------------------------------------
// Format helpers
// ---------------------------------------------------------------------------
// fmtTimeBrt, fmtDuration — imported from ./format.ts

function fmtCost(usd: number | undefined): string {
  if (usd === undefined || usd === null || isNaN(usd)) return "-";
  if (usd === 0) return "$0";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(3)}`;
}

function fmtTokens(n: number | undefined): string {
  if (n === undefined || n === null || isNaN(n)) return "-";
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}

function fmtTokensIO(inT: number | undefined, outT: number | undefined): string {
  if (inT === undefined && outT === undefined) return "-";
  return `${fmtTokens(inT)}/${fmtTokens(outT)}`;
}

function fmtModels(models: string[] | undefined): string {
  if (!models || models.length === 0) return "-";
  return models.join(", ");
}

function fmtStatus(s: StageStatus): string {
  return s;
}

// ---------------------------------------------------------------------------
// Render
// ---------------------------------------------------------------------------

export function renderStageStatus(doc: StageStatusDoc): string {
  const header = `# Stage Status — edição ${doc.edition}`;
  const subtitle = `_Atualizado: ${doc.generated_at} (UTC)_`;
  const lines: string[] = [
    header,
    "",
    subtitle,
    "",
    "| # | Stage | Status | Início (BRT) | Fim (BRT) | Duração | Custo | Tokens (in/out) | Modelos |",
    "|---|-------|--------|--------------|-----------|---------|-------|-----------------|---------|",
  ];
  for (const row of doc.rows) {
    const cells = [
      String(row.stage),
      STAGE_LABELS[row.stage] ?? `Stage ${row.stage}`,
      fmtStatus(row.status),
      fmtTimeBrt(row.start),
      fmtTimeBrt(row.end),
      fmtDuration(row.duration_ms),
      fmtCost(row.cost_usd),
      fmtTokensIO(row.tokens_in, row.tokens_out),
      fmtModels(row.models),
    ];
    lines.push(`| ${cells.join(" | ")} |`);
  }

  // Totals
  const totalDuration = doc.rows.reduce((acc, r) => acc + (r.duration_ms ?? 0), 0);
  const totalCost = doc.rows.reduce((acc, r) => acc + (r.cost_usd ?? 0), 0);
  const totalIn = doc.rows.reduce((acc, r) => acc + (r.tokens_in ?? 0), 0);
  const totalOut = doc.rows.reduce((acc, r) => acc + (r.tokens_out ?? 0), 0);

  lines.push("");
  lines.push(
    `**Total**: ${fmtDuration(totalDuration)} | ${fmtCost(totalCost)} | ${fmtTokensIO(totalIn, totalOut)}`,
  );
  lines.push("");

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Parse (idempotência: reler doc atual, atualizar 1 row, regravar)
// ---------------------------------------------------------------------------

const ROW_RE = /^\|\s*(\d+)\s*\|/;

export function parseStageStatus(md: string): StageStatusDoc | null {
  const editionMatch = md.match(/^# Stage Status — edição (\S+)/m);
  if (!editionMatch) return null;
  const edition = editionMatch[1];
  const lines = md.split("\n");
  const rows: StageRow[] = [];
  for (const line of lines) {
    const m = line.match(ROW_RE);
    if (!m) continue;
    // | # | Stage | Status | Início | Fim | Duração | Custo | Tokens | Modelos |
    const cells = line.split("|").map((c) => c.trim());
    // cells[0]="" cells[1]=# ... cells[10]=""
    if (cells.length < 10) continue;
    const stageNum = parseInt(cells[1], 10);
    if (isNaN(stageNum)) continue;
    const status = cells[3] as StageStatus;
    rows.push({
      stage: stageNum,
      status: ["pending", "running", "done", "failed"].includes(status)
        ? status
        : "pending",
      // demais campos ficam undefined no parse — render usa "-" pra apresentar
      // mas update merge preserva valores conhecidos.
    });
  }
  return {
    edition,
    rows,
    generated_at: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Update logic
// ---------------------------------------------------------------------------

export interface UpdateOpts {
  stage: number;
  status: StageStatus;
  start?: string;
  end?: string;
  gate_at?: string; // #1517
  duration_ms?: number;
  pipeline_ms?: number; // #1517
  cost_usd?: number;
  tokens_in?: number;
  tokens_out?: number;
  models?: string[];
  session_filter?: "current_session" | "all_sessions" | "cli_json"; // #5413, cli_json #8560
  session_filter_reason?: SessionFilterReason; // #6170
  sessions_excluded?: number;
  subagent_tokens_in?: number | null;
  subagent_tokens_out?: number | null;
  parse_errors?: number; // #5423
  num_turns?: number; // #9222
  terminal_reason?: string; // #9222
  cli_runs?: number; // #9312
  cli_run_log?: CliRunLogEntry[]; // #9597
  model_usage?: ModelUsageMap; // #14115
  turn_stats?: TurnStats; // #14115
  usage_capture_error?: string; // #9222 — presença da chave é o critério (undefined limpa)
  /**
   * #8899: opt-in explícito pro auto-bump de `end` numa 2ª chamada `done`/`failed`
   * (ver bloco em `applyUpdate` abaixo). **Só a CLI** (`--status done` digitado/
   * chamado de novo pelo orchestrator, ex: aprovação real do gate bem depois do
   * 1º carimbo) passa `true`. Sem isso, `capture-stage-usage.ts` — que roda
   * "logo após cada --status done" (mesmo turno, poucos segundos depois) só pra
   * backfillar `cost_usd`/`tokens_in/out` preservando `status: row.status` —
   * bateria nesse mesmo branch (mesma shape de opts: status já terminal, sem
   * `--end` explícito, `now` > `end` já gravado por estar alguns segundos à
   * frente) e inflaria `duration_ms` em toda edição, mesmo sem nenhuma
   * reaprovação real ter acontecido. Default `false`/ausente preserva o
   * comportamento de sempre (nenhum auto-bump) pra qualquer outro chamador.
   */
  allowEndAdvance?: boolean;
}

function computePipelineMs(opts: UpdateOpts, existing: StageRow): number | undefined {
  if (opts.pipeline_ms != null) return opts.pipeline_ms;
  // #8866: gate_at é a 1ª apresentação do gate — se já gravado, vence sobre
  // um --gate-at novo (reapresentação após "ajustar"/"editar" não deve
  // esticar pipeline_ms com tempo de iteração do editor).
  const gateAt = existing.gate_at ?? opts.gate_at;
  const start = opts.start ?? existing.start;
  if (gateAt && start) {
    return new Date(gateAt).getTime() - new Date(start).getTime();
  }
  return existing.pipeline_ms;
}

/**
 * #1706: duração total (start → end). Quando `--duration-ms` não é passado OU é
 * passado como 0 (o orchestrator historicamente passava `--duration-ms 0`, o que
 * fazia o report mostrar "-" em todo stage), computa de `end - start` a partir
 * dos timestamps. Trata 0 como "não medido" — stages levam minutos, nunca ~0ms.
 * Retorna `undefined` só quando não há nem duração passada (>0) nem start+end.
 */
export function computeDurationMs(opts: UpdateOpts, existing: StageRow): number | undefined {
  if (opts.duration_ms != null && opts.duration_ms > 0) return opts.duration_ms;
  const start = opts.start ?? existing.start;
  const end = opts.end ?? existing.end;
  if (start && end) {
    const ms = new Date(end).getTime() - new Date(start).getTime();
    if (ms > 0) return ms;
  }
  // duração passada como 0 não sobrescreve um valor já computado antes.
  return existing.duration_ms;
}

/**
 * Atualiza idempotentemente a linha de `stage` no `doc`. Campos undefined
 * em `opts` preservam valor existente. Retorna novo doc.
 */
export function applyUpdate(doc: StageStatusDoc, opts: UpdateOpts, now?: string): StageStatusDoc {
  const newRows = doc.rows.map((r) => {
    if (r.stage !== opts.stage) return r;
    // #1783: auto-carimbo de timestamps quando o caller (playbook) não passa
    // --start/--end. Sem isso, todo stage que transita running→done sem timestamps
    // explícitos ficava sem duração no relatório. start: ao ENTRAR em running, se
    // ainda não há start. end: ao concluir (done/failed), se ainda não há end. Não
    // sobrescreve um start já existente (preserva o original em resume). `now` é
    // injetado (puro/testável); só auto-carimba quando fornecido.
    let start = opts.start ?? r.start;
    if (!start && opts.status === "running" && now) start = now;
    let end = opts.end ?? r.end;
    if (!end && (opts.status === "done" || opts.status === "failed") && now) {
      end = now;
    } else if (
      opts.allowEndAdvance === true &&
      end &&
      opts.end == null &&
      (opts.status === "done" || opts.status === "failed") &&
      now &&
      new Date(now).getTime() > new Date(end).getTime()
    ) {
      // #8899: 2ª chamada `--status done`/`failed` (ex: carimbo cedo demais por
      // erro de execução do orchestrator, #1789, reaprovado pelo editor bem
      // depois) sem `--end` explícito atualiza `end` pra `now` quando posterior
      // ao já gravado — sem isso, o carimbo fica preso no 1º `done` e
      // duração/custo do stage saem subestimados (achado 260928, Stage 4: gate
      // real terminou ~00:30, `stage-status.md` registrou 11min39s do carimbo
      // automático das 22:04 em vez de ~2h20 reais). `--end` explícito continua
      // tendo precedência absoluta (nunca sobrescrito por este auto-bump).
      end = now;
    }
    // #1853: transição pra done/failed SEM start (o mark-running foi pulado —
    // regressão do #1783) deixava o stage sem duração silenciosamente no
    // relatório. Backfill: `start` = `end` do stage ANTERIOR (stages são
    // sequenciais → start ≈ quando o anterior terminou → duração aproximada
    // porém não-vazia). SÓ quando esse end é ANTERIOR ao end deste stage (senão
    // start>end daria duração negativa, que computeDurationMs rejeita → voltaria
    // ao `-` silencioso com um Início depois do Fim no relatório). Quando não há
    // um end-anterior válido, NÃO inventa start=end (daria duração 0, também
    // rejeitada) — warn honesto de que a duração fica vazia.
    if (!start && (opts.status === "done" || opts.status === "failed") && end) {
      const prevEnd = doc.rows.find((x) => x.stage === opts.stage - 1)?.end;
      if (prevEnd && new Date(prevEnd).getTime() < new Date(end).getTime()) {
        start = prevEnd;
        console.error(
          `[update-stage-status] stage_start_backfilled: stage ${opts.stage} marcado ${opts.status} sem start — ` +
            `usando o end do stage ${opts.stage - 1} (${prevEnd}) como start aproximado.`,
        );
      } else {
        console.error(
          `[update-stage-status] stage_start_unbackfillable: stage ${opts.stage} marcado ${opts.status} sem start e ` +
            `sem end de stage anterior anterior a ${end} — duração ficará vazia no relatório. Rode o mark-running (--start).`,
        );
      }
    }
    // Repassa os timestamps efetivos pro cálculo de duração/pipeline.
    const effective: UpdateOpts = { ...opts, start, end };
    return {
      ...r,
      status: opts.status,
      start,
      end,
      // #8866: 1ª apresentação vence — r.gate_at (já gravado) nunca é
      // sobrescrito por uma chamada posterior (reapresentação do gate).
      gate_at: r.gate_at ?? opts.gate_at,
      // #1706: auto-computa de start/end quando não passado ou passado como 0.
      duration_ms: computeDurationMs(effective, r),
      pipeline_ms: opts.pipeline_ms ?? computePipelineMs(effective, r),
      cost_usd: opts.cost_usd ?? r.cost_usd,
      tokens_in: opts.tokens_in ?? r.tokens_in,
      tokens_out: opts.tokens_out ?? r.tokens_out,
      models: opts.models ?? r.models,
      session_filter: opts.session_filter ?? r.session_filter,
      // Igual a subagent_tokens_in/out abaixo: presença da chave é o
      // critério, não `??`. `capture-stage-usage.ts` sempre inclui esta
      // chave (mesmo `undefined`, quando `session_filter` virou
      // `current_session`) — usar `??` preservaria um motivo de um fallback
      // ANTERIOR mesmo depois de uma medição limpa ter substituído o
      // `session_filter` (#6170).
      session_filter_reason:
        "session_filter_reason" in opts ? opts.session_filter_reason : r.session_filter_reason,
      sessions_excluded: opts.sessions_excluded ?? r.sessions_excluded,
      parse_errors: opts.parse_errors ?? r.parse_errors,
      num_turns: opts.num_turns ?? r.num_turns,
      cli_runs: opts.cli_runs ?? r.cli_runs,
      cli_run_log: opts.cli_run_log ?? r.cli_run_log,
      model_usage: opts.model_usage ?? r.model_usage, // #14115
      turn_stats: opts.turn_stats ?? r.turn_stats, // #14115
      // #9222: presença da chave (não `??`) — uma execução posterior que
      // terminou em sucesso precisa poder LIMPAR o motivo de uma anterior.
      terminal_reason: "terminal_reason" in opts ? opts.terminal_reason : r.terminal_reason,
      usage_capture_error: "usage_capture_error" in opts ? opts.usage_capture_error : r.usage_capture_error,
      // `??` NÃO serve aqui: `null` é um valor com significado ("subagente
      // não registrado", #5413) e seria tratado como "não informado",
      // ressuscitando o valor anterior. Presença da chave é o critério.
      subagent_tokens_in: "subagent_tokens_in" in opts ? opts.subagent_tokens_in : r.subagent_tokens_in,
      subagent_tokens_out: "subagent_tokens_out" in opts ? opts.subagent_tokens_out : r.subagent_tokens_out,
    } as StageRow;
  });
  // `...doc` já preserva `run_started_at` (#1304) — não precisa repetir
  // explicitamente. Mantido só o que muda neste update.
  return { ...doc, rows: newRows, generated_at: now ?? new Date().toISOString() };
}

export function makeInitialDoc(edition: string, runStartedAt?: string): StageStatusDoc {
  return {
    edition,
    rows: STAGES.map((s) => ({ stage: s, status: "pending" as StageStatus })),
    generated_at: new Date().toISOString(),
    run_started_at: runStartedAt ?? new Date().toISOString(),
    // #3119: tageia a run com o hostname local — `applyUpdate` preserva o campo
    // em updates subsequentes via `{ ...doc, ... }` (mesmo padrão de `run_started_at`).
    machine_id: getMachineId(),
  };
}

// ---------------------------------------------------------------------------
// Reconcile orphaned running stages (#2525)
// ---------------------------------------------------------------------------

/**
 * Reconciles stages left in `running` state due to interruption (#2525).
 *
 * When the pipeline is interrupted (Claude Code closed, crash, timeout), any
 * stage that was `running` remains `running` forever — blocking the statusline
 * bar from advancing. On resume, this function marks all orphaned `running`
 * stages as `failed` so the orchestrator can decide whether to re-run them.
 *
 * "Orphaned" = status is `running` but no active orchestrator is driving it.
 * The caller (orchestrator resume path) is responsible for detecting this
 * situation — typically by checking that the pipeline is not currently live
 * before calling reconcile.
 *
 * `checkpointEnds` (achado 260716, edição 260706): quando o caller já sabe
 * que um stage "running" órfão na verdade TERMINOU com sucesso (evidência
 * concreta: `_internal/.step-{N}-done.json` existe com `completed_at`), passar
 * o timestamp aqui marca o stage como "done" em vez de "failed" — usando esse
 * timestamp real como `end`. Sem isso, um stage que só não teve seu
 * `update-stage-status --status done` chamado (ex: sessão interrompida bem
 * depois do trabalho real terminar, ou reconciliação manual do editor que só
 * tocou nos arquivos de dados e não neste doc) fica marcado "failed" pra
 * sempre — falso negativo que o Studio UI/dashboard exibiria como falha real.
 * Função continua pura (sem I/O): o caller é responsável por ler os arquivos
 * `.step-N-done.json` do disco e montar esse mapa (ver `--reconcile-running`
 * no CLI abaixo).
 *
 * Returns the list of stage numbers that were reconciled (for logging).
 * Does NOT save to disk — caller must call saveDoc().
 *
 * @param doc       Current stage status document
 * @param now       ISO timestamp to use as `end` for reconciled rows (injectable for testing)
 * @param checkpointEnds  Mapa stage → `completed_at` real (de `.step-N-done.json`), quando conhecido
 * @returns         Updated doc + list of reconciled stage numbers
 */
export function reconcileRunningStages(
  doc: StageStatusDoc,
  now?: string,
  checkpointEnds?: Partial<Record<number, string>>,
): { doc: StageStatusDoc; reconciledStages: number[] } {
  const nowTs = now ?? new Date().toISOString();
  const reconciledStages: number[] = [];

  const newRows = doc.rows.map((r) => {
    if (r.status !== "running") return r;
    reconciledStages.push(r.stage);
    const checkpointEnd = checkpointEnds?.[r.stage];
    const status: StageStatus = checkpointEnd ? "done" : "failed";
    const end = r.end ?? checkpointEnd ?? nowTs;
    const duration_ms =
      r.start && end ? Math.max(0, new Date(end).getTime() - new Date(r.start).getTime()) : r.duration_ms;
    return {
      ...r,
      status,
      end,
      duration_ms,
    } as StageRow;
  });

  return {
    doc: { ...doc, rows: newRows, generated_at: nowTs },
    reconciledStages,
  };
}

/**
 * Lê `_internal/.step-{stage}-done.json` pra cada stage atualmente "running"
 * no doc, quando existir, extraindo `completed_at`. Usado pra alimentar
 * `checkpointEnds` de `reconcileRunningStages` — separado da função pura pra
 * manter I/O isolado e testável independentemente.
 */
export function readStepCheckpointEnds(
  editionDir: string,
  doc: StageStatusDoc,
): Partial<Record<number, string>> {
  const result: Partial<Record<number, string>> = {};
  for (const row of doc.rows) {
    if (row.status !== "running") continue;
    const checkpointPath = resolve(editionDir, "_internal", `.step-${row.stage}-done.json`);
    if (!existsSync(checkpointPath)) continue;
    try {
      const parsed = JSON.parse(readFileSync(checkpointPath, "utf8")) as { completed_at?: string };
      if (parsed.completed_at) result[row.stage] = parsed.completed_at;
    } catch {
      // JSON malformado -- ignora, cai no fallback "failed" existente
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Stage transition gates (#1530, #1563)
// ---------------------------------------------------------------------------

/**
 * Primeira edição real com `05-review-kit.json` (#17493, medido em `data/editions`).
 * Antes dela o Kit publicava sem registrar o review; a falta ali é aviso.
 */
export const KIT_REVIEW_REQUIRED_SINCE = "261008";

export interface StageDoneGate {
  /** Motivo da recusa, ou `null` quando a transição é permitida. */
  block: string | null;
  /** A recusa é o `edition-report.html` ausente (quem chama sugere como gerar). */
  missingReport?: boolean;
  /** Condições não verificáveis: não recusam, mas quem chama tem que mostrar. */
  warnings: string[];
}

/** `--skip newsletter` (manual) ou `none` (skipped): o e-mail não é do pipeline. */
function newsletterOptOut(editionDir: string): boolean {
  try {
    const consent = JSON.parse(
      readFileSync(resolve(editionDir, "_internal", "05-publish-consent.json"), "utf8"),
    ) as { newsletter?: string } | null;
    return consent?.newsletter === "manual" || consent?.newsletter === "skipped";
  } catch {
    return false;
  }
}

/** Etapas 5 e 6 sobre `_internal/newsletter-kit-published.json` (#17493). */
function kitStageGate(editionDir: string, stage: 5 | 6): StageDoneGate {
  const warnings: string[] = [];
  const loadOpts = { logTag: "update-stage-status", warn: (m: string) => warnings.push(m) };
  const allow: StageDoneGate = { block: null, warnings };

  const kit = loadKitPublished(editionDir, loadOpts);
  if (!kit || kit.status === KIT_STATE_UNREADABLE) return allow;
  const status = kit.status?.toLowerCase().trim();
  if (status === "skipped") return allow;

  let problem: string;
  if (stage === 5) {
    // No Kit o resultado do review vive em arquivo próprio (`record-kit-review.ts`).
    const review = loadKitReview(editionDir, loadOpts);
    if (review?.unreadable) return allow;
    if (isKitReviewStatus(review?.review_status)) return allow;
    problem =
      `Stage 5 cannot be marked done without review-test-email loop ` +
      `(${KIT_REVIEW_FILE}: review_status=${review?.review_status ?? "missing"}). ` +
      `Run Agent(review-test-email), then scripts/record-kit-review.ts.`;
    const aammdd = editionAammddFromDir(editionDir);
    if (aammdd && aammdd < KIT_REVIEW_REQUIRED_SINCE) {
      warnings.push(`edição anterior ao registro do review (${KIT_REVIEW_REQUIRED_SINCE}): ${problem}`);
      return allow;
    }
  } else {
    // "published"/"sent": envio imediato anotado à mão, sem horário agendado.
    if (kit.scheduled_at || status === "published" || status === "sent") return allow;
    problem =
      `Stage 6 cannot be marked done without scheduled_at in ${KIT_PUBLISHED_FILE} ` +
      `(status=${kit.status ?? "missing"}). Run scripts/schedule-newsletter-kit.ts first. ` +
      `If Kit already shows the broadcast scheduled or sent, the local record is stale: ` +
      `fix status/scheduled_at there.`;
  }

  if (newsletterOptOut(editionDir)) {
    warnings.push(`newsletter fora do pipeline nesta edição (consent), não recusado: ${problem}`);
    return allow;
  }
  return { block: problem, warnings };
}

/**
 * Registro legado da Beehiiv (`05-published.json`), só para edição sem registro
 * do Kit.
 */
function legacyStageBlockReason(publishedPath: string, stage: 5 | 6): string | null {
  try {
    const pub = JSON.parse(readFileSync(publishedPath, "utf8")) as {
      review_completed?: boolean;
      review_status?: string;
      scheduled_at?: string;
      status?: string;
    };
    if (stage === 6) {
      // "published" = envio imediato, válido sem scheduled_at.
      if (pub.scheduled_at || pub.status === "published") return null;
      return (
        `Stage 6 cannot be marked done without scheduled_at in 05-published.json ` +
        `(status=${pub.status ?? "missing"}). Run the Beehiiv Schedule step first.`
      );
    }
    // Aceita review_completed=true OU review_status terminal. Bloqueia "pending"
    // (loop não rodou). #2525: status "skipped" (newsletter não publicada)
    // também fecha — não há e-mail de teste pra revisar.
    const normalizedStatus = typeof pub.status === "string" ? pub.status.toLowerCase().trim() : undefined;
    const explicitTerminal =
      pub.review_status === "issues_unfixable" ||
      pub.review_status === "inconclusive" ||
      normalizedStatus === "skipped";
    if (pub.review_completed || explicitTerminal) return null;
    return (
      `Stage 5 cannot be marked done without review-test-email loop ` +
      `(05-published.json: review_completed=${pub.review_completed ?? "missing"}, ` +
      `review_status=${pub.review_status ?? "missing"}). Run Agent(review-test-email) first.`
    );
  } catch {
    // Corrupted JSON — outro check pega; não bloqueia transition aqui.
    return null;
  }
}

/**
 * Pre-conditions checked before marking a stage as `done`. Centralized so
 * that BOTH the CLI (`update-stage-status --status done`) and the sentinel
 * auto-update path (`pipeline-sentinel write` via #1563) enforce the same
 * gate.
 *
 * #1577 (Etapa 5): exige o loop de review do e-mail de teste. #1694 (Etapa 6):
 * exige `edition-report.html` e a newsletter agendada. O registro do Kit vale
 * primeiro (#17493); sem ele, o legado; sem nenhum, aviso.
 */
export function evaluateStageDoneGate(editionDir: string, stage: number): StageDoneGate {
  if (stage !== 5 && stage !== 6) return { block: null, warnings: [] };

  if (stage === 6) {
    const reportPath = resolve(editionDir, "_internal", "edition-report.html");
    if (!existsSync(reportPath)) {
      return {
        block: `Stage 6 cannot be marked done without edition report (missing ${reportPath})`,
        missingReport: true,
        warnings: [],
      };
    }
  }

  if (existsSync(resolve(editionDir, "_internal", KIT_PUBLISHED_FILE))) {
    return kitStageGate(editionDir, stage);
  }
  const legacyPath = resolve(editionDir, "_internal", "05-published.json");
  if (existsSync(legacyPath)) {
    return { block: legacyStageBlockReason(legacyPath, stage), warnings: [] };
  }
  if (newsletterOptOut(editionDir)) return { block: null, warnings: [] };
  return {
    block: null,
    warnings: [
      `Stage ${stage} sem registro da newsletter (_internal/${KIT_PUBLISHED_FILE} ausente): ` +
        `não deu pra conferir ${stage === 5 ? "o review do e-mail de teste" : "o agendamento"}. ` +
        `Confira no Kit antes de dar a edição por fechada.`,
    ],
  };
}

/** Só o veredito de `evaluateStageDoneGate`: `null` = transição permitida. */
export function blockReasonForMarkingStageDone(
  editionDir: string,
  stage: number,
): string | null {
  return evaluateStageDoneGate(editionDir, stage).block;
}

// ---------------------------------------------------------------------------
// JSON sidecar (#1216) — canonical storage; MD is presentation only
// ---------------------------------------------------------------------------

/**
 * Load the canonical doc from `_internal/stage-status.json`. Falls back to
 * parsing legacy `stage-status.md` if JSON sidecar missing (back-compat with
 * pre-#1216 editions). Returns `makeInitialDoc` if neither exists.
 *
 * Pre-#1216, `parseStageStatus` only extracted stage+status from MD —
 * start/end/duration/cost/tokens were lost on every re-read. JSON sidecar
 * preserves all fields cleanly.
 */
export function loadDoc(editionDir: string, editionId: string): StageStatusDoc {
  const jsonPath = resolve(editionDir, "_internal", "stage-status.json");
  if (existsSync(jsonPath)) {
    try {
      const parsed = JSON.parse(readFileSync(jsonPath, "utf8")) as StageStatusDoc;
      if (parsed.edition && Array.isArray(parsed.rows)) return parsed;
    } catch {
      // corrupted JSON — fall through to MD parse
    }
  }
  const mdPath = resolve(editionDir, "stage-status.md");
  if (existsSync(mdPath)) {
    const md = readFileSync(mdPath, "utf8");
    return parseStageStatus(md) ?? makeInitialDoc(editionId);
  }
  return makeInitialDoc(editionId);
}

/**
 * Save both JSON sidecar (canonical) and MD (rendered presentation).
 * JSON goes in `_internal/` (not for editor consumption); MD stays at edition
 * root (editor opens during runs).
 */
export function saveDoc(editionDir: string, doc: StageStatusDoc): void {
  const jsonPath = resolve(editionDir, "_internal", "stage-status.json");
  const mdPath = resolve(editionDir, "stage-status.md");
  mkdirSync(resolve(editionDir, "_internal"), { recursive: true });
  writeFileSync(jsonPath, JSON.stringify(doc, null, 2), "utf8");
  writeFileSync(mdPath, renderStageStatus(doc), "utf8");
}
