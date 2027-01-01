/**
 * scripts/lib/edition-stage-runner.ts (#5744, extraído de
 * `scripts/edicao-agendada/run-scheduled-edicao.ts` do #5738)
 *
 * Laço "uma sessão `claude` por stage" — o efeito de um `/clear` entre os
 * stages da edição diária.
 *
 * **Por que isto existe como módulo próprio.** O #5738 implementou o laço
 * dentro do runner AGENDADO. O #5744 precisa do mesmo laço no caminho
 * INTERATIVO (`/diaria-edicao` digitado pelo editor), e duas implementações
 * do mesmo laço divergem na primeira mudança — a segunda cópia é sempre a
 * que esquece o `--no-gates`, o guard de sentinela ou o `resolveEditionDir`.
 * Então o laço mora aqui e os dois caminhos o chamam.
 *
 * **O que o laço resolve, e o que não dá para resolver.** `/clear` é comando
 * de usuário do CLI: uma sessão não limpa a própria janela. Mas cada
 * `claude --print` é um PROCESSO NOVO, portanto uma sessão com contexto
 * limpo por construção. Quem tem esse poder é sempre o processo de fora —
 * o driver agendado, ou a sessão do editor chamando isto via `Bash`.
 *
 * **Ganho medido** (`_internal/stage-status.json` de 14 edições, #5738): o
 * Stage 4 sozinho, 40-60% do custo de uma edição, cai de uma mediana de 581M
 * para 163M tokens de entrada quando começa com contexto limpo.
 *
 * O estado entre stages viaja por DISCO, nunca pela conversa — é exatamente
 * o que o #5414 destravou ao persistir os 17 valores que antes só existiam
 * no contexto da sessão.
 *
 * **Contrato de saída (#5744).** `runEditionStages` NUNCA devolve o stdout
 * dos stages para quem a chamou — só um resumo por stage. Isso não é
 * economia de bytes: no caminho interativo, quem lê a saída é a sessão do
 * editor, e despejar o `--print` inteiro de 3 stages na conversa recriaria
 * na sessão-mãe exatamente o contexto que o laço existe para evitar. O
 * stdout completo só é preservado no caminho de FALHA, e ainda assim
 * truncado (ver `FAILURE_TAIL_LINES`).
 */

import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, realpathSync, renameSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { assertSentinel as assertSentinelImpl, type AssertResult } from "./pipeline-state.ts";
import { logEvent, resolveRunLogPath } from "./run-log.ts";
import {
  parseCliJsonUsage,
  parseCliRunMeta,
  resultTextOrRaw,
  type CliJsonUsage,
  type CliRunMeta,
} from "./cli-usage-json.ts";
import { mergeModelUsage } from "./usage-breakdown.ts";
import { BACKEND_ENV, execWithTreeKill } from "./agy-stage-exec.ts";
import { redactDenialSecrets } from "./redact-secrets.ts";
import { loadDoc, saveDoc, applyUpdate, type CliRunLogEntry, type StageRow, type UpdateOpts } from "./stage-status.ts";
import { checkStage4Pregate } from "./stage4-pregate.ts";
import {
  DOTENV_FAILURE_FILE_ENV,
  finishDotenvCapture,
  formatDotenvWarning,
  stageChildEnv,
  startDotenvCapture,
  type DotenvFailure,
} from "./stage-child-env.ts";
import {
  AGENT_COST_CAPTURE_ENV,
  buildAgentCostHooks,
  COSTED_STAGES,
  finishCostCapture,
  missingCostWarning,
  startCostCapture,
  type CostCapture,
} from "./agent-cost-capture.ts";
import { readEditionLock } from "./edition-lock.ts";
import { randomUUID } from "node:crypto";
import { readRunLogLines as readRunLogSegmentLines } from "./run-log-segments.ts";
import { EDITION_DENIED_CONNECTORS, headlessTrimSettingsArgs, listSyncedPluginNames } from "./headless-context-trim.ts";

/** Um stage do pipeline e a skill que o executa. */
export interface EditionStage {
  stage: number;
  skill: string;
}

/**
 * Stages que um driver externo pode executar, com a skill de cada um.
 *
 * **Stages 5 (publicação) e 6 (agendamento) NÃO estão aqui, e é deliberado.**
 * O guard de publicação do runner agendado é estrutural justamente por isso:
 * não há flag a respeitar nem a esquecer, os stages simplesmente não existem
 * neste plano. O caminho interativo tem outra razão para a mesma exclusão —
 * é onde ficam os dois gates humanos de projeto (revisão e agendamento), que
 * precisam da sessão do editor e não podem rodar num spawn headless.
 *
 * O Stage 0 (preflight) não tem entrada porque não tem skill própria:
 * `/diaria-1-pesquisa` já refresca dedup e drena o inbox editorial.
 */
export const STAGE_PLAN: ReadonlyArray<EditionStage> = [
  { stage: 1, skill: "diaria-1-pesquisa" },
  { stage: 2, skill: "diaria-2-escrita" },
  { stage: 3, skill: "diaria-3-imagens" },
  { stage: 4, skill: "diaria-4-revisao" },
];

/**
 * `--no-gates` em todo stage spawnado — requisito de correção, não
 * conveniência (achado P0 do review do #5739).
 *
 * `/diaria-edicao` setava `auto_approve = true` internamente para os Stages
 * 1-3 ("pre-gate mode", #1523) e resolvia o gate do Stage 4 pelo próprio
 * `--no-gates`. Ao trocar essa invocação por skills standalone, esse
 * auto-approve DESAPARECE: o Stage 0 (`orchestrator-stage-0-fallback.md`
 * §0a, #14030) recebe
 * `auto_approve` com default `false`. Em `--print` não há quem responda ao
 * gate — a sessão gastaria seus turnos tentando e morreria sem escrever
 * sentinela nenhuma.
 *
 * **Só é seguro porque o alcance é limitado por `STAGE_PLAN`**: "auto-aprovar
 * tudo" aqui nunca chega perto de publicação. Quem chamar este módulo com um
 * plano que inclua Stage 5/6 quebra essa garantia — ver `assertNoPublishStage`.
 */
export const HEADLESS_FLAGS = "--no-gates";

/**
 * Flag distinta de `HEADLESS_FLAGS` — sinaliza ao Stage 1 spawnado que o
 * EDITOR ESTÁ SUPERVISIONANDO a sessão-mãe, mesmo que este spawn em si rode
 * headless (#6719).
 *
 * **O bug que isto conserta.** `HEADLESS_FLAGS` (`--no-gates`) responde a uma
 * pergunta ("este spawn pode auto-aprovar o próprio gate interno do stage?")
 * que o #5744 conflou com outra bem diferente ("o editor está presente nesta
 * sessão, ou isto é uma rodada desassistida?"). Antes do #5744, `/diaria-edicao`
 * sem `--no-gates` rodava o Stage 1 INLINE no processo top-level e setava
 * `pre_gate = true` ali mesmo — `orchestrator-stage-0-replies.md` § 0-replies (#14030)
 * (o rascunho de resposta pro concurso "ache o erro") lia esse `pre_gate` e
 * rodava normalmente. Ao trocar o Stage 1 por um `claude --print` num
 * PROCESSO NOVO, `pre_gate` nunca mais chega lá — a skill `/diaria-1-pesquisa`
 * só conhece `--no-gates`, e como este módulo passa `--no-gates`
 * INCONDICIONALMENTE (é o que permite o stage terminar sem editor para
 * responder ao SEU PRÓPRIO gate), a sessão spawnada não tem como distinguir
 * "rodando headless porque é uma automação desassistida" de "rodando headless
 * só porque §5744 isola contexto, com o editor ali do lado".
 *
 * Esta flag é o canal que falta: `runEditionStages` a inclui no prompt do
 * Stage 1 quando `sessionSupervisedFlag` é passado como `true` pelo chamador
 * (hoje só `/diaria-edicao`, quando a invocação ORIGINAL do editor não trazia
 * `--no-gates`). `/diaria-1-pesquisa` a lê e seta `pre_gate = true`
 * independentemente de `--no-gates` também estar presente. O runner AGENDADO
 * (`run-scheduled-edicao.ts`) nunca passa esta flag — lá não há editor
 * nenhum, e `pre_gate` deve permanecer `false`/undefined.
 */
export const SESSION_SUPERVISED_FLAG = "--session-supervised";

/**
 * Flag do pré-gate da Etapa 4 headless (#14034): `/diaria-4-revisao AAMMDD
 * --pre-gate-only` roda §4a–§4c (pré-render, lints, fact-check, resumo) e
 * para ANTES do gate, gravando o resumo e o marcador de
 * `scripts/lib/stage4-pregate.ts`. A sessão do editor abre já no gate.
 *
 * **Substitui `HEADLESS_FLAGS` no prompt do Stage 4, nunca se soma a ele.**
 * `--no-gates` no Stage 4 auto-aprova o gate de revisão, que é um dos dois
 * gates humanos de projeto; com `--pre-gate-only` o spawn nem chega ao gate.
 * A pós-condição deste modo também recusa um spawn que tenha escrito o
 * sentinel do Stage 4 (gate aprovado sem o editor).
 */
export const STAGE4_PREGATE_FLAG = "--pre-gate-only";

/**
 * Exit code do runner quando o spawn do pré-gate escreveu o sentinel do
 * Stage 4 (#14034, P1 do review da PR #14103). Próprio, diferente do `1` de
 * falha comum: a falha comum deixa a sessão do editor seguir com a Etapa 4
 * inline; esta manda PARAR e reportar (o gate foi aprovado sem o editor).
 */
export const PREGATE_SENTINEL_REJECTED_EXIT = 7;

/** Sentinel do Stage 4 escrito pelo pré-gate vai para cá (quarentena). */
export const PREGATE_REJECTED_SENTINEL_REL = "_internal/.step-4-done.rejected-pregate.json";

/**
 * Tira de cena o sentinel do Stage 4 escrito pelo spawn do pré-gate. Sem
 * isto ele ficaria no disco e, na reexecução, o runner pularia o Stage 4
 * ("gate já aprovado") e a sessão do editor nunca veria o gate. Devolve o
 * caminho da quarentena, ou `null` se não conseguiu mover.
 */
