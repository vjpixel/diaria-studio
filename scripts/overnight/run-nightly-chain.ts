#!/usr/bin/env node
/**
 * scripts/overnight/run-nightly-chain.ts (#10552)
 *
 * Runner da CADEIA NOTURNA agendada no `300`, disparado pela task
 * `Diaria-Nightly-Chain` (`scripts/lib/scheduled-tasks.ts`, 00:15 BRT):
 *
 *   1. `hermes/scripts/opus-daily-diff-review.sh` — review Opus do diff
 *      acumulado do dia, que abre as issues `[daily-review]`. Antes rodava
 *      sozinho às 09:00 pelo job Hermes `645d5debb7f0`.
 *   2. `/diaria-overnight --agendado` headless (`claude --print`), que já
 *      encontra na fila as issues recém-abertas pelo passo 1.
 *
 * **Encadeamento por wrapper, nunca por `exec` dentro do review** (desenho
 * da issue): o overnight sobe QUALQUER que seja o resultado do review —
 * noop, falha, timeout —, porque o backlog existe de qualquer jeito. A falha
 * do review vai pro log e pro exit code (`EXIT_REVIEW_FAILED`, que deixa a
 * unit `failed` e acorda o `Diaria-Systemd-Failed-Units-Alarm`), mas só
 * DEPOIS de o overnight ter rodado. O review continua executável sozinho.
 *
 * **Overnight headless** no molde de `run-scheduled-edicao.ts`:
 *   - `claudeCliEnv` remove `CLAUDE_CLI_STRIPPED_ENV_VARS` (#5608/#6714): o
 *     unit gerado faz `EnvironmentFile=-.env`, e o `.env` tem
 *     `ANTHROPIC_API_KEY` legitimamente. Sessão de Claude Code autentica
 *     SEMPRE pela assinatura claude.ai.
 *   - `--model claude-sonnet-5-6 --effort medium` (#9530, #16181): o mesmo par do
 *     frontmatter da skill e do launcher interativo `start.sh`. Como a
 *     sessão já nasce nesse par, a sonda do #9527 não diverge.
 *   - `DISABLE_AUTOUPDATER=1` só no ambiente do filho (#6891).
 *   - SEM `--no-session-persistence`, ao contrário do runner da edição: a
 *     Fase 0 do overnight lê o PRÓPRIO transcript (sonda
 *     `effective-model-probe.ts`, `coordinator-usage-estimate.ts`).
 *   - `--add-dir=<alvo real de data/>` quando `data/` resolve pra fora do
 *     repo (#10569, mesmo fix do #9086 no runner da edição): no `300`,
 *     `data` é link pro Google Drive, e `--permission-mode acceptEdits` só
 *     aceita escrita dentro do diretório de trabalho. Sem isso, o
 *     `plan.json`/`report.md` da rodada seriam negados sem ninguém pra
 *     aprovar.
 *   - SEM `--max-turns`: o editor decidiu "sem teto" pro modo agendado
 *     (comentário de 19/10/2026 na #10552, mesmo racional do #5272). A
 *     rodada para quando a fila seca; a colisão com a edição segue sob o
 *     guard de colisão editorial da própria skill.
 *   - O registro no `session-registry` é feito pela PRÓPRIA sessão (Fase 0
 *     passo 1, `register --kind overnight --unattended` quando
 *     `--agendado`): o `session_id` é o do processo `claude`, injetado pelo
 *     hook `inject-session-id.mjs` — este runner não tem como registrá-lo
 *     de fora. O que o runner faz com o registro é LER: se já existe uma
 *     sessão overnight ativa (rodada aberta à mão que ainda não terminou),
 *     não sobe uma segunda.
 *
 * **Sem as chaves do `.env` no ambiente (#17776).** As duas sessões recebem
 * `stageChildEnv` (nome com cara de credencial fica de fora, salvo
 * `GH_ENV_SECRETS`) e cada script de `scripts/`, inclusive de worktree em
 * `.claude/worktrees/`, lê o `.env` pelo preload. `gh` e `git` usam o login do
 * HOME. Falta de login do `gh` sai `EXIT_GH_UNAUTHENTICATED` e `.env` não
 * carregado sai `EXIT_DOTENV_NOT_LOADED`: nenhum dos dois vira "fila vazia".
 *
 * **Zero perguntas:** a flag `--agendado` é o gatilho explícito do modo
 * desassistido na skill (nunca inferido por "não tem TTY", decisão do
 * editor). Ver `.claude/skills/diaria-overnight/SKILL.md` §Argumentos.
 *
 * Este script NÃO arma nada: o timer é gerado por
 * `scripts/setup-systemd-timers.ts` a partir do registro (a task nasceu
 * `enabled: false`; ligada em 20/10/2026). Passos manuais: `docs/overnight-nightly-chain.md`.
 */
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, statSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainModule, refuseDryRun } from "../lib/cli-args.ts";
import { normalizeIssues } from "../lib/plan-issues-normalize.ts";
import { findPlanSafeBackups, readPlanJson } from "../lib/plan-safe-backup.ts";
import { isTerminalForBar } from "../overnight-statusline.ts";
import { resolveClaudeBin } from "../lib/resolve-claude-bin.ts";
import { getScheduledTaskByName } from "../lib/scheduled-tasks.ts";
import { hasActiveSessionOfKind } from "../lib/session-registry.ts";
import { NO_BACKGROUND_DIRECTIVE, dataAddDirArgs, looksLikeBackgroundWaitExit } from "../lib/edition-stage-runner.ts";
import { claudeCliEnv } from "../edicao-agendada/run-scheduled-edicao.ts";
import {
  DOTENV_FAILURE_FILE_ENV,
  DOTENV_WORKTREES_ENV,
  GH_ENV_SECRETS,
  finishDotenvCapture,
  stageChildEnv,
  startDotenvCapture,
  type DotenvFailure,
} from "../lib/stage-child-env.ts";
import {
  DISABLE_CLAUDEAI_CONNECTORS_ENV,
  OVERNIGHT_FIRST_TURN_CEILING,
  FIRST_TURN_ALARM_CHECK,
  FIRST_TURN_ALARM_FINGERPRINTS,
  evaluateFirstTurnContext,
  firstTurnAlarmFindings,
  firstTurnUnmeasuredFingerprints,
  headlessTrimSettingsArgs,
  listSyncedPluginNames,
  parseFirstTurnContext,
} from "../lib/headless-context-trim.ts";
import {
  alarmIssueStateKey,
  applyAlarmReconciliation,
  loadAlarmIssuesState,
  saveAlarmIssuesState,
  type AlarmFinding,
  type GhRunFn,
} from "../lib/alarm-issues.ts";
import {
  EXIT_WORKSPACE_UNTRUSTED,
  checkWorkspaceTrust,
  stderrSaysWorkspaceUntrusted,
  type WorkspaceTrustResult,
} from "../lib/claude-workspace-trust.ts";

import {
  EXIT_AUTH_NOT_SUBSCRIPTION,
  authBlocksRun,
  checkClaudeAuthMethod,
  collectClaudeAuthEvidence,
  formatClaudeAuthEvidence,
  type ClaudeAuthResult,
} from "../lib/claude-auth-method.ts";

import { handleClaudeSignInStderr } from "../lib/claude-login-expiry.ts";
import { logEvent as logRunEvent } from "../lib/run-log.ts";
import { loadProjectEnvForCli } from "../lib/env-loader.ts";
loadProjectEnvForCli(import.meta.url); // #18076

export { EXIT_WORKSPACE_UNTRUSTED } from "../lib/claude-workspace-trust.ts";
export { EXIT_AUTH_NOT_SUBSCRIPTION } from "../lib/claude-auth-method.ts";

/** Script do review, relativo à raiz do repo. */
export const DAILY_REVIEW_SCRIPT = "hermes/scripts/opus-daily-diff-review.sh";

/** Par model/effort do coordenador overnight (#9530) — igual ao frontmatter da skill e ao `start.sh`. */
export const NIGHTLY_OVERNIGHT_MODEL = "claude-sonnet-5-6";
export const NIGHTLY_OVERNIGHT_EFFORT = "medium";

/** Flag que liga o modo desassistido na skill. */
export const AGENDADO_FLAG = "--agendado";