export function quarantinePregateSentinel(editionDir: string): string | null {
  const src = join(editionDir, "_internal", ".step-4-done.json");
  const dst = join(editionDir, PREGATE_REJECTED_SENTINEL_REL);
  try {
    if (!existsSync(src)) return null;
    renameSync(src, dst);
    return dst;
  } catch {
    return null;
  }
}

/**
 * #14034 (review da PR #14103): junto com a quarentena do sentinel, a linha
 * do Stage 4 em `stage-status.json` volta a `pending` se o spawn a marcou
 * `done`. Quem lê o stage-status (Studio, relatório, resume) não pode ver o
 * gate como aprovado. Mesmo helper do pipeline (`applyUpdate`/`saveDoc` de
 * `update-stage-status.ts`) e o mesmo estado que o `editar` do gate grava.
 * Devolve `true` se reverteu. Fail-soft: erro vira aviso.
 */
export function revertStage4StatusAfterRejectedPregate(
  editionDir: string,
  aammdd: string,
  onProgress: (m: string) => void,
): boolean {
  try {
    const doc = loadDoc(editionDir, aammdd);
    const row = doc.rows.find((r) => r.stage === 4);
    if (!row || row.status !== "done") return false;
    saveDoc(editionDir, applyUpdate(doc, { stage: 4, status: "pending" }, new Date().toISOString()));
    onProgress("Stage 4 pré-gate: stage-status.json marcava o Stage 4 como done — revertido para pending");
    return true;
  } catch (e) {
    onProgress(
      `⚠ Stage 4 pré-gate: não consegui reverter o Stage 4 em stage-status.json (${(e as Error).message ?? e}) — ` +
        `rodar \`update-stage-status.ts --edition-dir ... --stage 4 --status pending\``,
    );
    return false;
  }
}

/**
 * #14034 (finding P2 do self-review da PR #14103): solta a trava da edição
 * que o spawn do pré-gate deixou para trás.
 *
 * O pré-gate pega a trava (`edition-lock.ts acquire`, §4a) e a solta no
 * passo final. Se o spawn morre no meio (max-turns, crash, kill), a trava
 * fica com a sessão morta até o TTL de 45 min, e a sessão do editor, que
 * nesse caso roda a Etapa 4 inline, sai com exit 3 ("outra sessão viva").
 *
 * O runner dá ao spawn um `--session-id` próprio, então sabe exatamente qual
 * sessão é dona da trava. Depois do spawn, se a trava local ainda está viva
 * E é dessa sessão, chama `edition-lock.ts release` com esse id (sem
 * `--force`: trava de qualquer outra sessão nunca é tocada). Fail-soft.
 */
export function releaseOrphanPregateLock(
  editionDir: string,
  sessionIds: ReadonlyArray<string>,
  deps: {
    readLockFn: typeof readEditionLock;
    releaseFn: (editionDir: string, sessionId: string) => void;
    onProgress: (m: string) => void;
  },
): string | null {
  let rec: ReturnType<typeof readEditionLock>;
  try {
    rec = deps.readLockFn(editionDir);
  } catch {
    return null;
  }
  if (!rec || rec.released_at || !sessionIds.includes(rec.session_id)) return null;
  try {
    deps.releaseFn(editionDir, rec.session_id);
    deps.onProgress(`Stage 4 pré-gate: trava da edição deixada pelo spawn (${rec.session_id}) solta pelo runner`);
    return rec.session_id;
  } catch (e) {
    deps.onProgress(
      `⚠ Stage 4 pré-gate: não consegui soltar a trava do spawn (${rec.session_id}): ${(e as Error).message ?? e} — ` +
        `rodar \`edition-lock.ts release --edition-dir ... --session-id ${rec.session_id}\``,
    );
    return null;
  }
}

/** Release real: o CLI cobre também a trava do D1 entre máquinas (#12842). */
function defaultReleasePregateLock(repoRootAbs: string, env: NodeJS.ProcessEnv): (d: string, id: string) => void {
  return (editionDir, sessionId) => {
    execFileSync(
      process.execPath,
      ["--import", "tsx", join(repoRootAbs, "scripts", "edition-lock.ts"), "release", "--edition-dir", editionDir, "--session-id", sessionId],
      { windowsHide: true, cwd: repoRootAbs, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 },
    );
  };
}

/**
 * Prompt do spawn de um stage. Exportado para o teste travar a regra de
 * flags do #14034: Stage 4 em pré-gate leva `STAGE4_PREGATE_FLAG` e NÃO leva
 * `HEADLESS_FLAGS`; todo o resto leva `HEADLESS_FLAGS`, como antes.
 */
export function buildStagePrompt(opts: {
  stage: number;
  skill: string;
  aammdd: string;
  sessionSupervised: boolean;
  stage4PreGate: boolean;
  editionDirNote: string;
}): string {
  const { stage, skill, aammdd, sessionSupervised, stage4PreGate, editionDirNote } = opts;
  const modeFlag = stage4PreGate && stage === 4 ? STAGE4_PREGATE_FLAG : HEADLESS_FLAGS;
  const supervisedFlagPart = sessionSupervised && stage === 1 ? ` ${SESSION_SUPERVISED_FLAG}` : "";
  return `/${skill} ${aammdd} ${modeFlag}${supervisedFlagPart} ${NO_BACKGROUND_DIRECTIVE} ${editionDirNote}`;
}

/**
 * Pós-condição/skip do Stage 4 em pré-gate (#14034). `skip` = não spawnar
 * (gate já aprovado numa sessão anterior, ou pré-gate já concluído E usável
 * para o conteúdo atual); `ok` = o spawn deixou o marcador para o conteúdo
 * atual.
 *
 * **`pregateDone` × `pregateUsable` (#15555).** Um marcador gravado com
 * bloqueio (`reason: "blocked"`) é `completed` (o spawn fez o trabalho dele,
 * a pós-condição aceita) mas não `usable`. Para o SKIP só vale `usable`: o
 * bloqueio é exatamente o caso em que o editor decide algo e reexecuta, e
 * pular ali deixava o resumo eternamente sem `usable: true` (edição 261214).
 */
export function stage4PregateState(
  editionDir: string,
  assertSentinelFn: typeof assertSentinelImpl,
  checkPregateFn: typeof checkStage4Pregate,
): { gateDone: boolean; pregateDone: boolean; pregateUsable: boolean; reason: string; blocking: string[] } {
  const gateDone = assertSentinelFn(editionDir, 4).ok;
  const c = checkPregateFn(editionDir);
  return { gateDone, pregateDone: c.completed, pregateUsable: c.usable, reason: c.reason, blocking: c.blocking };
}

/** Teto de turnos POR STAGE (era o teto da edição inteira antes do #5738). */
export const MAX_TURNS = "120";

/** Linhas de stdout/stderr preservadas quando um stage falha. */
export const FAILURE_TAIL_LINES = 20;

/**
 * Diretiva anti-background anexada a TODO prompt headless (#6045).
 *
 * `claude --print` é single-turn: depois da resposta do turno, o processo
 * encerra. Se o playbook do stage leva a sessão a disparar algo via
 * `run_in_background=true` e "esperar a notificação", essa notificação nunca
 * chega — não existe turno seguinte — e o wrapper reporta FALHOU mesmo quando
 * o trabalho real terminou (observado ao vivo na edição 260825, Stages 1 e 2).
 * A instrução abaixo é preventiva; `looksLikeBackgroundWaitExit` + o retry
 * único são a defesa em profundidade para quando ela não bastar.
 */
export const NO_BACKGROUND_DIRECTIVE =
  "IMPORTANTE (sessão single-turn): esta sessão NÃO receberá turnos seguintes. " +
  "Nunca use tarefas em segundo plano (run_in_background/background tasks) nem espere " +
  "notificação de task — execute TODA ferramenta em primeiro plano (foreground), " +
  "bloqueando até terminar, antes de escrever sua resposta final. " +
  // #9223: edição 261001 — o Stage 2 queimou os 120 turnos em ~15 tentativas
  // de `sleep`/`tasklist`/poll (todas negadas) "esperando" subagentes que já
  // tinham voltado.
  // #16224: a diretiva não pode GARANTIR que o Agent volta síncrono (na 261223
  // todos voltaram em background). Quem força o primeiro plano é
  // `HEADLESS_SYNC_ENV`; o texto cobre o caso em que isso não valer (o
  // overnight reusa esta diretiva sem aquele env).
  "Chamadas Agent devem voltar com o subagente já terminado: nunca faça polling " +
  "com sleep/while/tasklist/ls em loop para esperar subagentes — esses comandos são negados " +
  "aqui e cada tentativa consome um turno do teto --max-turns. Se mesmo assim um Agent voltar " +
  "com \"Async agent launched successfully\", o subagente NÃO terminou: não leia os outputs dele " +
  "como prontos, não o re-despache e não escreva sentinela; faça o que não depende dele e, não " +
  "havendo mais nada, encerre o turno com uma linha dizendo quais subagentes faltam (exceção à " +
  "regra de turno único: o `claude --print` espera o subagente e reabre a sessão com a notificação).";

/**
 * #16362: o que o spawn desassistido de um stage não pode rodar, mesmo que o
 * `settings.local.json` da máquina libere. Vai em `--settings`, só neste spawn.
 */
export const UNATTENDED_STAGE_DENY = [
  "Bash(node -e *)",
  "Bash(node -p *)",
  "Bash(node - *)",
  "Bash(node --eval *)",
  "Bash(curl *)",
  "Bash(wget *)",
  "Bash(git push)",
  "Bash(git push *)",
  "Bash(gh *)",
] as const;