/**
 * Teto do REVIEW (não do overnight). O script já põe `timeout 5400` no
 * `claude -p` dele; os 30 min a mais cobrem `git fetch` e o pós-processamento.
 * Sem este teto externo, um review travado fora do `claude -p` seguraria o
 * overnight da noite inteira — o oposto do "sobe sempre" do desenho.
 */
export const REVIEW_TIMEOUT_MS = 2 * 60 * 60 * 1000;

/** Overnight falhou (exit ≠ 0 do `claude`, ou erro de spawn). O exit original vai pro log. */
export const EXIT_OVERNIGHT_FAILED = 2;

/** Review falhou mas o overnight rodou (ou foi pulado legitimamente). Fora de `successExitCodes` de propósito. */
export const EXIT_REVIEW_FAILED = 3;

/**
 * Overnight saiu 0 mas não gravou `plan.json` nem `report.md` em
 * `data/overnight/*` durante a run (#10808). A Fase 0 grava o `plan.json`
 * antes de decidir qualquer coisa, inclusive "0 elegíveis"; sair sem ele é
 * aborto cedo, que antes aparecia como `overnight=ok`. Fora de
 * `successExitCodes`: a unit sai `failed` e o alarme de units avisa.
 */
export const EXIT_OVERNIGHT_NO_TRACE = 4;

export const EXIT_OVERNIGHT_DELIVERY_ALARM = 5;

/** Rodada terminou com trabalho pendente ou plano ilegível (#11665). */
export const EXIT_OVERNIGHT_INCOMPLETE = 6;

/**
 * Guard do 1º turno do overnight alarmou (#14950): conector claude.ai ou
 * plugin `@synced` de volta no init, regressão determinística do corte.
 * Contexto acima de `OVERNIGHT_FIRST_TURN_CEILING` (calibrado no #14950 com
 * a medição real, mas é sinal de custo, não regressão determinística) e 1º
 * turno não medido abrem issue mas não mudam o exit.
 * A rodada em si rodou; o exit fica fora de `successExitCodes` para a unit
 * sair `failed` e o
 * `Diaria-Systemd-Failed-Units-Alarm` avisar, além da issue de alarme.
 * Precedência mais baixa: qualquer outro desfecho ruim da run vence.
 */
export const EXIT_FIRST_TURN_CONTEXT_ALARM = 8;

/** `gh` sem credencial no ambiente que o overnight receberia (#17776): o overnight não sobe. */
export const EXIT_GH_UNAUTHENTICATED = 9;

/** Algum script aberto pela cadeia não conseguiu ler o `.env` (#17776). */
export const EXIT_DOTENV_NOT_LOADED = 10;

/** Estado de tracking das issues do guard do 1º turno, relativo a `data/` (#14950). */
export const FIRST_TURN_ALARM_STATE_REL = "overnight/first-turn-context-alarm-issues.json";

/** Noites seguidas sem o problema que fecham a issue do guard (mesmo default dos alarmes diários). */
export const FIRST_TURN_ALARM_CLOSE_AFTER_RUNS = 2;

export type ReviewStatus = "ok" | "noop" | "failed" | "timeout";
export type OvernightStatus =
  | "ok"
  | "failed"
  | "no-trace"
  | "delivery-alarm"
  | "rodada-incompleta"
  | "skipped-active-session"
  /** `gh auth token` falhou no ambiente do filho (#17776). */
  | "gh-unauthenticated"
  /** Repo sem `hasTrustDialogAccepted` em `~/.claude.json`, ou o CLI disse isso no stderr (#11383). */
  | "untrusted-workspace";

export interface ReviewOutcome {
  status: ReviewStatus;
  exitCode: number | null;
  tail: string;
  /** Linha `RESUMO-DAILY-REVIEW:` do review completo, lida do transcript final (#10779). */
  summary?: string | null;
}

export interface OvernightOutcome {
  status: OvernightStatus;
  exitCode: number | null;
  /** O guard do 1º turno achou conector ou plugin de volta nesta run (#14950): exit 8 se nada pior aconteceu. */
  contextAlarm?: boolean;
}

export type GhAuthStatus = "ok" | "missing" | "unknown";

/** Prompt posicional do overnight agendado. */
export function buildOvernightPrompt(): string {
  return `/diaria-overnight ${AGENDADO_FLAG} ${NO_BACKGROUND_DIRECTIVE} ${OVERNIGHT_AGENT_DIRECTIVE}`;
}

/**
 * Argumentos do `claude` pro overnight agendado. `--` antes do prompt (#9579).
 * `--add-dir` do alvo real de `data/` quando fora do repo (#10569/#9086) — na
 * forma `--add-dir=<path>` (#9348) e antes do `--`. `--settings` desliga os
 * plugins sincronizados da conta só nesta sessão (#14930); os conectores
 * claude.ai saem pelo env (`buildOvernightEnv`).
 */
export function buildOvernightClaudeArgs(
  repoRootAbs: string,
  realpathFn: (p: string) => string = realpathSync,
  syncedPlugins: readonly string[] = listSyncedPluginNames(),
): string[] {
  return [
    "--print",
    "--model",
    NIGHTLY_OVERNIGHT_MODEL,
    "--effort",
    NIGHTLY_OVERNIGHT_EFFORT,
    "--permission-mode",
    "acceptEdits",
    "--output-format",
    "stream-json",
    "--verbose",
    ...headlessTrimSettingsArgs({ syncedPlugins }),
    ...dataAddDirArgs(repoRootAbs, realpathFn),
    "--",
    buildOvernightPrompt(),
  ];
}

/**
 * Teto da espera ociosa do `claude --print` por trabalho em background (#16235).
 * Sem a variável vale 10 min: o subagente é morto, o processo sai 0 e o stderr
 * diz `Background tasks still running`. Implementador passa disso (medido em
 * 22/12/2026 sobre os `data/overnight/*\/plan.json`, n=2794, do dispatch à PR:
 * p50 12 min, p95 38, p99 91). `0` desliga o teto; não é usado porque um
 * subagente travado seguraria a unit para sempre (nem o spawn abaixo nem a
 * unit `oneshot` têm timeout) e o timer da noite seguinte não subiria outra.
 * A contagem recomeça a cada turno que trata um resultado em background.
 * Fontes, lidas em 22/12/2026: https://code.claude.com/docs/en/env-vars e
 * https://code.claude.com/docs/en/headless ("Background tasks at exit").
 */
export const OVERNIGHT_BG_WAIT_CEILING_MS = 2 * 60 * 60 * 1000;

/**
 * Env de subagente do overnight agendado.
 *
 * `CLAUDE_CODE_FORK_SUBAGENT=0` (#15358) desliga o fork mode. NÃO basta para o
 * `Agent` voltar síncrono (#16235): em `claude -p` o modelo decide se espera
 * (https://code.claude.com/docs/en/sub-agents, "Run subagents in foreground or
 * background", lido em 22/12/2026). Sondas de 22/12/2026 (CLI 2.1.354, haiku):
 * sem o parâmetro o `Agent` voltou `Async agent launched successfully`; com
 * `run_in_background: false` voltou já terminado. Daí a diretiva
 * `OVERNIGHT_AGENT_DIRECTIVE` e, para o que ainda ficar em background, o teto.
 *
 * `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` fica de fora: também desliga o Bash
 * em background, que a skill usa para esperar a CI.
 */
export const OVERNIGHT_SYNC_AGENT_ENV = {
  CLAUDE_CODE_FORK_SUBAGENT: "0",
  CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: String(OVERNIGHT_BG_WAIT_CEILING_MS),
} as const;

/**
 * Complemento do prompt agendado (#16235). Vem depois de
 * `NO_BACKGROUND_DIRECTIVE`, que proíbe todo background: a exceção do Bash
 * precisa ser dita.
 */
export const OVERNIGHT_AGENT_DIRECTIVE =
  "Em TODA chamada Agent desta rodada passe run_in_background: false (várias unidades: várias " +
  "chamadas na mesma mensagem, para rodarem em paralelo). Não encerre a rodada com Agent pendente. " +
  "Exceção à diretiva anterior: o Bash em background que a skill manda usar (espera de CI e " +
  "fallback wake) continua valendo.";

/**
 * Base das duas sessões (#17776): sem credencial no ambiente, `.env` pelo
 * preload nos scripts (main e worktrees), sem as vars de auth da API.
 */
function nightlyChildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...claudeCliEnv(stageChildEnv(env, GH_ENV_SECRETS)), [DOTENV_WORKTREES_ENV]: "1" };
}

/**
 * Ambiente do `claude` filho: sem as vars de auth da API (#5608/#6714), sem
 * auto-updater (#6891) e sem os conectores claude.ai (#14930: o overnight não
 * usa nenhum; corta ~39k tokens de contexto fixo por turno).
 */
export function buildOvernightEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...nightlyChildEnv(env), DISABLE_AUTOUPDATER: "1", ...DISABLE_CLAUDEAI_CONNECTORS_ENV, ...OVERNIGHT_SYNC_AGENT_ENV };
}

/**
 * Ambiente do review: mesmo filtro de auth (o script já faz `env -u`, isto é
 * defesa em profundidade) e o diretório do binário `claude` à frente do PATH.
 * Sob systemd o PATH é o mínimo e não tem `~/.npm-global/bin` (#5549) — o
 * script chama `claude` pelo nome, então sem isto o preflight dele falha.
 */
export function buildReviewEnv(env: NodeJS.ProcessEnv, claudeBin: string): NodeJS.ProcessEnv {
  const base = nightlyChildEnv(env);
  const binDir = dirname(claudeBin);
  const path = base.PATH ?? "";
  const parts = path.split(delimiter).filter((p) => p.length > 0);
  return {
    ...base,
    DISABLE_AUTOUPDATER: "1",
    // #14930: o review de código não usa conector claude.ai.
    ...DISABLE_CLAUDEAI_CONNECTORS_ENV,
    PATH: parts.includes(binDir) ? path : [binDir, ...parts].join(delimiter),
  };
}

/** Últimas `n` linhas não-vazias, achatadas numa linha (pra log). */
export function tailLines(text: string, n = 8): string {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .slice(-n)
    .join(" / ");
}

/**
 * Linha EXATA que `opus-daily-diff-review.sh` emite no noop (#10779). Ancorada
 * por linha (flag `m`): desde o #10699 o stderr do review carrega o stream-json
 * inteiro, com os `tool_result` de `git diff`/`git show`, e qualquer diff que
 * contivesse a string "— noop" (o próprio script, este arquivo) rotulava um
 * review completo como noop. Dentro de um evento JSON a mensagem fica no meio
 * da linha, com a quebra escapada, então a âncora `^...$` não casa.
 */
export const REVIEW_NOOP_LINE_RE = /^\[daily-review\] nada novo desde o último review \(.*\) — noop$/m;

/**
 * Classifica o resultado do review. O script sai 0 tanto no review completo
 * quanto no noop ("nada novo desde o último review"); o noop só é
 * distinguível pelo stderr.
 */
export function classifyReviewResult(r: Pick<SpawnSyncReturns<string>, "status" | "signal" | "error" | "stderr">): ReviewStatus {
  const err = r.error as (NodeJS.ErrnoException & { code?: string }) | undefined;
  if (err && err.code === "ETIMEDOUT") return "timeout";
  if (r.signal === "SIGTERM" && r.status === null) return "timeout";
  if (err || r.status !== 0) return "failed";
  return REVIEW_NOOP_LINE_RE.test(r.stderr ?? "") ? "noop" : "ok";
}

/** Teto por linha no tail legível (#10779): nenhuma linha solta pode inflar o log da cadeia. */
export const TAIL_LINE_MAX_CHARS = 500;

function capLine(l: string): string {
  return l.length > TAIL_LINE_MAX_CHARS ? `${l.slice(0, TAIL_LINE_MAX_CHARS)}…` : l;
}

/**
 * Tail LEGÍVEL de uma saída que mistura linhas de texto com eventos
 * stream-json (#10779). Descarta as linhas de evento (começam com `{`) e o
 * fragmento de evento que sobra quando a cauda lida do disco começa no meio
 * de uma linha (termina com `}`), e corta cada linha restante em
 * `TAIL_LINE_MAX_CHARS`.
 */
export function readableTail(text: string, n = 8): string {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("{") && !l.endsWith("}"))
    .map(capLine);
  return tailLines(lines.join("\n"), n);
}

/** Transcript final do review, relativo a `data/` (`$OUT_FILE` de `opus-daily-diff-review.sh`). */
export const REVIEW_OUTPUT_REL = "continuo/last-daily-review-output.txt";

/** Última linha que começa com `RESUMO-DAILY-REVIEW:` (mesmo `grep | tail -n 1` do script), ou null. */
export function extractReviewSummary(text: string): string | null {
  // Vale a última porque o corpo dos achados, que vem antes, pode citar o marcador.
  const line = text.split(/\r?\n/).filter((l) => l.startsWith("RESUMO-DAILY-REVIEW:")).pop();
  return line ? capLine(line.trim()) : null;
}

/**
 * Lê o resumo do review completo de `$OUT_FILE` (#10779). Só chamado com
 * status `ok`: o script trunca o arquivo antes do `claude -p` e só sai 0 depois
 * de conferir o marcador, então nesse caso o arquivo é desta run. Fail-soft.
 */
export function readReviewSummary(repoRootAbs: string): string | null {
  const path = join(repoRootAbs, "data", ...REVIEW_OUTPUT_REL.split("/"));
  try {
    return existsSync(path) ? extractReviewSummary(readFileTail(path)) : null;
  } catch {
    return null;
  }
}

/** Evento `result` do stream-json do `claude --print` (#10808). */
export interface StreamResult {
  subtype: string | null;
  isError: boolean;
  numTurns: number | null;
  durationMs: number | null;
  result: string;
}

/**
 * Último evento `type: "result"` de uma saída stream-json (#10808). Linhas que
 * não parseiam (o fragmento inicial da cauda lida do disco, texto solto) são
 * ignoradas. null = nenhum evento `result`: a sessão não chegou ao fim normal.
 */
export function parseStreamResult(stdout: string): StreamResult | null {
  const lines = stdout.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i].trim();
    if (!l.startsWith("{")) continue;
    let ev: unknown;
    try {
      ev = JSON.parse(l);
    } catch {
      continue;
    }
    if (!ev || typeof ev !== "object") continue;
    const e = ev as Record<string, unknown>;
    if (e.type !== "result") continue;
    return {
      subtype: typeof e.subtype === "string" ? e.subtype : null,
      isError: e.is_error === true,
      numTurns: typeof e.num_turns === "number" ? e.num_turns : null,
      durationMs: typeof e.duration_ms === "number" ? e.duration_ms : null,
      result: typeof e.result === "string" ? e.result : "",
    };
  }
  return null;
}

/** Linha de log com o desfecho da sessão do overnight (#10808). */
export function formatStreamResult(r: StreamResult | null): string {
  if (!r) {
    return "overnight: AVISO — sem evento result no stream-json (a sessão não chegou ao fim normal; ver .nightly-chain-last-overnight.json)";
  }
  const secs = r.durationMs === null ? "?" : String(Math.round(r.durationMs / 1000));
  return `overnight: resultado subtype=${r.subtype ?? "?"} is_error=${r.isError} turns=${r.numTurns ?? "?"} duracao_s=${secs} tail=${readableTail(r.result) || "(vazio)"}`;
}

/** Arquivos que contam como rastro de uma rodada overnight (#10808). */
export const ROUND_TRACE_FILES = ["plan.json", "report.md"] as const;

/** Folga de mtime pra granularidade de filesystem/Google Drive. */
const ROUND_TRACE_MTIME_SLACK_MS = 2000;

/**
 * Arquivos de rodada (`data/overnight/{dir}/plan.json|report.md`) modificados
 * desde `sinceMs` (#10808). null = não dá pra verificar (sem `data/`, ou a
 * leitura do diretório falhou); [] = verificado, nenhum rastro.
 */
export function findRoundTraceSince(repoRootAbs: string, sinceMs: number): string[] | null {
  if (!existsSync(join(repoRootAbs, "data"))) return null;
  const dir = join(repoRootAbs, "data", "overnight");
  if (!existsSync(dir)) return [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return null;
  }
  const hits: string[] = [];
  for (const name of entries) {
    if (name.startsWith(".")) continue;
    for (const f of ROUND_TRACE_FILES) {
      try {
        if (statSync(join(dir, name, f)).mtimeMs >= sinceMs - ROUND_TRACE_MTIME_SLACK_MS) hits.push(`${name}/${f}`);
      } catch {
        // ausente, ou `name` não é diretório: não é rastro
      }
    }
  }
  return hits;
}