/**
 * #16224: ambiente que força subagente em PRIMEIRO PLANO no spawn de stage.
 *
 * Doc oficial (https://code.claude.com/docs/en/sub-agents, "Run subagents in
 * foreground or background"): sem nada configurado, o subagente nasce em
 * background; com `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`, "Claude waits for
 * subagents to finish before it continues". `CLAUDE_CODE_FORK_SUBAGENT=0`
 * sozinho não basta: a doc só diz que o modelo PODE esperar, e a sonda de
 * 22/12/2026 (CLI 2.1.354) voltou assíncrona com ele.
 *
 * A mesma variável desliga o background automático de comando Bash que estoura
 * o timeout (ele passa a ser morto), e o Stage 3 pode passar dos 10 min do
 * teto padrão. Por isso os dois timeouts sobem junto
 * (https://code.claude.com/docs/en/env-vars).
 *
 * Não mexe em auth: a filtragem de `CLAUDE_CLI_STRIPPED_ENV_VARS` (#5608)
 * continua sendo feita pelo chamador, em `env`.
 */
export const HEADLESS_SYNC_ENV = {
  CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
  BASH_DEFAULT_TIMEOUT_MS: "1800000",
  BASH_MAX_TIMEOUT_MS: "3600000",
} as const;

/** #9597: "waiting for this/it/the subagents… to complete/finish" (texto já em minúsculas). */
const WAIT_FOR_COMPLETION_RE =
  /\bwait(?:ing)? for (?:this|it|that|them|these|those|the [a-z0-9 _./-]{1,60}?) to (?:complete|finish)/;

/**
 * Detecta a assinatura do #6045 no stdout de uma sub-sessão que saiu sem
 * completar: ela despachou uma task em background e encerrou "esperando" a
 * notificação que jamais chegaria. Case-insensitive de propósito.
 */
export function looksLikeBackgroundWaitExit(stdout: string): boolean {
  const s = stdout.toLowerCase();
  return (
    (s.includes("background") && (s.includes("waiting") || s.includes("wait for"))) ||
    s.includes("waiting for the background task") ||
    // #9597 (edição 261005): o Stage 1 saiu 0 após 21 min com a última linha
    // "Waiting for this to complete." — sem a palavra "background", então o
    // retry único do #6045 nunca disparou e a re-execução foi manual. A frase
    // "esperando X terminar" como encerramento de uma sessão single-turn é o
    // mesmo sintoma. Só é consultado com a sentinela AUSENTE, e o custo de um
    // falso positivo é um retry (que pula o que já está em disco). Só as
    // últimas linhas não-vazias (finding P3 do self-review da PR #9605): a
    // frase é sintoma quando ENCERRA a sessão, não quando aparece no meio de
    // um relatório de conclusão.
    WAIT_FOR_COMPLETION_RE.test(lastNonEmptyLines(s, WAIT_PHRASE_TAIL_LINES))
  );
}

/** Quantas linhas não-vazias finais a regex do #9597 inspeciona. */
export const WAIT_PHRASE_TAIL_LINES = 3;

function lastNonEmptyLines(text: string, n: number): string {
  return text
    .split(/\r?\n/)
    .filter((l) => l.trim() !== "")
    .slice(-n)
    .join("\n");
}

function hitMaxTurns(rawStdout: string | undefined): boolean {
  if (!rawStdout) return false;
  return /max_turns/i.test(parseCliRunMeta(rawStdout)?.terminalReason ?? "");
}

/**
 * Decide o retry único do #6045/#9597. Nunca re-roda um stage que terminou por
 * estouro de turnos (`terminal_reason` com `max_turns`, lido do envelope JSON
 * cru): a frase "waiting for…" ali é incidental, e o retry custaria mais 120
 * turnos (~US$ 10 na medição da 261005) para bater no mesmo teto — finding P2
 * do self-review da PR #9605.
 */
export function shouldRetryBackgroundWait(diagnosticText: string, rawStdout: string | undefined): boolean {
  if (hitMaxTurns(rawStdout)) return false;
  return looksLikeBackgroundWaitExit(diagnosticText);
}

/** Tentativas por stage (1 original + 1 retry): background-wait (#6045) ou saída 0 sem sentinela (#18023). */
export const BACKGROUND_WAIT_MAX_ATTEMPTS = 2;

/** Abaixo deste tempo até o prazo de quem chama, o stage não é repetido (#18177). */
export const MIN_RETRY_BUDGET_MS = 7 * 60_000;

/** Folga entre o fim do prazo da repetição e o de quem chama, para a linha de falha sair antes do kill (#18177). */
export const RETRY_DEADLINE_MARGIN_MS = 2 * 60_000;

/** Quanto do fim da saída fica em disco quando o stage sai 0 sem sentinela (#18023). */
export const MISSING_SENTINEL_TAIL_CHARS = 8000;

/**
 * Anexa o fim da saída a `_internal/stage-{N}-sem-sentinela.log` e devolve o
 * caminho relativo, ou `null` se não gravou (nunca derruba o stage).
 */
export function saveMissingSentinelTail(editionDir: string, stage: number, attempt: number, text: string): string | null {
  const rel = `_internal/stage-${stage}-sem-sentinela.log`;
  try {
    mkdirSync(join(editionDir, "_internal"), { recursive: true });
    // Tarjar ANTES do corte, que partiria o segredo (#17809).
    const tail = redactDenialSecrets(text).slice(-MISSING_SENTINEL_TAIL_CHARS);
    appendFileSync(join(editionDir, rel), `=== ${new Date().toISOString()} tentativa ${attempt} ===\n${tail}\n`, "utf8");
    return rel;
  } catch {
    return null;
  }
}

/** Resultado de um stage individual — nunca inclui o stdout de sucesso. */
export interface StageOutcome {
  stage: number;
  skill: string;
  /** `skipped` = sentinela já presente; o stage não chegou a spawnar. */
  status: "ok" | "skipped" | "failed";
  exitCode: number;
  durationMs: number;
  /** Só preenchido em `failed`, e truncado. */
  failureTail?: string;
  /** `failed` por autenticação do CLI. Decidido no texto cru: a tarja engole `refresh token: invalid_grant`. */
  authFailure?: boolean;
}

export interface RunEditionStagesResult {
  outcomes: StageOutcome[];
  exitCode: number;
  failedStage: number | null;
  /**
   * #6088: servidores MCP que logaram `mcp_disconnect` com reason
   * `permission_not_granted_noninteractive` no `data/run-log.jsonl` durante
   * ESTA execução do laço. Sessão `-p` nunca consegue aprovar permissão de
   * MCP — o playbook trata como "indisponível" e pula em fail-soft (regra
   * escrita para indisponibilidade REAL, não para este determinismo). O
   * defasamento aqui é só VISIBILIDADE: nunca muda exitCode, mas aparece
   * destacado no resumo pra deixar de ser silencioso.
   */
  mcpPermissionWarnings: string[];
  /**
   * #17769: um aviso por stage em que algum script não carregou o `.env`
   * (inclusive stage que terminou bem). Nunca muda exitCode.
   */
  dotenvWarnings?: string[];
}

/**
 * #6088 (pure, testável): dado um bloco de linhas JSONL do run-log, retorna a
 * lista dedup de servidores MCP que falharam por permissão não-aprovável em
 * sessão não-interativa. Linhas malformadas são ignoradas (fail-soft).
 */
export function collectMcpPermissionFailures(jsonlLines: string[]): string[] {
  const servers = new Set<string>();
  for (const line of jsonlLines) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    let evt: { message?: unknown; details?: { server?: unknown; reason?: unknown } };
    try {
      evt = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (
      typeof evt?.message === "string" &&
      evt.message.includes("mcp_disconnect") &&
      evt.details?.reason === "permission_not_granted_noninteractive" &&
      typeof evt.details?.server === "string"
    ) {
      servers.add(evt.details.server);
    }
  }
  return [...servers];
}

/** Lê as linhas do run-log inteiro, segmentos rotacionados incluídos (#14560;
 *  fail-soft: ausente/ilegível → vazio). Sem os segmentos, uma rotação entre o
 *  antes e o depois faria o diff ler só o ativo novo. */
function readRunLogLines(runLogPath: string): string[] {
  try {
    return readRunLogSegmentLines(runLogPath);
  } catch {
    return [];
  }
}

/**
 * #9086 (pure, testável): `data/` é junction/symlink pro Google Drive na máquina
 * do editor — o caminho REAL da edição fica FORA do diretório de trabalho do
 * `claude -p` filho. `--permission-mode acceptEdits` só auto-aceita escrita
 * DENTRO dos working directories, e sem sessão interativa não há quem aprove
 * o resto: na edição 260930 o Stage 2 spawnado teve 18 `permission_denials`
 * (Write/Bash sobre a pasta da edição), estourou `--max-turns`, e na retomada
 * concluiu que a edição "não existia em disco" porque não conseguia nem
 * listá-la. Fix: quando `data/` resolve pra fora do repo, passar o alvo real
 * via `--add-dir`. Dentro do repo (clone sem junction) → nenhum arg extra.
 */
export function dataAddDirArgs(
  repoRootAbs: string,
  realpathFn: (p: string) => string = realpathSync,
): string[] {
  let realRepo: string;
  let realData: string;
  try {
    realRepo = realpathFn(repoRootAbs);
    realData = realpathFn(join(repoRootAbs, "data"));
  } catch {
    return []; // data/ ausente — nada a liberar; o stage falha por conta própria
  }
  const rel = relative(realRepo, realData);
  const inside = rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  // #9348: forma `--add-dir=<path>` — `--add-dir` é variádico no CLI; separado,
  // ele engolia o prompt posicional seguinte e o `--print` ficava sem input.
  return inside ? [] : [`--add-dir=${realData}`];
}

/**
 * #9223 item 2 (pure, testável): diretiva com o diretório REAL da edição,
 * anexada ao prompt headless de todo stage.
 *
 * Edição 261001 (`/diaria-edicao-jev`): a re-execução do Stage 2 respondeu em
 * 43 s "No edition data exists for 261001 anywhere — 01-approved.json isn't
 * present", embora o arquivo existisse em
 * `data/editions/2610/261001/_internal/01-approved.json` (layout aninhado
 * `YYMM/AAMMDD`). O `--add-dir` do #9086 resolve o ACESSO; esta diretiva
 * resolve a DESCOBERTA — o driver já tem o diretório resolvido
 * (`resolveEditionDir`, flat legado OU aninhado), então entrega o caminho
 * pronto em vez de deixar a sub-sessão montar `data/editions/{AAMMDD}` à mão
 * e concluir que a edição não existe. Quando `data/` é junction pra fora do
 * repo, cita também o caminho real — derivado do MESMO alvo de
 * `dataAddDirArgs` (mesma regra de "fora do repo"), não do realpath da pasta da
 * edição: assim funciona antes de o Stage 1 criar a pasta e não gera ruído
 * quando o próprio repo está sob symlink (achados 1 e 3 do review da PR #9238).
 */
export function editionDirDirective(
  editionDir: string,
  repoRootAbs: string,
  realpathFn: (p: string) => string = realpathSync,
): string {
  const rel = relative(repoRootAbs, editionDir);
  const insideRepo = rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
  const shown = (insideRepo ? rel : editionDir).replaceAll("\\", "/");
  let realNote = "";
  const addDir = dataAddDirArgs(repoRootAbs, realpathFn);
  const underData = relative(join(repoRootAbs, "data"), editionDir);
  if (addDir.length === 1 && underData !== "" && !underData.startsWith("..") && !isAbsolute(underData)) {
    realNote = ` (caminho real: ${join(addDir[0].slice("--add-dir=".length), underData).replaceAll("\\", "/")})`;
  }
  return (
    `Diretório da edição já resolvido pelo driver (layout flat OU aninhado YYMM/AAMMDD): ${shown}${realNote}. ` +
    `Use exatamente esse path como diretório da edição ({EDIR}/{EDITION_DIR} nos playbooks, o mesmo que ` +
    `find-current-edition.ts resolve) — nunca monte data/editions/{AAMMDD} à mão, e não conclua que a edição ` +
    `não existe sem antes ler ${shown}/_internal/.`
  );
}

/**
 * #9086 (pure): resume `permission_denials` do objeto `--output-format json`
 * do CLI ("18 negadas: Write×11, Bash×6, Skill×1"). `null` quando não há
 * negação ou o stdout não é JSON. Vai pro `failureTail` — negação de
 * permissão é a causa mais provável de um "exit 0 sem sentinela" e antes
 * era invisível no resumo.
 */
export function summarizePermissionDenials(raw: string): string | null {
  let parsed: { permission_denials?: unknown };
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const list = Array.isArray(parsed?.permission_denials) ? parsed.permission_denials : [];
  if (list.length === 0) return null;
  const counts = new Map<string, number>();
  for (const d of list as Array<{ tool_name?: unknown }>) {
    const name = typeof d?.tool_name === "string" ? d.tool_name : "?";
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const parts = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([n, c]) => `${n}×${c}`);
  // #13890: um detalhe por negação (comando e diagnóstico do hook/regra).
  // #13909: resumido, redigido e truncado — nunca o `tool_input` inteiro.
  const details = list.flatMap((denial, index) => {
    if (!denial || typeof denial !== "object") return [];
    if (Object.keys(denial).every((key) => key === "tool_name")) return [];
    return [`#${index + 1} ${summarizeDenialDetail(denial as Record<string, unknown>)}`];
  });
  return `${list.length} permission_denials (${parts.join(", ")})${details.length ? ` | ${details.join(" | ")}` : ""}`;
}

export { redactDenialSecrets };

/** #13909: teto de caracteres de cada detalhe de negação no failureTail/run-log. */
export const DENIAL_DETAIL_MAX_CHARS = 300;

/** Campos de `tool_input` que identificam a chamada; o resto (ex.: `content` de um Write) só entra como tamanho. */
const DENIAL_INPUT_KEYS = ["command", "file_path", "path", "pattern", "url", "skill", "description"];

/** #13916: campos de `tool_input` que são caminho de arquivo; o genérico de token opaco não roda neles. */
const DENIAL_PATH_KEYS = new Set(["file_path", "path"]);

/**
 * #13909 (pure): detalhe curto de UMA negação — `tool_name`, os campos de
 * `tool_input` que identificam a chamada (comando, caminho) e os demais campos
 * de diagnóstico (mensagem do hook/regra), redigido e truncado em
 * `DENIAL_DETAIL_MAX_CHARS`. Campo volumoso do input (o `content` de um Write
 * negado) entra só como tamanho.
 */
export function summarizeDenialDetail(denial: Record<string, unknown>, maxChars = DENIAL_DETAIL_MAX_CHARS): string {
  const pieces: string[] = [];
  if (typeof denial.tool_name === "string") pieces.push(redactDenialSecrets(denial.tool_name));
  const input = denial.tool_input;
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const rec = input as Record<string, unknown>;
    for (const key of DENIAL_INPUT_KEYS) {
      if (typeof rec[key] !== "string") continue;
      const piece = `${key}=${JSON.stringify(rec[key])}`;
      pieces.push(redactDenialSecrets(piece, { opaqueTokens: !DENIAL_PATH_KEYS.has(key) }));
    }
    const rest = Object.keys(rec).filter((key) => !DENIAL_INPUT_KEYS.includes(key));
    for (const key of rest) {
      const value = rec[key];
      pieces.push(typeof value === "string" ? `${key}=<${value.length} chars>` : `${key}=<${typeof value}>`);
    }
  } else if (input !== undefined) {
    pieces.push(redactDenialSecrets(`tool_input=${JSON.stringify(input)}`));
  }
  for (const [key, value] of Object.entries(denial)) {
    if (key === "tool_name" || key === "tool_input" || key === "tool_use_id") continue;
    pieces.push(redactDenialSecrets(`${key}=${JSON.stringify(value) ?? String(value)}`));
  }
  const text = pieces.join(" ");
  return text.length > maxChars ? `${text.slice(0, Math.max(0, maxChars - 1))}…` : text;
}

/**
 * #9597 (pure): rótulo do envelope `--output-format json` para o failureTail —
 * `terminal_reason=error_max_turns, num_turns=121 (estourou o teto --max-turns 120)`.
 * `null` quando o stdout não é JSON ou não traz nem motivo nem turnos. Antes o
 * `terminal_reason` só ia pro `stage-status.json` (#9222): o resumo que o
 * editor lê dizia "sentinela não foi escrita" sem dizer que o stage estourou
 * o teto de turnos (edição 261005, Stage 2).
 */
export function formatRunMetaLabel(raw: string): string | null {
  const meta = parseCliRunMeta(raw);
  if (!meta || (meta.terminalReason === undefined && meta.numTurns === undefined)) return null;
  const parts: string[] = [];
  if (meta.terminalReason) parts.push(`terminal_reason=${meta.terminalReason}`);
  if (meta.numTurns !== undefined) parts.push(`num_turns=${meta.numTurns}`);
  const hitCap = /max_turns/i.test(meta.terminalReason ?? "");
  return parts.join(", ") + (hitCap ? ` (estourou o teto --max-turns ${MAX_TURNS})` : "");
}

/** #9223: a partir de quantas tentativas de polling negadas o failureTail rotula o padrão. */
export const DENIED_POLLING_THRESHOLD = 3;

/** Comando de shell com cara de "esperar algo terminar" (sleep/tasklist/poll). */
const POLLING_COMMAND_RE = /\bsleep\b|\btasklist\b|\bwait-process\b|poll/i;

/**
 * #9223 (pure): conta `permission_denials` de Bash cujo comando é polling
 * (`sleep`, `while … sleep`, `tasklist`, `*poll*`). `0` quando o stdout não é
 * JSON. Serve pra nomear no failureTail a causa "queimou turnos esperando
 * subagente síncrono" em vez de deixá-la diluída na contagem por ferramenta.
 */
export function countDeniedPolling(raw: string): number {
  let parsed: { permission_denials?: unknown };
  try {
    parsed = JSON.parse(raw);
  } catch {
    return 0;
  }
  const list = Array.isArray(parsed?.permission_denials) ? parsed.permission_denials : [];
  let n = 0;
  for (const d of list as Array<{ tool_name?: unknown; tool_input?: { command?: unknown } }>) {
    const cmd = typeof d?.tool_input?.command === "string" ? d.tool_input.command : "";
    if (cmd && POLLING_COMMAND_RE.test(cmd)) n++;
  }
  return n;
}

/**
 * #9312 (pure): campos de custo/turnos a gravar para UMA execução do CLI,
 * SOMANDO aos da linha quando ela já carrega números de execução(ões) CLI
 * anteriores (`session_filter === "cli_json"`). Antes `applyUpdate`
 * substituía: no retry do background-wait (ou num re-run manual depois de um
 * `error_max_turns`), o custo/turnos da tentativa que falhou — justamente o
 * que o #9222 quis tornar visível — sumiam. Número vindo de transcript
 * (`current_session`/`all_sessions`) não é somado: é outra medição, a CLI
 * substitui como antes. `terminal_reason`/`usage_capture_error` continuam
 * descrevendo só a ÚLTIMA execução (ficam no caller).
 */
export function accumulateCliRun(
  row: StageRow,
  usage: CliJsonUsage | null,
  meta: CliRunMeta | null,
): Pick<
  UpdateOpts,
  "cost_usd" | "tokens_in" | "tokens_out" | "models" | "model_usage" | "session_filter" | "num_turns" | "cli_runs" | "cli_run_log"