const SESSION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * `session_id` do `claude` que a cadeia iniciou, lido do stream-json: o do
 * último evento `result` ou `system/init`. É o mesmo valor que a Fase 0 grava
 * no `plan.json`. null = não dá pra saber quem é o dono de cada plano.
 */
export function parseStreamSessionId(stdout: string): string | null {
  const lines = stdout.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i].trim();
    if (!l.startsWith("{")) continue;
    let ev: { type?: unknown; subtype?: unknown; session_id?: unknown } | null;
    try { ev = JSON.parse(l); } catch { continue; }
    if (!ev || (ev.type !== "result" && !(ev.type === "system" && ev.subtype === "init"))) continue;
    if (typeof ev.session_id === "string" && SESSION_UUID_RE.test(ev.session_id)) return ev.session_id;
  }
  return null;
}

/**
 * Separa do rastro os diretórios de rodada CONCORRENTE (#18156): só sai o que
 * tem `plan.json` com `session_id` válido e diferente de `ownSessionId`. Sem
 * um dos dois ids (plano sem o campo, ilegível, só `report.md`) o rastro fica
 * e é cobrado como antes: nunca esconder rodada interrompida (#11665).
 */
export function splitTraceByOwner(
  repoRootAbs: string,
  trace: string[],
  ownSessionId: string | null,
  warn: (m: string) => void = () => {},
): { own: string[]; foreign: { dir: string; sessionId: string }[] } {
  const owners = new Map<string, string | null>();
  const foreignOwner = (dir: string): string | null => {
    if (!owners.has(dir)) {
      const read = readPlanJson(join(repoRootAbs, "data", "overnight", dir, "plan.json"), { warn });
      const sid = read.status === "ok" ? (read.plan as { session_id?: unknown } | null)?.session_id : null;
      const foreign = ownSessionId !== null && typeof sid === "string" && SESSION_UUID_RE.test(sid) &&
        sid.toLowerCase() !== ownSessionId.toLowerCase();
      owners.set(dir, foreign ? (sid as string) : null);
    }
    return owners.get(dir) ?? null;
  };
  const own = trace.filter((path) => foreignOwner(dirname(path)) === null);
  const foreign = [...owners].flatMap(([dir, sessionId]) => (sessionId ? [{ dir, sessionId }] : []));
  return { own, foreign };
}

/** Contagem estruturada no relatório final; nunca infere entrega da prosa (#11235). */
export function readDeliveryCounts(report: string): { implementedUnits: number; openedPrs: number } | null {
  const matches = [...report.matchAll(/<!-- overnight-delivery: (.*?) -->/g)];
  if (matches.length !== 1) return null;
  try {
    const value = JSON.parse(matches[0][1]);
    if (!value || !Number.isSafeInteger(value.implementedUnits) || value.implementedUnits < 0 ||
        !Number.isSafeInteger(value.openedPrs) || value.openedPrs < 0) return null;
    return { implementedUnits: value.implementedUnits, openedPrs: value.openedPrs };
  } catch { return null; }
}

/** Pendências finais; schema inválido falha fechado, issues: [] é fila vazia. */
export function pendingRoundIssues(text: string): string[] {
  const plan = JSON.parse(text);
  if (!plan || typeof plan !== "object" || !plan.issues || typeof plan.issues !== "object") {
    return ["schema de issues ausente/inválido"];
  }
  return normalizeIssues<{ number?: number; status?: string; in_round?: boolean }>(plan)
    .filter(issue => !issue || (issue.in_round !== false && !isTerminalForBar(issue.status ?? "")))
    .map(issue => `#${issue?.number ?? "?"}:${issue?.status ?? "status ausente"}`);
}

/**
 * Exit code final da cadeia. Falha do overnight vence (é a parte cara e a
 * que o editor precisa ver primeiro); review falho com overnight ok/pulado →
 * `EXIT_REVIEW_FAILED`; o resto → 0.
 */
export function chainExitCode(review: ReviewStatus, overnight: OvernightOutcome): number {
  // Código fixo, não o exit do `claude`: um `claude` que saísse 3 seria lido
  // como "só o review falhou". O exit original fica no log.
  // Workspace sem confiança vence tudo: é a causa raiz de qualquer outra
  // falha da mesma run (allowlist inteira ignorada, #11383).
  if (overnight.status === "untrusted-workspace") return EXIT_WORKSPACE_UNTRUSTED;
  if (overnight.status === "gh-unauthenticated") return EXIT_GH_UNAUTHENTICATED;
  if (overnight.status === "failed") return EXIT_OVERNIGHT_FAILED;
  if (overnight.status === "no-trace") return EXIT_OVERNIGHT_NO_TRACE;
  if (overnight.status === "rodada-incompleta") return EXIT_OVERNIGHT_INCOMPLETE;
  if (overnight.status === "delivery-alarm") return EXIT_OVERNIGHT_DELIVERY_ALARM;
  if (review === "failed" || review === "timeout") return EXIT_REVIEW_FAILED;
  if (overnight.contextAlarm) return EXIT_FIRST_TURN_CONTEXT_ALARM;
  return 0;
}

export interface NightlyChainDeps {
  spawn: typeof spawnSync;
  resolveClaudeBin: () => string;
  hasActiveOvernight: (repoRootAbs: string) => boolean;
  env: NodeJS.ProcessEnv;
  log: (line: string) => void;
  /**
   * Anexa UMA linha ao log incremental (`LIVE_LOG_REL`, #10672) no momento em
   * que ela é emitida. Opcional: ausente, a cadeia só loga via `log`.
   */
  appendLiveLog?: (repoRootAbs: string, line: string) => void;
  /** Rotaciona o log incremental da run anterior (#10699). Opcional, chamado uma vez no início do `main`. */
  rotateLiveLog?: (repoRootAbs: string) => void;
  /** Resumo do review completo (#10779). Opcional: ausente, o log fica sem `resumo=`. */
  readReviewSummary?: (repoRootAbs: string) => string | null;
  /**
   * Rastro de rodada gravado desde `sinceMs` (#10808). Opcional: ausente, ou
   * devolvendo null (não verificável), o runner não reprova por falta de rastro.
   */
  findRoundTrace?: (repoRootAbs: string, sinceMs: number) => string[] | null;
  /**
   * Preflight de confiança do workspace (#11383), chamado antes de subir o
   * overnight. Recebe o `env` da cadeia (de onde sai o `HOME`). Opcional:
   * ausente, o preflight não roda (harness de teste antigo); o
   * `DEFAULT_DEPS` sempre liga.
   */
  checkWorkspaceTrust?: (repoRootAbs: string, env: NodeJS.ProcessEnv) => WorkspaceTrustResult;
  /**
   * Credencial do `gh` no ambiente que o overnight recebe (#17776), sem rede.
   * Opcional: ausente, não roda; o `DEFAULT_DEPS` sempre liga.
   */
  checkGhAuth?: (env: NodeJS.ProcessEnv) => GhAuthStatus;
  /**
   * Preflight de método de auth do CLI (#11887), chamado antes do review e do
   * overnight com o MESMO ambiente que o filho recebe. Opcional como o de
   * confiança: ausente, não roda; o `DEFAULT_DEPS` sempre liga.
   */
  checkClaudeAuth?: (repoRootAbs: string, claudeBin: string, env: NodeJS.ProcessEnv) => ClaudeAuthResult;
  /** Linha de evidência não sensível quando o auth bloqueia (#11887). Opcional. */
  describeAuthEvidence?: (repoRootAbs: string, env: NodeJS.ProcessEnv) => string;
  /**
   * Procura no stderr do `claude -p` o aviso de fim do login
   * (`this sign-in ends between ...`, #14435); achou, grava warn no run-log e
   * levanta o alarme. Devolve a linha para o log da cadeia, ou null.
   * Opcional: ausente, não roda; o `DEFAULT_DEPS` sempre liga.
   */
  checkClaudeSignInStderr?: (repoRootAbs: string, phase: "review" | "overnight", stderr: string) => string | null;
  /**
   * Reconcilia as issues do guard do 1º turno (#14950) via `alarm-issues.ts`
   * e devolve as linhas para o log da cadeia. Recebe os achados desta run e
   * os fingerprints não medidos (a ausência deles não fecha issue).
   * Opcional: ausente, o guard só loga e o exit code continua valendo; o
   * `DEFAULT_DEPS` sempre liga.
   */
  reconcileFirstTurnAlarm?: (repoRootAbs: string, findings: AlarmFinding[], unmeasuredFingerprints: string[]) => string[];
  /**
   * CABEÇA do stdout persistido do overnight (#15362), de onde o guard do 1º
   * turno lê o `system/init` e o 1º `assistant`. O `stdout` que o spawn
   * devolve é só a cauda de 1 MiB (#10748): num overnight real (stream de
   * vários MiB) a cauda não tem o 1º turno, e o guard media um turno qualquer
   * do fim da sessão. Opcional: ausente, ou devolvendo "" (sem `data/`, sem
   * arquivo), o guard usa o `stdout` em memória.
   */
  readOvernightStdoutHead?: (repoRootAbs: string) => string;
}