> {
  const prior = row.session_filter === "cli_json";
  const add = (prev: number | undefined, cur: number) => (prior && prev !== undefined ? prev + cur : cur);
  const out: ReturnType<typeof accumulateCliRun> = {};
  if (usage) {
    // Soma arredondada a 1e-9 (só pra tirar o ruído de ponto flutuante tipo
    // 0.1+0.2); execução única grava o valor do CLI intacto.
    out.cost_usd =
      prior && row.cost_usd !== undefined
        ? Math.round((row.cost_usd + usage.costUsd) * 1e9) / 1e9
        : usage.costUsd;
    out.tokens_in = add(row.tokens_in, usage.tokensIn);
    out.tokens_out = add(row.tokens_out, usage.tokensOut);
    out.models = prior && row.models ? [...new Set([...row.models, ...usage.models])] : usage.models;
    // #14115: por modelo, somado como o total. Linha com execução CLI anterior
    // SEM `model_usage` (anterior ao #14115) não ganha o campo: o mapa
    // cobriria só esta execução e não fecharia com o total somado.
    if (usage.modelUsage && !(prior && row.model_usage === undefined)) {
      out.model_usage = mergeModelUsage(prior ? row.model_usage : undefined, usage.modelUsage);
    }
    out.session_filter = "cli_json";
  }
  if (meta?.numTurns !== undefined) {
    // num_turns só é gravado por execução CLI (#9222) — soma sempre que já existe.
    out.num_turns = (row.num_turns ?? 0) + meta.numTurns;
  }
  if (usage || meta?.numTurns !== undefined) {
    out.cli_runs = (prior || row.num_turns !== undefined ? (row.cli_runs ?? 1) : 0) + 1;
    // #9597: entrada por execução (a soma acima não separa qual bateu o teto).
    const entry: CliRunLogEntry = {};
    if (meta?.numTurns !== undefined) entry.num_turns = meta.numTurns;
    if (meta?.terminalReason !== undefined) entry.terminal_reason = meta.terminalReason;
    if (usage) entry.cost_usd = usage.costUsd;
    if (usage?.modelUsage) entry.model_usage = usage.modelUsage; // #14115
    out.cli_run_log = [...(prior || row.num_turns !== undefined ? (row.cli_run_log ?? []) : []), entry];
  }
  return out;
}

/**
 * #9222: grava em `stage-status.json` o que o envelope `--output-format json`
 * diz sobre a execução — `num_turns`, `terminal_reason` (≠ success) e, com
 * `captureUsage`, custo/tokens (#8560). Roda nos caminhos de sucesso E de
 * falha (um stage que estourou `--max-turns` gastou dinheiro de verdade).
 * Falha de captura agora fica PERSISTIDA em `usage_capture_error`, não só no
 * `onProgress`. Fail-soft: nunca lança. #9312: custo/tokens/turnos são
 * SOMADOS entre execuções (retry, re-run) — ver `accumulateCliRun`.
 */
export function recordStageRun(
  editionDir: string,
  aammdd: string,
  stage: number,
  stdout: string,
  onProgress: (m: string) => void,
  repoRootAbs: string = process.cwd(),
): void {
  const denials = summarizePermissionDenials(stdout);
  if (denials) {
    logEvent({ edition: aammdd, stage, agent: "edition-stage-runner", level: "warn", message: denials }, repoRootAbs);
  }
  try {
    const meta = parseCliRunMeta(stdout);
    const usage = parseCliJsonUsage(stdout);
    const captureError = usage
      ? undefined
      : "stdout --output-format json não parseou (ou sem total_cost_usd/usage)";
    if (!usage) {
      onProgress(`Stage ${stage}: stdout --output-format json não parseou — cost_usd/tokens ficam vazios pro stage`);
    }
    const doc = loadDoc(editionDir, aammdd);
    const row = doc.rows.find((r) => r.stage === stage);
    if (!row) {
      // `doc.rows` só cobre STAGES 0-6 (makeInitialDoc) — não deveria
      // acontecer (STAGE_PLAN só contém 1-4), mas nunca em silêncio (#8563).
      onProgress(`Stage ${stage}: doc.rows não tem esse stage — usage/num_turns não persistidos`);
      return;
    }
    const updated = applyUpdate(
      doc,
      {
        stage,
        status: row.status,
        // #9312: soma à(s) execução(ões) CLI anterior(es) em vez de substituir.
        ...accumulateCliRun(row, usage, meta),
        // Chave sempre presente quando o envelope parseou: execução bem-sucedida
        // LIMPA o motivo de uma anterior que estourou.
        ...(meta ? { terminal_reason: meta.terminalReason } : {}),
        usage_capture_error: captureError,
      },
      new Date().toISOString(),
    );
    saveDoc(editionDir, updated);
  } catch (err) {
    onProgress(
      `Stage ${stage}: falha ao gravar usage/num_turns do CLI JSON em stage-status.json — ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

function warnCost(
  aammdd: string,
  stage: number | null,
  message: string,
  onProgress: (m: string) => void,
  repoRootAbs: string,
): void {
  try {
    onProgress(`⚠ custo por agente (#17246): ${message}`);
    logEvent({ edition: aammdd, stage, agent: "edition-stage-runner", level: "warn", message: `custo por agente: ${message}` }, repoRootAbs);
  } catch {
    // medição nunca derruba a etapa
  }
}

/** #17246: consolida a captura do hook em `cost.json`. Nunca lança. */
function recordAgentCosts(
  capture: CostCapture,
  editionDir: string,
  aammdd: string,
  stage: number,
  onProgress: (m: string) => void,
  repoRootAbs: string,
): void {
  try {
    const { recorded, unmeasured } = finishCostCapture(capture, editionDir, aammdd, stage);
    if (unmeasured.length > 0) {
      warnCost(aammdd, stage, `stage ${stage}: dispatch sem números (${unmeasured.join(", ")})`, onProgress, repoRootAbs);
    }
    // Sem isto, um hook que parou de disparar passaria por medição completa
    // sempre que o modelo ainda gravasse à mão.
    if (recorded === 0 && unmeasured.length === 0 && (COSTED_STAGES as readonly number[]).includes(stage)) {
      warnCost(aammdd, stage, `stage ${stage}: o hook não capturou nenhum dispatch de agente`, onProgress, repoRootAbs);
    }
  } catch (e) {
    warnCost(aammdd, stage, `stage ${stage}: falha ao gravar cost.json — ${(e as Error).message}`, onProgress, repoRootAbs);
  }
}

/**
 * #17246: cobra `cost.json` das etapas já concluídas até onde este plano chega
 * (inclui as que rodaram antes, fora do runner). Nunca lança.
 */
function warnMissingAgentCosts(
  editionDir: string,
  aammdd: string,
  plan: ReadonlyArray<EditionStage>,
  assertSentinelFn: typeof assertSentinelImpl,
  onProgress: (m: string) => void,
  repoRootAbs: string,
): void {
  try {
    const last = Math.max(0, ...plan.map((p) => p.stage));
    const done = COSTED_STAGES.filter((s) => s <= last && assertSentinelFn(editionDir, s).ok);
    const message = missingCostWarning(editionDir, done);
    if (message) warnCost(aammdd, null, message, onProgress, repoRootAbs);
  } catch {
    // medição nunca derruba a etapa
  }
}

export interface RunEditionStagesOptions {
  aammdd: string;
  /** Diretório REAL da edição, já resolvido (flat legado OU nested). */
  editionDir: string;
  repoRootAbs: string;
  /** #9086: injetável pra teste de `dataAddDirArgs`. */
  realpathFn?: (p: string) => string;
  /**
   * Resolvedor do binário `claude` — FUNÇÃO, não string já resolvida.
   *
   * É chamado DENTRO do `try` de cada stage de propósito (#5549): resolver
   * fora faria uma falha de resolução (PATH mínimo sob systemd, `claude` não
   * instalado) virar exceção não-tratada no chamador, em vez de cair no mesmo
   * caminho de log de falha do resto — com a mensagem acionável que o #5549
   * construiu, no lugar de um `ENOENT` opaco.
   */
  resolveClaudeBin: () => string;
  /** Ambiente já saneado (sem as vars de auth de API, #5608). */
  env: NodeJS.ProcessEnv;
  /** Subconjunto de `STAGE_PLAN` a executar. */
  plan?: ReadonlyArray<EditionStage>;
  /**
   * #14930: plugins sincronizados da conta a desligar no spawn (default: lidos
   * de `~/.claude/plugins/synced/` + a lista conhecida). Injetável nos testes.
   */
  syncedPlugins?: readonly string[];
  /**
   * #6719: `true` quando a invocação ORIGINAL (não este spawn) tinha o
   * editor presente e supervisionando — isto é, a sessão-mãe NÃO recebeu
   * `--no-gates` do editor. Anexa `SESSION_SUPERVISED_FLAG` ao prompt do
   * Stage 1 (único stage cujo playbook lê `pre_gate` para § 0-replies).
   * Default `false` preserva o comportamento pré-existente do runner
   * agendado (desassistido, sem editor).
   */
  sessionSupervised?: boolean;
  /**
   * #14034: `true` = o Stage 4 do plano roda só o pré-gate
   * (`STAGE4_PREGATE_FLAG`, sem `--no-gates`) e a pós-condição é o marcador
   * de `stage4-pregate.ts`, não o sentinel do Stage 4. Default `false`
   * preserva o runner agendado (Stage 4 inteiro com `--no-gates`).
   */
  stage4PreGate?: boolean;
  /** #14034: injetável para teste. */
  checkPregateFn?: typeof checkStage4Pregate;
  /** #14034: `--session-id` do spawn do pré-gate (injetável para teste). */
  randomUuidFn?: () => string;
  /** #14034: leitura/release da trava órfã do pré-gate (injetáveis para teste). */
  readEditionLockFn?: typeof readEditionLock;
  releaseEditionLockFn?: (editionDir: string, sessionId: string) => void;
  /** #14034: quarentena do sentinel escrito pelo pré-gate (injetável para teste). */
  quarantineSentinelFn?: (editionDir: string) => string | null;
  execFn?: typeof execFileSync;
  /**
   * `assertSentinel`, NÃO `sentinelExists` (achados P0/P1 do review da PR #5753).
   *
   * A versão fraca só pergunta "o arquivo `.step-N-done.json` existe?".
   * `assertSentinel` também confere se os outputs que o sentinel declara
   * continuam em disco. A diferença morde nos dois sentidos:
   *
   *   - **pular**: um sentinel órfão — output apagado por edição manual, ou
   *     escrito à mão num debug — faria o stage inteiro ser pulado como
   *     "já pronto", e o pipeline seguiria para o gate de revisão sobre
   *     conteúdo ausente.
   *   - **confirmar**: ver abaixo, é o que fecha o buraco do `--max-turns`.
   */
  assertSentinelFn?: typeof assertSentinelImpl;
  /**
   * #18177: instante (epoch ms, mesma base de `nowMs`) em que quem chama mata o
   * processo. A repetição recebe como `timeout` o que resta menos
   * `RETRY_DEADLINE_MARGIN_MS`, e não acontece com menos de
   * `MIN_RETRY_BUDGET_MS`. A 1ª tentativa não é limitada. Default: sem prazo.
   */
  deadlineMs?: number;
  /** Callback de progresso — o chamador decide se imprime e como. */
  onProgress?: (message: string) => void;
  nowMs?: () => number;
}

/**
 * Guard de blast radius: nenhum plano passado a este módulo pode conter os
 * Stages 5/6.
 *
 * Existe porque `HEADLESS_FLAGS` auto-aprova gates. Enquanto o plano parar no
 * Stage 4 isso é inofensivo — nenhum canal é dispatchado. Um plano que
 * incluísse o Stage 5 transformaria a mesma flag num disparo de publicação
 * sem supervisão, e o invariante #1326 diz que o DEFAULT do Stage 5 sem
 * `--skip` é justamente "tudo automático". O erro seria silencioso: a edição
 * publicaria e o log dinha "ok". Por isso é exceção, não aviso.
 */
export function assertNoPublishStage(plan: ReadonlyArray<EditionStage>): void {
  const offending = plan.filter((p) => p.stage >= 5);
  if (offending.length > 0) {
    throw new Error(
      `edition-stage-runner: plano contém stage(s) de publicação/agendamento (${offending
        .map((p) => p.stage)
        .join(", ")}). ` +
        `Estes stages spawnariam com ${HEADLESS_FLAGS}, auto-aprovando o gate de publicação — ` +
        `o default do Stage 5 sem --skip é dispatchar todos os canais (#1326). Publicação exige ação explícita do editor.`,
    );
  }
}

/**
 * #9597 item 3: aviso do CLI que não é erro. `[claude-code:unrecognized_model]
 * claude-sonnet-5-5` apareceu no log do Stage 2 da 261005 (agent
 * `title-picker`) e foi lido como ID de modelo inválido — o ID está no mix
 * aprovado (`test/model-mix-no-sonnet-medium-8941.test.ts`). É o mesmo ruído
 * que `hermes/scripts/claude-delegate.sh` já filtra. No tail de falha ele
 * ocupa linhas que deveriam mostrar a causa real e induz diagnóstico errado.
 * #14930: o `deniedMcpServers` do `--settings` faz todo spawn avisar
 * "MCP servers blocked by enterprise policy", que induziria o diagnóstico
 * "política da organização" num stage que falhou por outra causa.
 */
const CLI_NOISE_LINE = /\[claude-code:unrecognized_model\]|not a model this version|MCP servers blocked by enterprise policy/;

export function isCliNoiseLine(line: string): boolean {
  return CLI_NOISE_LINE.test(line);
}

/** Últimas `FAILURE_TAIL_LINES` linhas com sinal, SEM tarja: não gravar. */
function failureSignal(raw: string): string {
  const nonEmpty = raw
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
  const signal = nonEmpty.filter((l) => !isCliNoiseLine(l));
  return (signal.length > 0 ? signal : nonEmpty)
    .slice(-FAILURE_TAIL_LINES)
    .join(" | ");
}

/** Assinatura de falha de autenticação na saída de um stage. */
export const AUTH_FAILURE_RE = /Failed to authenticate|OAuth (session|token)[^|]*expired|authentication_error|invalid[_ ]grant/i;

/**
 * Últimas `FAILURE_TAIL_LINES` linhas não-vazias, achatadas em uma linha.
 * Ruído conhecido do CLI (`isCliNoiseLine`) sai do tail — a menos que seja
 * tudo o que houve, caso em que fica (melhor que o placeholder "sem stdout").
 */
export function summarizeFailure(raw: string): string {
  // #17809: ponto único de tarja da saída crua (`response`, stderr, mensagem) que vai para o disco.
  const flattened = failureSignal(redactDenialSecrets(raw));
  // Um traço nu no resumo ("FALHOU exit=1 — ") é pior que verboso: o leitor
  // não sabe se não houve saída ou se ela se perdeu no caminho.
  return flattened === "" ? "(sem stdout/stderr/message capturados — checar o log do processo claude)" : flattened;
}

/**
 * Executa o plano, um `claude --print` por stage, parando no primeiro erro.
 *
 * Para no primeiro erro de propósito: sem o `break`, os stages seguintes
 * rodariam sobre o output ausente do que falhou, gerando artefatos parciais
 * em disco que parecem progresso legítimo na próxima retomada.
 */
export function runEditionStages(opts: RunEditionStagesOptions): RunEditionStagesResult {
  const {
    aammdd,
    editionDir,
    repoRootAbs,
    resolveClaudeBin,
    env,
    plan = STAGE_PLAN,
    sessionSupervised = false,
    stage4PreGate = false,
    checkPregateFn = checkStage4Pregate,
    randomUuidFn = randomUUID,
    readEditionLockFn = readEditionLock,
    execFn = execFileSync,
    assertSentinelFn = assertSentinelImpl,
    onProgress = () => {},
    nowMs = () => Date.now(),
    realpathFn = realpathSync,
    syncedPlugins = listSyncedPluginNames(),
    deadlineMs,
  } = opts;
  /** #18177: motivo para não repetir por falta de prazo, ou `null`. */
  const noRetryForDeadline = (): string | null => {
    if (deadlineMs === undefined) return null;
    const left = deadlineMs - nowMs();
    if (left >= MIN_RETRY_BUDGET_MS) return null;
    return (
      `sem repetição: restam ${Math.max(0, Math.floor(left / 60_000))} min até o prazo de quem chama ` +
      `(mínimo ${MIN_RETRY_BUDGET_MS / 60_000})`
    );
  };
  const addDirArgs = dataAddDirArgs(repoRootAbs, realpathFn);
  // #14930: corte do contexto fixo só neste spawn. Conectores claude.ai ficam
  // (o Stage 0 usa o Gmail); saem só os que o editor apontou e os plugins
  // sincronizados, que nenhum stage usa.
  const trimArgs = headlessTrimSettingsArgs({
    syncedPlugins,
    deniedConnectors: EDITION_DENIED_CONNECTORS,
    denyRules: UNATTENDED_STAGE_DENY,
    hooks: buildAgentCostHooks(repoRootAbs), // #17246
  });
  const editionDirNote = editionDirDirective(editionDir, repoRootAbs, realpathFn);

  assertNoPublishStage(plan);

  const outcomes: StageOutcome[] = [];
  let exitCode = 0;
  let failedStage: number | null = null;
  const dotenvWarnings: string[] = [];

  // #6088: snapshot do run-log antes/depois — só linhas NOVAS desta execução
  // geram aviso (um mcp_disconnect de ontem não é culpa deste laço).
  const runLogPath = resolveRunLogPath(repoRootAbs);
  const runLogBefore = readRunLogLines(runLogPath);

  for (const { stage, skill } of plan) {
    // Resumabilidade no nível do DRIVER: stage concluído nem chega a
    // spawnar, em vez de gastar uma sessão inteira só para o orquestrador
    // constatar que não há o que fazer.
    const preGate = stage4PreGate && stage === 4;
    if (preGate) {
      // #14034: gate já aprovado (sentinel do Stage 4) ou pré-gate já
      // concluído E usável para o conteúdo atual — nada a spawnar. Marcador
      // defasado (conteúdo mudou depois) re-spawna o pré-gate. #15555:
      // marcador BLOQUEADO também re-spawna — o editor resolveu o bloqueio e
      // reexecutou; pular ali deixava o resumo sem `usable: true`.
      const st = stage4PregateState(editionDir, assertSentinelFn, checkPregateFn);
      if (st.gateDone || st.pregateUsable) {
        onProgress(
          `SKIP stage 4 pré-gate (/${skill}) — ${st.gateDone ? "gate já aprovado (sentinela em disco)" : "pré-gate já concluído para o conteúdo atual"}`,
        );
        outcomes.push({ stage, skill, status: "skipped", exitCode: 0, durationMs: 0 });
        continue;
      }
      if (st.pregateDone && st.reason === "blocked") {
        onProgress(
          `Stage 4 pré-gate: marcador anterior BLOQUEADO (${st.blocking.join("; ") || "sem motivo registrado"}) — reexecutando §4a–§4c`,
        );
      }
    } else {
      const before = assertSentinelFn(editionDir, stage);
      if (before.ok) {
        onProgress(`SKIP stage ${stage} (/${skill}) — sentinela e outputs já em disco`);
        outcomes.push({ stage, skill, status: "skipped", exitCode: 0, durationMs: 0 });
        continue;
      }
    }

    // #6045: a diretiva anti-background vai NO PROMPT — é o único canal
    // garantido de alcançar a sub-sessão (o playbook do stage pode levar
    // o modelo a disparar task em background; a instrução explícita de
    // single-turn previne o sintoma na origem).
    // #6719: só o Stage 1 lê `pre_gate` (§ 0-replies) — anexar a flag aos
    // demais stages não teria efeito, mas manteria o escopo do achado restrito
    // ao que de fato precisa dela.
    // #9223 item 2: diretório real da edição no prompt (descoberta; o
    // `--add-dir` do #9086 cobre o acesso). #14034: Stage 4 em pré-gate troca
    // `--no-gates` por `--pre-gate-only` (ver `buildStagePrompt`).
    const prompt = buildStagePrompt({ stage, skill, aammdd, sessionSupervised, stage4PreGate, editionDirNote });
    onProgress(`Stage ${stage}: ${env[BACKEND_ENV] === "agy" ? "agy" : "claude"} -p '${prompt.slice(0, 80)}…'`);

    let stageOutcome: StageOutcome | null = null;
    const dotenvFailures: DotenvFailure[] = [];
    // #14034: ids de sessão dados aos spawns do pré-gate (1 por tentativa).
    const pregateSessionIds: string[] = [];
    // Repete o stage UMA vez antes de declarar falha quando a sub-sessão sai 0
    // sem sentinela (#18023) ou com a assinatura "despachei background e estou
    // esperando" (#6045, também no caminho de exceção). A resumabilidade por sentinela
    // torna o retry barato: trabalho já gravado em disco não é refeito pelo
    // orquestrador da skill.
    let retryReason = "";
    // #18177: arquivo com o fim da saída de alguma tentativa, citado na falha.
    let savedTail: string | null = null;
    for (let attempt = 1; attempt <= BACKGROUND_WAIT_MAX_ATTEMPTS; attempt++) {
      if (attempt > 1) {
        onProgress(`Stage ${stage}: retry (tentativa ${attempt}/${BACKGROUND_WAIT_MAX_ATTEMPTS}) — ${retryReason}`);
      }
      const startedAt = nowMs();
      // #18177: só a repetição é limitada ao que resta do prazo de quem chama.
      const retryTimeoutMs =
        attempt > 1 && deadlineMs !== undefined
          ? Math.max(1, Math.floor(deadlineMs - startedAt - RETRY_DEADLINE_MARGIN_MS))
          : undefined;
      // #18177: o `timeout` do `execFileSync` só encerra o filho direto; na
      // repetição do `claude` o supervisor encerra o grupo. O `agy` já faz isso.
      const stageExec =
        retryTimeoutMs !== undefined && env[BACKEND_ENV] !== "agy" ? execWithTreeKill(execFn) : execFn;
      const sessionIdArgs: string[] = [];
      if (preGate) {
        const id = randomUuidFn();
        pregateSessionIds.push(id);
        sessionIdArgs.push("--session-id", id);
      }
      const costCapture = startCostCapture(editionDir);
      const dotenvFile = startDotenvCapture();
      if (!dotenvFile) onProgress(`⚠ Stage ${stage}: sem arquivo temporário — falha de .env nos scripts não será reportada (#17769)`);
      try {
      // Capturado sempre (#5791), mesmo que o caminho feliz descarte a
      // variável logo abaixo sem nunca a incluir em `outcomes`. O ponto do
      // #5791 é exatamente este: no branch de sucesso-mas-sentinela-ausente
      // (ver a checagem de pós-condição abaixo), até agora não havia NENHUMA
      // visibilidade do que o processo filho realmente escreveu — achado ao
      // vivo 260821, Stage 1 saiu com exit 0 em 62s sem gravar nenhum output
      // (rodando o mesmo comando manualmente no shell, completou em ~13min).
      // `execFileSync` só devolve STDOUT no caminho de sucesso (stderr só é
      // populado em `err.stderr` quando o processo lança) — a captura aqui é
      // parcial por essa limitação da API, não por escolha; `stdio: "pipe"`
      // já custava o mesmo antes, o que muda é só usar ou não o buffer.
      const stdout = stageExec(
        resolveClaudeBin(),
        [
          "--print",
          "--permission-mode",
          "acceptEdits",
          "--max-turns",
          MAX_TURNS,
          "--output-format",
          // json, não text (#8560): o objeto único que `--output-format
          // json` devolve carrega `total_cost_usd`/`usage`/`modelUsage` —
          // usage REAL medido pelo próprio CLI, capturado logo abaixo por
          // `parseCliJsonUsage`. Ver `scripts/lib/cli-usage-json.ts` pro
          // porquê disto substituir a captura via transcript local
          // (`capture-stage-usage.ts`) para todo stage spawnado por este
          // laço: `--no-session-persistence` (linha abaixo) garante que
          // NENHUM transcript é escrito, então aquele caminho nunca teria
          // dado a capturar aqui, com ou sem `--session-id` explícito.
          "json",
          "--no-session-persistence",
          // #14501: acceptEdits não autoriza Skills no modo não interativo.
          // Escrita e revisão pré-gate exigem o processo completo do humanizador.
          ...(stage === 2 || preGate ? ["--allowedTools=Skill(humanizador)"] : []),
          ...sessionIdArgs,
          ...trimArgs,
          ...addDirArgs,
          // `--` antes do prompt posicional (#9579, mesma classe do #9577):
          // prompt começando com `-` não vira opção do CLI.
          "--",
          prompt,
        ],
        {
          windowsHide: true,
          cwd: repoRootAbs,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          ...(retryTimeoutMs !== undefined ? { timeout: retryTimeoutMs } : {}),
          // #16224: subagente em primeiro plano; vence valor herdado.
          // #16362: sem chaves de publicação no ambiente do modelo.
          env: {
            ...stageChildEnv(env),
            ...HEADLESS_SYNC_ENV,
            ...(costCapture.file ? { [AGENT_COST_CAPTURE_ENV]: costCapture.file } : {}),
            // Vazio anula um valor herdado quando não há arquivo desta tentativa.
            [DOTENV_FAILURE_FILE_ENV]: dotenvFile ?? "",
          },
        },
      );
      // O stdout do sucesso é DESCARTADO no caminho feliz, e é o ponto
      // central do #5744: devolvê-lo recriaria na sessão-mãe o contexto que
      // o laço evita. Só é reaproveitado (truncado) abaixo, quando a
      // pós-condição falha — e, desde o #8560, pra extrair usage/custo via
      // `parseCliJsonUsage` antes de ser descartado (nunca reaproveitado
      // como texto de resposta).

      // PÓS-CONDIÇÃO (achado P0 do review da PR #5753). Sair com código 0 não
      // prova que o stage fez o trabalho — prova só que o processo terminou
      // sem erro. O caso concreto que isso fecha: uma sessão que esgota
      // `--max-turns 120` no meio do stage pode muito bem sair 0, e o
      // comportamento do CLI aqui não é verificável a partir deste repo. Sem
      // esta checagem, o laço marcaria "ok", seguiria para o próximo stage, e
      // o editor chegaria ao gate de revisão sobre uma edição incompleta —
      // exatamente o pior desfecho possível deste mecanismo. A verificação é
      // barata e não depende de adivinhar a semântica de exit code do harness.
      let postDetail: string | null = null;
      let sentinelMissing = false;
      if (preGate) {
        // #18023 não se aplica aqui: o pré-gate não grava sentinela.
        // #14034: o pré-gate tem de deixar o marcador e NUNCA o sentinel do
        // Stage 4 (que só o `sim` do editor escreve, §4e).
        const st = stage4PregateState(editionDir, assertSentinelFn, checkPregateFn);
        if (st.gateDone) {
          postDetail = "o pré-gate escreveu o sentinel do Stage 4 (gate aprovado sem o editor) — conferir a edição antes da Etapa 5";
        } else if (!st.pregateDone) {
          postDetail = `marcador do pré-gate não foi escrito para o conteúdo atual (${st.reason})`;
        }
      } else {
        const after = assertSentinelFn(editionDir, stage);
        if (!after.ok) {
          sentinelMissing = after.reason === "sentinel_missing";
          postDetail =
            after.reason === "outputs_missing"
              ? `outputs declarados ausentes: ${after.missingOutputs.join(", ")}`
              : "sentinela não foi escrita";
        }
      }
      if (postDetail !== null) {
        const detail = postDetail;
        // #5791/#6045: instrumentação de observabilidade + detecção do
        // sintoma background-wait. Com o sintoma presente e retry restante,
        // NÃO declara falha ainda — repete o stage.
        const stdoutText = typeof stdout === "string" ? stdout : "";
        // #8560: `stdoutText` agora é `--output-format json` — extrai o
        // texto de resposta (`result`) antes de checar/resumir, senão os
        // dois passam a operar sobre o objeto JSON inteiro como se fosse
        // texto humano (substring ainda funciona, mas com ruído estrutural).
        const diagnosticText = resultTextOrRaw(stdoutText);
        // #9222/#9312: persiste num_turns/terminal_reason/custo da tentativa
        // ANTES do `continue` do retry — senão a tentativa 1 nem era gravada.
        recordStageRun(editionDir, aammdd, stage, stdoutText, onProgress, repoRootAbs);
        const tailFile = sentinelMissing ? saveMissingSentinelTail(editionDir, stage, attempt, diagnosticText) : null;
        if (tailFile) onProgress(`⚠ Stage ${stage}: saída 0 sem sentinela — fim da saída em ${tailFile}`);
        else if (sentinelMissing) onProgress(`⚠ Stage ${stage}: saída 0 sem sentinela — não consegui gravar o fim da saída`);
        if (sentinelMissing) {
          // Run-log: sem ele, um retry que dá certo não deixa rastro da reincidência.
          try {
            const message = `stage ${stage} saiu 0 sem sentinela (tentativa ${attempt})${tailFile ? ` — ${tailFile}` : ""}`;
            logEvent({ edition: aammdd, stage, agent: "edition-stage-runner", level: "warn", message }, repoRootAbs);
          } catch {
            // o aviso no progresso já saiu
          }
        }
        const backgroundWait = shouldRetryBackgroundWait(diagnosticText, stdoutText);
        // #18023: estouro de turnos também não repete aqui (mesmo teto, mesmo custo).
        const retryMissing = sentinelMissing && !hitMaxTurns(stdoutText);
        const wantsRetry = (retryMissing || backgroundWait) && attempt < BACKGROUND_WAIT_MAX_ATTEMPTS;
        const blocked = wantsRetry ? noRetryForDeadline() : null;
        if (blocked) onProgress(`⚠ Stage ${stage}: ${blocked}`);
        savedTail =
          tailFile ?? (blocked ? saveMissingSentinelTail(editionDir, stage, attempt, diagnosticText) : null) ?? savedTail;
        if (wantsRetry && !blocked) {
          retryReason = backgroundWait
            ? "saída anterior com sintoma background-wait (#6045)"
            : "saída anterior com código 0 sem sentinela (#18023)";
          continue;
        }
        const denials = summarizePermissionDenials(stdoutText);
        const deniedPolling = countDeniedPolling(stdoutText);
        const pollingPart =
          deniedPolling >= DENIED_POLLING_THRESHOLD
            ? ` | polling negado ×${deniedPolling} (#9223 — polling não faz o subagente terminar)`
            : "";
        const tail = summarizeFailure(diagnosticText);
        // #9597: motivo de término/turnos do envelope no próprio resumo.
        const runMeta = formatRunMetaLabel(stdoutText);
        exitCode = 1;
        failedStage = stage;
        stageOutcome = {
          stage,
          skill,
          status: "failed",
          exitCode: 1,
          durationMs: nowMs() - startedAt,
          authFailure: AUTH_FAILURE_RE.test(failureSignal(diagnosticText)),
          failureTail: `stage ${stage} saiu com código 0 mas não completou — ${detail}${runMeta ? ` | ${runMeta}` : ""}${denials ? ` | ${denials}` : ""}${pollingPart}${blocked ? ` | ${blocked}` : ""}${savedTail ? ` | fim da saída em ${savedTail}` : ""} | últimas linhas de stdout: ${tail}`,
        };
        break;
      }

      // #8560: captura usage/custo REAL direto do JSON de resposta do CLI
      // (ver `scripts/lib/cli-usage-json.ts`); #9222: + num_turns/
      // terminal_reason e falha de captura persistida. Fail-soft.
      recordStageRun(editionDir, aammdd, stage, typeof stdout === "string" ? stdout : "", onProgress, repoRootAbs);

      outcomes.push({ stage, skill, status: "ok", exitCode: 0, durationMs: nowMs() - startedAt });
      stageOutcome = null;
      break;
    } catch (e) {
      const err = e as { status?: number; stdout?: string; stderr?: string; message?: string };
      // #8560 (finding do review da PR #8563): `err.stdout` também é
      // `--output-format json` no caminho de exceção (exit != 0) — sem
      // `resultTextOrRaw`, o blob JSON inteiro entraria em `combined` como
      // se fosse texto humano, o mesmo problema que o branch de pós-condição
      // acima já corrige. `err.stderr`/`err.message` não são JSON (vêm do
      // shell/execFileSync), não passam por esta extração.
      const stdoutForDiagnostics = err.stdout ? resultTextOrRaw(err.stdout) : err.stdout;
      const combined = [stdoutForDiagnostics, err.stderr, err.message].filter(Boolean).join("\n");
      // #9222: exit != 0 (ex: error_max_turns) também carrega o envelope JSON
      // em err.stdout — persistir num_turns/terminal_reason/custo.
      if (typeof err.stdout === "string" && err.stdout) {
        recordStageRun(editionDir, aammdd, stage, err.stdout, onProgress, repoRootAbs);
      }
      // #6045: mesmo tratamento no caminho de exceção — retry único quando a
      // assinatura background-wait está presente.
      const wantsRetry =
        shouldRetryBackgroundWait(combined, typeof err.stdout === "string" ? err.stdout : undefined) &&
        attempt < BACKGROUND_WAIT_MAX_ATTEMPTS;
      const blocked = wantsRetry ? noRetryForDeadline() : null;
      if (wantsRetry && !blocked) {
        retryReason = "saída anterior com sintoma background-wait (#6045)";
        continue;
      }
      // #18177: repetição encerrada pelo `timeout` que o runner deu a ela.
      const timedOut = retryTimeoutMs !== undefined && (e as NodeJS.ErrnoException).code === "ETIMEDOUT";
      const deadlineNote = timedOut
        ? `repetição interrompida no prazo de quem chama (limite de ${Math.floor(retryTimeoutMs / 60_000)} min)`
        : blocked;
      if (deadlineNote) {
        onProgress(`⚠ Stage ${stage}: ${deadlineNote}`);
        savedTail = saveMissingSentinelTail(editionDir, stage, attempt, combined) ?? savedTail;
      }
      const deadlinePart = `${deadlineNote ? `${deadlineNote} | ` : ""}${savedTail ? `fim da saída em ${savedTail} | ` : ""}`;
      exitCode = err.status ?? 1;
      failedStage = stage;
      // #9597: idem caminho de sucesso-sem-sentinela — error_max_turns com
      // exit != 0 também nomeia o motivo no resumo.
      const runMeta = typeof err.stdout === "string" && err.stdout ? formatRunMetaLabel(err.stdout) : null;
      const denials = typeof err.stdout === "string" ? summarizePermissionDenials(err.stdout) : null;
      stageOutcome = {
        stage,
        skill,
        status: "failed",
        exitCode,
        durationMs: nowMs() - startedAt,
        authFailure: AUTH_FAILURE_RE.test(failureSignal(combined)),
        failureTail: `${deadlinePart}${runMeta ? `${runMeta} | ` : ""}${denials ? `${denials} | ` : ""}${summarizeFailure(combined)}`,
      };
      break;
    } finally {
      // Vale nos caminhos ok, falha e retry: o gasto aconteceu nos três.
      recordAgentCosts(costCapture, editionDir, aammdd, stage, onProgress, repoRootAbs);
      dotenvFailures.push(...finishDotenvCapture(dotenvFile));
    }
    }
    if (dotenvFailures.length > 0) {
      const message = formatDotenvWarning(stage, dotenvFailures);
      dotenvWarnings.push(message);
      // Um `try` por destino: o aviso nunca derruba a etapa nem impede o run-log.
      try {
        onProgress(`⚠ ${message}`);
      } catch {
        // segue para o run-log
      }
      try {
        logEvent({ edition: aammdd, stage, agent: "edition-stage-runner", level: "warn", message }, repoRootAbs);
      } catch {
        // o resumo final ainda leva o aviso
      }
    }
    if (preGate && (assertSentinelFn(editionDir, 4).ok || existsSync(join(editionDir, "_internal", ".step-4-done.json")))) {
      // #14034 (P1 do review da #14103): o pré-gate escreveu o sentinel do
      // Stage 4, em qualquer caminho (saída 0 ou exceção). Quarentena + exit
      // próprio: a sessão do editor para e reporta, nunca segue para o gate
      // como se ele já tivesse sido aprovado.
      const moved = (opts.quarantineSentinelFn ?? quarantinePregateSentinel)(editionDir);
      revertStage4StatusAfterRejectedPregate(editionDir, aammdd, onProgress);
      if (stageOutcome === null && outcomes.length > 0 && outcomes[outcomes.length - 1].stage === stage) outcomes.pop();
      exitCode = PREGATE_SENTINEL_REJECTED_EXIT;
      failedStage = stage;
      stageOutcome = {
        stage,
        skill,
        status: "failed",
        exitCode: PREGATE_SENTINEL_REJECTED_EXIT,
        durationMs: stageOutcome?.durationMs ?? 0,
        failureTail:
          `o pré-gate escreveu o sentinel do Stage 4 (gate aprovado sem o editor) — ` +
          (moved ? `movido para ${PREGATE_REJECTED_SENTINEL_REL}` : `NÃO consegui mover _internal/.step-4-done.json: mover à mão antes de reexecutar`) +
          `. PARAR e reportar ao editor; não seguir para o gate nem para a Etapa 5.`,
      };
    }
    if (preGate) {
      releaseOrphanPregateLock(editionDir, pregateSessionIds, {
        readLockFn: readEditionLockFn,
        releaseFn: opts.releaseEditionLockFn ?? defaultReleasePregateLock(repoRootAbs, env),
        onProgress,
      });
    }
    if (stageOutcome !== null) {
      outcomes.push(stageOutcome);
      break;
    }
  }

  warnMissingAgentCosts(editionDir, aammdd, plan, assertSentinelFn, onProgress, repoRootAbs);

  // #6088: servidores MCP que falharam por permissão nesta execução —
  // visibilidade, não bloqueio (fail-soft do playbook permanece).
  // Diff por CONTEÚDO (set), não por contagem de linhas: o elemento vazio
  // final do split("\n") desloca slice(by-length) em 1 e perde a última linha.
  const runLogAfter = readRunLogLines(runLogPath);
  const beforeSet = new Set(runLogBefore);
  const newLines = runLogAfter.filter((l) => !beforeSet.has(l));
  const mcpPermissionWarnings = collectMcpPermissionFailures(newLines);
  if (mcpPermissionWarnings.length > 0) {
    onProgress(
      `⚠ MCP sem permissão aprovável em sessão -p (#6088): ${mcpPermissionWarnings.join(", ")} — ` +
        `seções que dependem deles foram PULADAS pelo playbook, não indisponíveis.`,
    );
  }

  return { outcomes, exitCode, failedStage, mcpPermissionWarnings, dotenvWarnings };
}

/**
 * Resumo compacto para consumo humano ou de sessão. Deliberadamente curto —
 * é isto que a sessão do editor lê no lugar do stdout dos stages.
 */
export function formatStagesSummary(result: RunEditionStagesResult, aammdd: string): string {
  const lines = [`Edição ${aammdd} — ${result.outcomes.length} stage(s) processado(s)`];
  for (const o of result.outcomes) {
    const secs = (o.durationMs / 1000).toFixed(0);
    if (o.status === "skipped") lines.push(`  stage ${o.stage} /${o.skill}: SKIP (sentinela já presente)`);
    else if (o.status === "ok") lines.push(`  stage ${o.stage} /${o.skill}: OK (${secs}s)`);
    else lines.push(`  stage ${o.stage} /${o.skill}: FALHOU exit=${o.exitCode} (${secs}s) — ${o.failureTail ?? ""}`);
  }
  if (result.failedStage !== null) {
    lines.push(`Interrompido no stage ${result.failedStage}. Stages seguintes não rodaram.`);
  }
  // #6088: banner de MCP pulado por permissão — nunca muda o veredito dos
  // stages, mas NÃO pode ficar enterrado: é perda de dado real silenciosa.
  // `?? []` tolera resultados montados por código anterior à #6088.
  const mcpWarnings = result.mcpPermissionWarnings ?? [];
  if (mcpWarnings.length > 0) {
    lines.push(
      `⚠ ATENÇÃO (#6088): os seguintes MCPs falharam por permissão não-aprovável em sessão headless ` +
        `-p nesta execução: ${mcpWarnings.join(", ")}.`,
    );
    lines.push(
      `  Seções que dependem deles (ex: §0-replies via Gmail, inbox drain, Beehiiv sem fallback) foram PULADAS ` +
        `pelo playbook — isto é perda de função, não indisponibilidade transitória. ` +
        `Rodar as seções afetadas na sessão interativa (top-level), onde a aprovação de permissão é possível.`,
    );
  }
  for (const warning of result.dotenvWarnings ?? []) lines.push(`⚠ ATENÇÃO (#17769): ${warning}`);
  return lines.join("\n");
}