/** Nome da task no registro (`scripts/lib/scheduled-tasks.ts`) que dispara este runner. */
export const NIGHTLY_CHAIN_TASK_NAME = "Diaria-Nightly-Chain";

/** Caminho usado se a task sumir do registro (renomeada): o log incremental não pode derrubar a cadeia. */
const FALLBACK_LIVE_LOG_REL = "overnight/.nightly-chain.live.log";

/**
 * Deriva o log incremental do `logPath` da task (#10699 item 2): `x.log` →
 * `x.live.log`. Mudar o `logPath` no registro move os dois juntos.
 */
export function liveLogRelFromLogPath(logPath: string): string {
  return logPath.endsWith(".log") ? `${logPath.slice(0, -".log".length)}.live.log` : `${logPath}.live.log`;
}

/**
 * Log INCREMENTAL da cadeia, relativo a `data/` (#10672). O task-runner
 * (`execTsxStep`, `spawnSync`) só grava o `logPath` da task quando
 * o processo termina, e a cadeia pode passar de 16h: reboot, OOM ou
 * `systemctl stop` no meio apagavam tudo, inclusive o veredito do review,
 * que roda antes do overnight. Este arquivo recebe cada linha na hora, via
 * `appendFileSync`. É um arquivo separado de propósito: anexar direto no log
 * do task-runner duplicaria todas as linhas quando a run termina normalmente,
 * e o contrato do task-runner vale pras outras tasks também. Derivado do
 * `logPath` da task (#10699), hoje `overnight/.nightly-chain.live.log`.
 */
export const LIVE_LOG_REL = (() => {
  const task = getScheduledTaskByName(NIGHTLY_CHAIN_TASK_NAME);
  return task ? liveLogRelFromLogPath(task.logPath) : FALLBACK_LIVE_LOG_REL;
})();

/**
 * Sufixo da rotação (#10699 item 3): no início de cada run o log incremental
 * da run anterior vira `{LIVE_LOG_REL}.prev` (sobrescrevendo o `.prev` mais
 * antigo). O arquivo sincroniza pelo Google Drive; sem rotação ele só crescia.
 */
export const LIVE_LOG_PREV_SUFFIX = ".prev";

function liveLogAbs(repoRootAbs: string): string {
  return join(repoRootAbs, "data", ...LIVE_LOG_REL.split("/"));
}

/** Renomeia o log incremental da run anterior pra `.prev`. Fail-soft: nunca lança. */
export function rotateLiveLog(repoRootAbs: string): void {
  if (!existsSync(join(repoRootAbs, "data"))) return;
  const path = liveLogAbs(repoRootAbs);
  if (!existsSync(path)) return;
  try {
    renameSync(path, `${path}${LIVE_LOG_PREV_SUFFIX}`);
  } catch (e) {
    console.warn(`run-nightly-chain: falha ao rotacionar o log incremental ${path} — ${(e as Error).message}`);
  }
}

/** Formato de cada linha do log incremental: mesmo prefixo ISO do `log` default. */
export function formatLiveLogLine(line: string, at: Date = new Date()): string {
  return `[${at.toISOString()}] ${line}\n`;
}

let liveLogWarned = false;

function defaultAppendLiveLog(repoRootAbs: string, line: string): void {
  // Clone sem `data/` (sessão cloud, CI): nada a gravar, igual ao
  // captura persistente dos filhos.
  if (!existsSync(join(repoRootAbs, "data"))) return;
  const path = liveLogAbs(repoRootAbs);
  try {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, formatLiveLogLine(line), "utf8");
  } catch (e) {
    // Fail-soft: perder o log incremental não pode derrubar a cadeia. Avisa
    // uma vez só, pra não repetir o warning a cada linha.
    if (!liveLogWarned) {
      liveLogWarned = true;
      console.warn(`run-nightly-chain: falha ao gravar o log incremental ${path} — ${(e as Error).message}`);
    }
  }
}

/**
 * Teto de bytes lidos de volta de cada arquivo de saída persistido (#10748).
 * Os consumidores (`tailLines`, `classifyReviewResult`) só olham a cauda; o
 * arquivo inteiro segue no disco pra diagnóstico.
 */
export const PERSISTED_OUTPUT_TAIL_BYTES = 1024 * 1024;

/**
 * Lê só os últimos `maxBytes` bytes de `path` (#10748). O stream-json do
 * overnight não tem teto de tamanho: `readFileSync` do arquivo inteiro lança
 * acima do limite de string do V8 e transformava um overnight que terminou bem
 * em "overnight: FALHOU". Um caractere multibyte cortado no início vira U+FFFD
 * e é descartado.
 */
export function readFileTail(path: string, maxBytes: number = PERSISTED_OUTPUT_TAIL_BYTES): string {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const length = Math.min(size, maxBytes);
    const buf = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const n = readSync(fd, buf, read, length - read, size - length + read);
      if (n === 0) break;
      read += n;
    }
    const text = buf.subarray(0, read).toString("utf8");
    return length < size ? text.replace(/^�+/, "") : text;
  } finally {
    closeSync(fd);
  }
}

/** stdout/stderr vão direto ao disco, inclusive enquanto spawnSync bloqueia (#10699).
 * Uma geração anterior é preservada. Sem data/, mantém a captura em memória.
 * Erros de armazenamento falham explicitamente antes de iniciar o filho.
 * Só a cauda de cada arquivo volta pra memória (#10748).
 */
export const spawnWithPersistentOutput: typeof spawnSync = ((command, args, options) => {
  const root = String(options?.cwd ?? process.cwd());
  if (!existsSync(join(root, "data"))) return spawnSync(command, args, options);
  const phase = command === "bash" ? "review" : "overnight";
  const dir = join(root, "data", "overnight");
  mkdirSync(dir, { recursive: true });
  const stdoutPath = join(dir, `.nightly-chain-last-${phase}.${phase === "overnight" ? "json" : "log"}`);
  const stderrPath = join(dir, `.nightly-chain-last-${phase}.stderr.log`);
  const fds: number[] = [];
  try {
    for (const path of [stdoutPath, stderrPath]) {
      if (existsSync(path)) renameSync(path, `${path}.prev`);
      fds.push(openSync(path, "w"));
    }
    const result = spawnSync(command, args, { ...options, stdio: ["ignore", fds[0], fds[1]] });
    return { ...result, stdout: readFileTail(stdoutPath), stderr: readFileTail(stderrPath) };
  } finally {
    for (const fd of fds) closeSync(fd);
  }
}) as typeof spawnSync;

/** Até onde a cabeça do stderr persistido é lida atrás do aviso de login (#14435). */
export const SIGN_IN_STDERR_HEAD_BYTES = 64 * 1024;

/** Primeiros `maxBytes` de um arquivo; "" se não existir ou falhar. */
export function readFileHead(path: string, maxBytes: number = SIGN_IN_STDERR_HEAD_BYTES): string {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return "";
  }
  try {
    const buf = Buffer.alloc(maxBytes);
    const n = readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, n).toString("utf8");
  } catch {
    return "";
  } finally {
    closeSync(fd);
  }
}

/**
 * Default de `checkClaudeSignInStderr` (#14435). O CLI imprime o aviso no
 * INÍCIO do stderr e a cadeia só traz a cauda (1 MiB) pra memória; o stderr
 * do review carrega o stream-json inteiro. Por isso lê também a cabeça do
 * arquivo persistido por `spawnWithPersistentOutput`. A frase citada DENTRO
 * dos eventos stream-json (um `git diff`/`Read` de `claude-login-expiry.ts`)
 * não conta: o detector só aceita o aviso em linha própria (#14442).
 */
export function defaultCheckClaudeSignInStderr(repoRootAbs: string, phase: "review" | "overnight", stderr: string): string | null {
  const head = readFileHead(join(repoRootAbs, "data", "overnight", `.nightly-chain-last-${phase}.stderr.log`));
  return handleClaudeSignInStderr(`${head}\n${stderr}`, {
    repoRootAbs,
    logWarn: (message, details) => {
      logRunEvent({ edition: null, stage: null, agent: "nightly-chain", level: "warn", message, details: { ...details, phase } }, repoRootAbs);
    },
  });
}

/**
 * Bytes lidos da cabeça do stdout persistido para o guard do 1º turno
 * (#15362). O 1º `assistant` fica a ~13 KB do início (medido no stream de
 * 12/12/2026, depois dos eventos de hook e do `system/init`); 1 MiB é folga
 * para o init crescer com ferramentas e skills.
 */
export const FIRST_TURN_STDOUT_HEAD_BYTES = 1024 * 1024;

/** Default de `readOvernightStdoutHead` (#15362): "" sem o arquivo. */
export function defaultReadOvernightStdoutHead(repoRootAbs: string): string {
  return readFileHead(join(repoRootAbs, "data", "overnight", ".nightly-chain-last-overnight.json"), FIRST_TURN_STDOUT_HEAD_BYTES);
}

/** Chama o hook do aviso de login sem deixar falha nenhuma derrubar a cadeia. */
function reportSignInWarning(repoRootAbs: string, phase: "review" | "overnight", stderr: string | null | undefined, deps: NightlyChainDeps): void {
  if (!deps.checkClaudeSignInStderr) return;
  try {
    const line = deps.checkClaudeSignInStderr(repoRootAbs, phase, stderr ?? "");
    if (line) deps.log(`${phase}: ${line}`);
  } catch { /* aviso é best-effort (#14435) */ }
}

/**
 * Reconciliação real das issues do guard do 1º turno (#14950): cria/reusa a
 * issue de cada achado, comenta e fecha as que sumiram por
 * `FIRST_TURN_ALARM_CLOSE_AFTER_RUNS` noites medidas. Falha de `gh` é
 * fail-soft (`action: "failed"`, estado intocado, retry na próxima noite).
 */
export function defaultReconcileFirstTurnAlarm(
  repoRootAbs: string,
  findings: AlarmFinding[],
  unmeasuredFingerprints: string[],
  run?: GhRunFn,
): string[] {
  const statePath = join(repoRootAbs, "data", ...FIRST_TURN_ALARM_STATE_REL.split("/"));
  const state = loadAlarmIssuesState(statePath);
  const unmeasured = new Set(unmeasuredFingerprints.map((fp) => alarmIssueStateKey(FIRST_TURN_ALARM_CHECK, fp)));
  const { nextState, findingOutcomes } = applyAlarmReconciliation(findings, state, {
    cwd: repoRootAbs,
    closeAfterRuns: FIRST_TURN_ALARM_CLOSE_AFTER_RUNS,
    isAbsenceUnmeasured: (key) => unmeasured.has(key),
    ...(run ? { run } : {}),
  });
  saveAlarmIssuesState(nextState, statePath);
  return findingOutcomes.map((o) =>
    o.action === "failed"
      ? `overnight: alarme do 1º turno (${o.fingerprint}) — issue não criada/reusada: ${o.error ?? "?"}`
      : `overnight: alarme do 1º turno (${o.fingerprint}) — issue #${o.issueNumber} (${o.action}) ${o.url}`,
  );
}

/**
 * Guard do 1º turno (#14930): linha no log, achados de alarme reconciliados
 * como issue (#14950). Devolve true quando houve achado `conectores` ou
 * `plugins` nesta run (os que levam ao exit 8). Falha da
 * reconciliação vira linha no log, nunca derruba a cadeia.
 */
function reportFirstTurnContext(repoRootAbs: string, stdout: string, sessionFailed: boolean, deps: NightlyChainDeps): boolean {
  // Cabeça do arquivo, nunca a cauda em memória (#15362): ver `readOvernightStdoutHead`.
  let head = "";
  try {
    head = deps.readOvernightStdoutHead?.(repoRootAbs) ?? "";
  } catch { /* cai no stdout em memória */ }
  const ctx = parseFirstTurnContext(head || stdout);
  deps.log(evaluateFirstTurnContext(ctx, OVERNIGHT_FIRST_TURN_CEILING, "overnight").line);
  const findings = firstTurnAlarmFindings(ctx, { ceiling: OVERNIGHT_FIRST_TURN_CEILING, sessionFailed });
  if (deps.reconcileFirstTurnAlarm) {
    try {
      const lines = deps.reconcileFirstTurnAlarm(repoRootAbs, findings, firstTurnUnmeasuredFingerprints(ctx, { sessionFailed }));
      for (const line of lines) deps.log(line);
    } catch (e) {
      deps.log(`overnight: alarme do 1º turno — reconciliação de issue falhou (${(e as Error).message}); exit ${EXIT_FIRST_TURN_CONTEXT_ALARM} segue valendo se houve achado`);
    }
  }
  // Só `conectores` e `plugins` mudam o exit: são regressão determinística
  // do corte. `teto` só abre issue: mesmo calibrado (#15362, ~166k
  // medidos, teto 195k), o 1º turno cresce com o SKILL.md do overnight sem
  // regressão nenhuma, e passar o teto ao exit 8 segue decisão à parte;
  // `sem-medicao` é falha do próprio guard, não custo.
  const exitFingerprints: readonly string[] = [FIRST_TURN_ALARM_FINGERPRINTS.connectors, FIRST_TURN_ALARM_FINGERPRINTS.plugins];
  return findings.some((f) => exitFingerprints.includes(f.fingerprint));
}

/**
 * `gh auth token` só lê a credencial local. A saída é o token: nunca capturada.
 * `missing` pula a rodada, então só vale para `gh` ausente ou exit diferente de
 * 0, e só na 2ª tentativa; falta de recurso, prazo e sinal são `unknown`.
 */
export function defaultCheckGhAuth(env: NodeJS.ProcessEnv, spawn: typeof spawnSync = spawnSync): GhAuthStatus {
  const attempt = (): GhAuthStatus => {
    const r = spawn("gh", ["auth", "token"], { env, stdio: "ignore", timeout: 30_000 });
    const code = (r.error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") return "missing";
    if (r.error || typeof r.status !== "number") return "unknown";
    return r.status === 0 ? "ok" : "missing";
  };
  const first = attempt();
  return first === "ok" ? first : attempt();
}

export const DEFAULT_DEPS: NightlyChainDeps = {
  spawn: spawnWithPersistentOutput,
  resolveClaudeBin,
  hasActiveOvernight: (root) => hasActiveSessionOfKind(root, "overnight"),
  env: process.env,
  log: (line) => console.log(`[${new Date().toISOString()}] ${line}`),
  appendLiveLog: defaultAppendLiveLog,
  rotateLiveLog,
  readReviewSummary,
  findRoundTrace: findRoundTraceSince,
  checkWorkspaceTrust: (root, env) => checkWorkspaceTrust(root, { env }),
  checkGhAuth: defaultCheckGhAuth,
  checkClaudeAuth: (_root, bin, env) => checkClaudeAuthMethod(bin, env),
  describeAuthEvidence: (root, env) => formatClaudeAuthEvidence(collectClaudeAuthEvidence({ env, repoRootAbs: root })),
  checkClaudeSignInStderr: defaultCheckClaudeSignInStderr,
  reconcileFirstTurnAlarm: (root, findings, unmeasured) => defaultReconcileFirstTurnAlarm(root, findings, unmeasured),
  readOvernightStdoutHead: defaultReadOvernightStdoutHead,
};

export function runReview(repoRootAbs: string, claudeBin: string, deps: NightlyChainDeps): ReviewOutcome {
  const script = resolve(repoRootAbs, DAILY_REVIEW_SCRIPT);
  if (!existsSync(script)) {
    return { status: "failed", exitCode: null, tail: `script ausente: ${script}` };
  }
  const r = deps.spawn("bash", [script], {
    cwd: repoRootAbs,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: buildReviewEnv(deps.env, claudeBin),
    timeout: REVIEW_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
  });
  const status = classifyReviewResult(r);
  reportSignInWarning(repoRootAbs, "review", r.stderr, deps);
  // Sem os eventos stream-json (#10779): o stderr do review carrega o stream inteiro.
  const tail = readableTail(`${r.stdout ?? ""}\n${r.stderr ?? ""}${r.error ? `\n${r.error.message}` : ""}`);
  const summary = status === "ok" ? (deps.readReviewSummary?.(repoRootAbs) ?? null) : null;
  return { status, exitCode: r.status, tail, summary };
}

export function runOvernight(repoRootAbs: string, claudeBin: string, deps: NightlyChainDeps): OvernightOutcome {
  const startedAt = Date.now();
  const r = deps.spawn(claudeBin, buildOvernightClaudeArgs(repoRootAbs), {
    cwd: repoRootAbs,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: buildOvernightEnv(deps.env),
    maxBuffer: 256 * 1024 * 1024,
  });
  // Desfecho da sessão no log da cadeia, em qualquer exit (#10808): sem isto,
  // "fila vazia" e "abortou cedo" eram a mesma linha `overnight=ok`.
  const result = parseStreamResult(r.stdout ?? "");
  deps.log(formatStreamResult(result));
  // Guard do contexto do 1º turno (#14930): mede, avisa e, desde o #14950,
  // abre issue de alarme e marca o outcome (exit 8 se nada pior aconteceu).
  // Sessão falha inclui exit 0 com `result.is_error`: a cadeia já sai 2, e
  // a falta do 1º turno não pode virar uma 2ª issue (`sem-medicao`).
  const sessionFailed = Boolean(r.error) || r.status !== 0 || result?.isError === true;
  const contextAlarm = reportFirstTurnContext(repoRootAbs, r.stdout ?? "", sessionFailed, deps);
  const done = (o: OvernightOutcome): OvernightOutcome => (contextAlarm ? { ...o, contextAlarm: true } : o);
  // Aviso de fim do login no stderr (#14435), em qualquer exit.
  reportSignInWarning(repoRootAbs, "overnight", r.stderr, deps);
  // Defesa depois da run (#11383): o preflight leu o arquivo, mas quem decide
  // é o CLI. Se ele anunciou no stderr que ignorou a allowlist, a rodada
  // inteira rodou sem permissões, qualquer que seja o exit.
  if (stderrSaysWorkspaceUntrusted(r.stderr)) {
    deps.log(
      "overnight: WORKSPACE NÃO CONFIADO — o CLI avisou no stderr que ignorou a allowlist de .claude/settings.json " +
        `(this workspace has not been trusted); exit=${r.status ?? "?"}. Aceitar o diálogo de confiança em ${repoRootAbs} (#11383)`,
    );
    return done({ status: "untrusted-workspace", exitCode: r.status });
  }
  if (r.error || r.status !== 0) {
    deps.log(
      `overnight: FALHOU exit=${r.status ?? "?"} ${r.error ? `erro=${r.error.message} ` : ""}tail=${tailLines(r.stderr ?? "")}`,
    );
    return done({ status: "failed", exitCode: r.status });
  }
  if (result?.isError) {
    deps.log(`overnight: FALHOU — exit 0, mas o evento result veio com is_error (subtype=${result.subtype ?? "?"})`);
    return done({ status: "failed", exitCode: 0 });
  }
  let trace = deps.findRoundTrace?.(repoRootAbs, startedAt) ?? null;
  // #18156: rodada concorrente grava na mesma janela; só a própria é cobrada.
  let onlyForeignTrace = false;
  if (trace !== null && trace.length > 0) {
    let ownSessionId = parseStreamSessionId(r.stdout ?? "");
    if (!ownSessionId) {
      try {
        ownSessionId = parseStreamSessionId(deps.readOvernightStdoutHead?.(repoRootAbs) ?? "");
      } catch { /* sem id: cobra todo o rastro */ }
    }
    if (!ownSessionId) {
      deps.log("overnight: AVISO — sem session_id no stream-json; rastro de todas as rodadas será cobrado (#18156)");
    }
    const split = splitTraceByOwner(repoRootAbs, trace, ownSessionId, (m) => deps.log(`overnight: ${m}`));
    for (const f of split.foreign) {
      deps.log(`overnight: rodada concorrente ignorada — ${f.dir} session_id=${f.sessionId} (desta cadeia: ${ownSessionId})`);
    }
    trace = split.own;
    onlyForeignTrace = split.foreign.length > 0;
  }
  if (trace === null) {
    if (deps.findRoundTrace) deps.log("overnight: AVISO — não deu pra verificar o rastro da rodada em data/overnight/");
  } else if (trace.length === 0) {
    deps.log(
      "overnight: SEM RASTRO — exit 0, mas " +
        (onlyForeignTrace
          ? "nenhum plan.json/report.md gravado em data/overnight/ nesta run era desta cadeia"
          : "nenhum plan.json/report.md em data/overnight/ foi gravado nesta run") +
        " (aborto cedo; ver .nightly-chain-last-overnight.json)",
    );
    return done({ status: "no-trace", exitCode: 0 });
  } else {
    deps.log(`overnight: rastro ${trace.join(", ")}`);
    // Independe de turns e da chegada tardia de PRs dos subagentes (#11665).
    const plans = new Set(trace.filter(path => path.endsWith("/plan.json")));
    // Report atualizado não pode esconder um plano pendente cujo mtime ficou antigo.
    for (const path of trace) {
      const plan = `${dirname(path)}/plan.json`;
      const abs = join(repoRootAbs, "data", "overnight", plan);
      // #11726: plano renomeado pelo OneDrive (`plan-*-safeBackup-*.json`,
      // #10579) também conta — senão a rodada pendente passava sem alarme.
      if (existsSync(abs) || findPlanSafeBackups(dirname(abs)).length > 0) plans.add(plan);
    }
    for (const path of plans) {
      let pending: string[];
      const read = readPlanJson(join(repoRootAbs, "data", "overnight", path), { warn: (m) => deps.log(`overnight: ${m}`) });
      try {
        pending = read.status === "ok" ? pendingRoundIssues(JSON.stringify(read.plan)) : ["plano ausente/ilegível"];
      } catch { pending = ["plano ausente/ilegível"]; }
      if (pending.length > 0) {
        if (looksLikeBackgroundWaitExit(result?.result ?? "")) {
          deps.log(
            "overnight: SUBAGENTES EM BACKGROUND (#15358) — a sessão encerrou esperando notificação; os subagentes podem seguir VIVOS em worktrees overnight/*. Conferir `git worktree list` e processos antes de ler a rodada como sem resultado",
          );
        }
        deps.log(`overnight: RODADA INCOMPLETA — ${path}: ${pending.join(", ")}; turns=${result?.numTurns ?? "?"}; verificar worktrees e PRs overnight antes de retomar; alarme via exit 6`);
        return done({ status: "rodada-incompleta", exitCode: 0 });
      }
    }
    const reports = trace.filter((path) => path.endsWith("/report.md"));
    let alarm = reports.length === 0;
    for (const path of reports) {
      let counts = null;
      try { counts = readDeliveryCounts(readFileSync(join(repoRootAbs, "data", "overnight", path), "utf8")); } catch { /* ausência não é zero entrega */ }
      deps.log(`overnight: entrega ${path} ${counts ? JSON.stringify(counts) : "contagem ausente/inválida"}`);
      if (!counts || (counts.openedPrs === 0 && counts.implementedUnits >= 1)) alarm = true;
    }
    if (alarm) {
      deps.log("overnight: ALARME DE ENTREGA — 0 PRs com unidade implementada, ou contagem final ausente/inválida; Diaria-Systemd-Failed-Units-Alarm via exit 5");
      return done({ status: "delivery-alarm", exitCode: 0 });
    }
  }
  return done({ status: "ok", exitCode: 0 });
}

/**
 * Preflight de confiança (#11383). true = NÃO subir o overnight. Exceção no
 * próprio check conta como não confiado (nunca fail-soft: é o cenário que a
 * issue quer ver).
 */
function preflightUntrusted(repoRootAbs: string, deps: NightlyChainDeps): boolean {
  if (!deps.checkWorkspaceTrust) return false;
  let trust: WorkspaceTrustResult;
  try {
    trust = deps.checkWorkspaceTrust(repoRootAbs, deps.env);
  } catch (e) {
    deps.log(`overnight: PULADO — confiança do workspace: erro no preflight (${(e as Error).message}); tratado como não confiado (#11383)`);
    return true;
  }
  if (trust.status === "trusted") {
    deps.log(`overnight: ${trust.message}`);
    return false;
  }
  deps.log(`overnight: PULADO — ${trust.message}`);
  return true;
}

/**
 * Preflight de auth (#11887). true = NÃO subir nenhuma sessão (nem o review,
 * que também é um `claude -p`). Sondado com `buildOvernightEnv`, o ambiente
 * que o filho recebe de fato. `unknown` só avisa; exceção no check também
 * (o preflight não pode virar causa de parada quando não concluiu).
 */
function preflightAuthBlocks(repoRootAbs: string, claudeBin: string, deps: NightlyChainDeps): boolean {
  if (!deps.checkClaudeAuth) return false;
  const childEnv = buildOvernightEnv(deps.env);
  let auth: ClaudeAuthResult;
  try {
    auth = deps.checkClaudeAuth(repoRootAbs, claudeBin, childEnv);
  } catch (e) {
    deps.log(`cadeia noturna: AVISO — preflight de auth falhou (${(e as Error).message}); seguindo sem checar (#11887)`);
    return false;
  }
  if (!authBlocksRun(auth)) {
    deps.log(`cadeia noturna: ${auth.status === "unknown" ? "AVISO — " : ""}${auth.message}`);
    return false;
  }
  deps.log(`cadeia noturna: PULADA — ${auth.message}`);
  if (deps.describeAuthEvidence) {
    try {
      // Evidência do ambiente CRU da unit (antes do filtro): é onde mora a causa.
      deps.log(`cadeia noturna: ${deps.describeAuthEvidence(repoRootAbs, deps.env)}`);
    } catch (e) {
      deps.log(`cadeia noturna: evidência de auth indisponível (${(e as Error).message})`);
    }
  }
  return true;
}

/** true = NÃO subir o overnight: sem `gh` ele não lê a fila. */
function preflightGhMissing(deps: NightlyChainDeps): boolean {
  if (!deps.checkGhAuth) return false;
  const status = deps.checkGhAuth(buildOvernightEnv(deps.env));
  if (status === "unknown") deps.log("overnight: AVISO — não deu para conferir a credencial do gh; seguindo");
  if (status !== "missing") return false;
  deps.log(
    "overnight: PULADO — gh sem credencial no ambiente da sessão (`gh auth token` falhou). Conferir `gh auth status` " +
      `no usuário da unit; login por variável só passa como ${GH_ENV_SECRETS.join("/")} (#17776)`,
  );
  return true;
}

/** Linha de log das falhas de `.env`, sem valor nem nome de chave. */
export function formatNightlyDotenvFailure(failures: readonly DotenvFailure[]): string {
  const uniq = (values: string[]) => [...new Set(values)].sort();
  const scripts = uniq(failures.map((f) => f.script));
  const shown = scripts.slice(0, 8).join(", ") + (scripts.length > 8 ? ` e mais ${scripts.length - 8}` : "");
  return (
    `cadeia noturna: .env NÃO CARREGADO em ${failures.length} execução(ões) de script ` +
    `(${uniq(failures.map((f) => f.code)).join(", ")}): ${shown} — rodaram sem as chaves do projeto (#17776)`
  );
}

export function main(repoRootAbs: string, baseDeps: NightlyChainDeps = DEFAULT_DEPS): number {
  // Toda linha vai pro `log` (stdout → log final do task-runner) E, na hora,
  // pro log incremental (#10672) — inclusive as que `runOvernight` emite.
  // Antes da 1ª linha, a run anterior vira `.prev` (#10699).
  baseDeps.rotateLiveLog?.(repoRootAbs);
  // #17776: o preload anota aqui o script que não conseguiu ler o `.env`.
  const dotenvFailureFile = startDotenvCapture();
  const deps: NightlyChainDeps = {
    ...baseDeps,
    env: dotenvFailureFile ? { ...baseDeps.env, [DOTENV_FAILURE_FILE_ENV]: dotenvFailureFile } : baseDeps.env,
    log: (line) => {
      baseDeps.log(line);
      baseDeps.appendLiveLog?.(repoRootAbs, line);
    },
  };
  if (!dotenvFailureFile) deps.log("cadeia noturna: AVISO — sem arquivo para registrar falhas de .env nesta run");
  let code: number | undefined;
  let failures: DotenvFailure[] = [];
  try {
    code = runChain(repoRootAbs, deps);
  } finally {
    failures = finishDotenvCapture(dotenvFailureFile);
    if (failures.length > 0) deps.log(formatNightlyDotenvFailure(failures));
  }
  if (failures.length === 0) return code;
  // Qualquer desfecho ruim da run vence; o aviso do 1º turno não.
  const final = code === 0 || code === EXIT_FIRST_TURN_CONTEXT_ALARM ? EXIT_DOTENV_NOT_LOADED : code;
  deps.log(`cadeia noturna: exit=${final} (.env não carregado)`);
  return final;
}

function runChain(repoRootAbs: string, deps: NightlyChainDeps): number {
  deps.log("cadeia noturna: início (#10552)");

  let claudeBin: string;
  try {
    claudeBin = deps.resolveClaudeBin();
  } catch (e) {
    // Sem binário nem o review nem o overnight rodam — falha dura, nomeada.
    deps.log(`cadeia noturna: FALHOU — binário claude não encontrado: ${(e as Error).message}`);
    return 1;
  }

  // 0. Auth do CLI (#11887): sessão fora da assinatura viola o #5608 — nem
  // o review nem o overnight sobem, e a unit sai `failed` (alarme de units).
  if (preflightAuthBlocks(repoRootAbs, claudeBin, deps)) {
    deps.log(`cadeia noturna: fim review=pulado overnight=auth-not-subscription exit=${EXIT_AUTH_NOT_SUBSCRIPTION}`);
    return EXIT_AUTH_NOT_SUBSCRIPTION;
  }

  // 1. Review. Qualquer desfecho segue pro passo 2.
  let review: ReviewOutcome;
  try {
    review = runReview(repoRootAbs, claudeBin, deps);
  } catch (e) {
    review = { status: "failed", exitCode: null, tail: (e as Error).message };
  }
  deps.log(
    `review: ${review.status} exit=${review.exitCode ?? "?"}${review.summary ? ` resumo=${review.summary}` : ""} tail=${review.tail}`,
  );
  if (review.status === "failed" || review.status === "timeout") {
    deps.log("review: falhou — o overnight sobe mesmo assim (o backlog existe de qualquer jeito)");
  }

  // 2. Overnight, sempre — exceto se já houver uma rodada overnight viva.
  let overnight: OvernightOutcome;
  if (deps.hasActiveOvernight(repoRootAbs)) {
    deps.log("overnight: SKIP — já existe sessão overnight ativa no session-registry (rodada aberta à mão?)");
    overnight = { status: "skipped-active-session", exitCode: null };
  } else if (preflightUntrusted(repoRootAbs, deps)) {
    overnight = { status: "untrusted-workspace", exitCode: null };
  } else if (preflightGhMissing(deps)) {
    overnight = { status: "gh-unauthenticated", exitCode: null };
  } else {
    deps.log(`overnight: claude --print /diaria-overnight ${AGENDADO_FLAG} (${NIGHTLY_OVERNIGHT_MODEL}/${NIGHTLY_OVERNIGHT_EFFORT})`);
    try {
      overnight = runOvernight(repoRootAbs, claudeBin, deps);
    } catch (e) {
      deps.log(`overnight: FALHOU — ${(e as Error).message}`);
      overnight = { status: "failed", exitCode: null };
    }
  }

  const code = chainExitCode(review.status, overnight);
  deps.log(`cadeia noturna: fim review=${review.status} overnight=${overnight.status} exit=${code}`);
  return code;
}

if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "overnight/run-nightly-chain.ts")) process.exitCode = 2; // #17747
else if (isMainModule(import.meta.url)) {
  const repoRootAbs = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  process.exit(main(repoRootAbs));
}
