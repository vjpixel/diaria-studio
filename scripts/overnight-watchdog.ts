#!/usr/bin/env npx tsx
/**
 * overnight-watchdog.ts (#2688)
 *
 * Watchdog EXTERNO para rodadas overnight. Detecta stall por tempo,
 * independente do coordenador (event-driven — não cobre silêncio total).
 *
 * Detecta rodada ativa:
 *   data/overnight/{AAMMDD}/plan.json existe E report.md ausente.
 *
 * Mede "última atividade" como max(mtime plan.json, último evento run-log
 * com agent:"overnight" para a edição desta rodada, heartbeat da sessão
 * coordenadora no session-registry — #12676, casada pelo `session_id` do
 * plan.json).
 *
 * Stall = "última atividade" > `OVERNIGHT_STALL_THRESHOLD_MIN` (45 min desde
 * 17/08/2026, #5568 — antes 60) atrás. O número vive em
 * `scripts/lib/overnight-stall-threshold.ts`, junto do rationale do piso.
 *
 * Ação em caso de stall:
 *   (a) Append em stall_events no plan.json (dedup por janela de `max(limiar/2,
 *       15 min)` — 22,5 min com o limiar atual de 45; era 30 min quando o
 *       limiar era 60, #5568)
 *   (b) Emite evento no run-log via scripts/log-event.ts
 *   (c) Renderiza halt banner via scripts/render-halt-banner.ts, com
 *       `--no-push` (#7215): esse script também notifica por e-mail, e sem a
 *       flag o mesmo stall gerava DOIS e-mails ao editor — "[diar.ia.br
 *       overnight] STALL detectado" (passo (d) aqui) e "[diar.ia.br]
 *       Pipeline parou — overnight — rodada {AAMMDD}" (de lá), com o mesmo
 *       motivo e a mesma ação. Fica o daqui, por ser mais específico (kind
 *       no assunto, `Fonte:` da última atividade) e por ser `await`-ado
 *       neste processo — o de lá roda dentro do `execFileSync` abaixo, com
 *       `WATCHDOG_IO_TIMEOUT_MS` (10s) de teto, o mesmo teto do envio em si,
 *       então podia ser morto no meio do envio. `render-halt-banner.ts`
 *       segue notificando normalmente pros demais callers (orchestrator,
 *       mcp-guard, stages 0/1/3), que não passam a flag.
 *   (d) Push por e-mail (#5341 — via `scripts/lib/push-notify.ts`, reusa a
 *       credencial OAuth do Gmail). É o único e-mail do stall.
 *   (e) Escalada (#11276): com `UNRESUMED_STALL_ESCALATION_COUNT` stalls
 *       seguidos sem `resumed_at`, 1 alerta `urgente` por rodada — o de (d)
 *       é `acao`, que sob `email_policy: "urgent_only"` não vira e-mail.
 *       `resumed_at` é derivado pelo próprio watchdog a cada stall novo
 *       (`markLastStallResumed`, #11433): atividade real depois do stall
 *       anterior marca esse stall como retomado.
 *
 * OOM da sessão (#16803): com rodada ativa, cada passada lê o journal do
 * usuário e avisa na hora um OOM em `tmux-spawn-*`, sem esperar o limiar de
 * stall (`checkSessionOom`). Só avisa: nunca reinicia a sessão.
 *
 * #2958: a task Task Scheduler roda com `ExecutionTimeLimit` de 5 min
 * (`setup-watchdog-schedule.ps1`) — se estourado, o Task Scheduler força o
 * término e grava `Last Result: 267014` (0x41306 SCHED_S_TASK_TERMINATED),
 * exatamente o sintoma reportado no incidente 260704 (task presente e
 * habilitada, mas a execução não completa). Este módulo tinha DOIS pontos de
 * I/O sem timeout que podiam bloquear indefinidamente e nunca devolver o
 * controle ao processo: os `execFileSync` para `render-halt-banner.ts`/
 * `log-event.ts` (default do Node = sem timeout) e o `fetch` do alerta
 * push (sem `AbortSignal` na época; #5341 migrou pro Gmail, com timeout
 * explícito via `withTimeout`). Qualquer hang em um
 * desses (rede lenta, ou um dos scripts filhos travando em I/O) fazia o
 * watchdog inteiro ficar pendurado até o Task Scheduler matá-lo aos 5 min —
 * causa raiz plausível do 267014. Fix: timeout explícito nos dois pontos —
 * se estourar, a chamada lança, o `catch` já existente trata como falha
 * suave, e o processo SEGUE e SAI normalmente em vez de travar (diagnóstico
 * ao vivo em 260706: task saudável, `Last Result: 0` — o sintoma não
 * reproduziu nesta checagem pontual, mas os dois hangs sem timeout eram bugs
 * reais e válidos de corrigir preventivamente independente da causa exata do
 * incidente histórico). De quebra, um terceiro bug adjacente encontrado ao
 * escrever o teste de regressão: `main()` rodava incondicionalmente ao
 * IMPORTAR o módulo (sem guard de CLI) — `test/overnight-watchdog.test.ts`
 * importa as funções puras exportadas aqui e, como efeito colateral,
 * disparava a lógica real do watchdog contra o `data/overnight/` de verdade
 * a cada `npm test`. Fix: mesmo guard de CLI já usado em
 * `scripts/lib/check-watchdog-armed.ts`.
 *
 * #3353: este módulo tinha o MESMO bug de leitura truncada que o #3264
 * corrigiu em `readPlanFromDir` (scripts/overnight-statusline.ts) — mas num
 * SEGUNDO leitor independente do mesmo `plan.json`, que nunca foi atualizado.
 * O `JSON.parse(readFileSync(...))` cru aqui tratava "arquivo ausente" e
 * "arquivo existe mas foi lido no meio de uma escrita não-atômica (JSON
 * truncado)" de forma idêntica: ambos caíam no mesmo `catch` e retornavam de
 * `main()` ANTES de gravar `stall_events`, emitir o evento no run-log,
 * renderizar o halt banner ou disparar o alerta push — a notificação de
 * stall inteira era pulada silenciosamente (só stderr, sem `process.exit(1)`,
 * sem crash reportável no Task Scheduler). Pior: este mesmo módulo grava
 * `plan.json` de volta (bloco STALL abaixo) via `writeFileSync` cru — ele
 * podia ser a própria ORIGEM da janela de truncamento que afeta a leitura
 * seguinte (sua ou a de `overnight-statusline.ts`). Fix (2 partes): (a) a
 * leitura agora delega para `readPlanFromDir` (retry síncrono imediato
 * quando o arquivo existe mas o parse falha — mesma função já usada e
 * testada pela statusline, evita duas implementações divergentes do mesmo
 * retry); (b) a escrita agora usa `writeFileAtomic`
 * (scripts/lib/atomic-write.ts — write-to-temp + fsync + rename atômico),
 * eliminando esta fonte de truncamento.
 *
 * Flags:
 *   --dry-run          Apenas diagnóstico; sem writes nem alertas.
 *   --threshold <min>  Override do limiar (default: OVERNIGHT_STALL_THRESHOLD_MIN
 *                      ou a env OVERNIGHT_WATCHDOG_STALL_MIN).
 *
 * GUARD DE PUBLICAÇÃO: este script é só observabilidade/alerta.
 * NUNCA toca Beehiiv/LinkedIn/Facebook/Brevo, PRs, nem merge.
 *
 * #5293 item 3 introduziu suporte a DOIS kinds na mesma invocação —
 * `data/overnight/{AAMMDD}/` e `data/continuo/{AAMMDD}/`. **#5390
 * (15/08/2026) voltou `WATCHED_KINDS` a vigiar só `"overnight"`** — o wake
 * ocioso de `/diaria-continuo` passou de 20-30min pra 4h, e não existe
 * limiar de stall abaixo de 4h que não dispare em toda janela ociosa
 * saudável dessa skill (ver `WATCHED_KINDS` mais abaixo pro rationale
 * completo). O maquinário multi-kind (`WatchableKind`, o ramo
 * `kind === "continuo"` de `findActiveRun` — que por desenho nunca escreve
 * `report.md`, "ativa" ali é só "existe plan.json" no diretório mais
 * recente —, `hasHealthyIdleSession`/`HEALTHY_IDLE_PHASES`) continua no
 * arquivo, só não é mais exercitado em produção: uma sessão contínua
 * parada de propósito (aguardando resposta do editor, ou pausada pelo
 * guard de colisão com a edição diária) sinalizava isso via
 * `hasHealthyIdleSession` pra este watchdog nunca disparar alerta nela —
 * mecanismo preservado, caso o kind volte a ser vigiado no futuro.
 *
 * Deve ser agendado externamente (systemd timer, Task Scheduler, cron) para
 * rodar a cada 10 min (cadência atual em produção). Ver docs/overnight-watchdog-setup.md.
 */

import {
  existsSync,
  readFileSync,
  readdirSync,
} from "node:fs";
import { hostname as osHostname } from "node:os";
import {
  oomEventKey,
  parseTmuxOomEvents,
  readUserJournalSince,
  type JournalRead,
  type TmuxOomEvent,
} from "./lib/tmux-oom-journal.ts";
import { writeFileAtomic } from "./lib/atomic-write.ts";
import { recoverPlanFromSafeBackupWithWarning } from "./lib/plan-safe-backup.ts";
import { resolve, join } from "node:path";
import { execFileSync } from "node:child_process";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { resolveRunLogPath } from "./lib/run-log.ts";
import { mtimeMs } from "./lib/mtime.ts";
import { applyCliAction, type CliSpec, isMainModule } from "./lib/cli-args.ts";
import { writePlanJsonAtomic } from "./lib/plan-local-shadow.ts";
import { listActiveSessions, type SessionRecord } from "./lib/session-registry.ts";
import { readPhase as readOvernightSessionMarkerPhase } from "./overnight-session-marker.ts";
import { readPlanFromDir, type PlanFileReaders } from "./overnight-statusline.ts";
import { PUSH_IO_TIMEOUT_MS } from "./lib/push-notify.ts";
import { notifyEditor, notifyEditorResultReachedEditor, type NotifyEditorDeps } from "./lib/editor-notify.ts";
import {
  ALARM_LABEL,
  defaultAlarmGhRun,
  extractAlarmFingerprintForCheck,
  type GhRunFn,
} from "./lib/alarm-issues.ts";
import {
  CI_WAIT_TIMEOUT_MIN,
  OVERNIGHT_STALL_THRESHOLD_MIN,
} from "./lib/overnight-stall-threshold.ts";
import { readRunLogText, runLogExists } from "./lib/run-log-segments.ts";

// ---------------------------------------------------------------------------
// Pure / injectable helpers (exported for tests — #633)
// ---------------------------------------------------------------------------

export interface StallEvent {
  at: string;
  reason: string;
  resumed_at: string | null;
}

export interface PlanJson {
  started_at: string;
  stall_events: StallEvent[];
  /**
   * #7960 — `true` depois que o alerta de STALL desta rodada de fato
   * CHEGOU ao editor (e-mail entregue, ou suprimido deliberadamente pela
   * política `email_policy`). Distinto de `stall_events`, que é um
   * marcador de RATE-LIMIT (gravado antes da tentativa, ver a nota no
   * passo (a) de `runWatchdogForKind`), nunca de entrega.
   *
   * Ausente em plan.json de rodada anterior a este campo — tratado como
   * `false`, então o 1º alerta pós-upgrade ainda notifica (fail-safe na
   * direção de avisar, nunca de silenciar).
   */
  stall_alert_delivered?: boolean;
  /**
   * #11276 — `true` depois que a ESCALADA "stall sem retomada" desta rodada
   * chegou ao editor. Mesma disciplina de `stall_alert_delivered`: gravado só
   * depois da entrega; ausente = `false`.
   */
  stall_escalated?: boolean;
  [key: string]: unknown;
}

/**
 * #11276: quantos `stall_events` consecutivos sem `resumed_at` disparam a
 * escalada. Com o dedup de 22,5 min, 3 eventos ≈ 45 min + 2×22,5 = ~1,5h de
 * sessão parada depois do 1º alarme.
 */
export const UNRESUMED_STALL_ESCALATION_COUNT = 3;

/** Pure: stalls consecutivos no FIM da lista sem `resumed_at`. */
export function countTrailingUnresumedStalls(stallEvents: StallEvent[] | undefined): number {
  const events = stallEvents ?? [];
  let n = 0;
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]?.resumed_at) break;
    n++;
  }
  return n;
}

/**
 * Pure (#11433): deriva `resumed_at` mecanicamente. Se a última atividade da
 * rodada (`lastActivityMs`, já sem as escritas do próprio watchdog — #5520,
 * #11339) é POSTERIOR ao `at` do último stall ainda aberto, a sessão voltou
 * depois dele: o evento ganha `resumed_at` = instante dessa atividade.
 *
 * Antes daqui nenhum código gravava `resumed_at` (o watchdog sempre anexa
 * `null`, e o único "escritor" era prosa no SKILL.md pedindo ao coordenador
 * que gravasse ao retomar), então três stalls com atividade real entre eles
 * contavam como "stall contínuo sem retomada" e disparavam a escalada
 * `urgente` do #11276 numa rodada que se recuperou a cada vez.
 *
 * Só o ÚLTIMO evento é marcado: a escalada é avaliada a cada stall novo, então
 * uma sequência contígua anterior já foi julgada quando aconteceu; marcar o
 * último basta para quebrar a contagem final. Retorna a MESMA referência
 * quando nada muda (o chamador não precisa gravar nada além do que já grava).
 */
export function markLastStallResumed(
  stallEvents: StallEvent[] | undefined,
  lastActivityMs: number,
): StallEvent[] {
  const events = stallEvents ?? [];
  const last = events[events.length - 1];
  if (!last || last.resumed_at) return events;
  const atMs = new Date(last.at).getTime();
  if (isNaN(atMs) || !(lastActivityMs > atMs)) return events;
  return [...events.slice(0, -1), { ...last, resumed_at: new Date(lastActivityMs).toISOString() }];
}

/**
 * Pure (#11276): escalar quando a rodada acumulou
 * `UNRESUMED_STALL_ESCALATION_COUNT` stalls seguidos sem retomada e a escalada
 * ainda não chegou ao editor. Motivo: o alerta normal é `acao`, e sob
 * `email_policy: "urgent_only"` (o default) `acao` nunca vira e-mail, só
 * issue reusada — na rodada 261027b foram 9 stalls em ~4,5h, todos sem
 * `resumed_at`, e nada chegou ao editor. A escalada é `urgente`, com
 * fingerprint próprio (issue nova → e-mail mesmo sob `urgent_only`).
 */
export function shouldEscalateUnresumedStalls(
  stallEvents: StallEvent[] | undefined,
  alreadyEscalated: boolean,
  minCount: number = UNRESUMED_STALL_ESCALATION_COUNT,
): boolean {
  if (alreadyEscalated) return false;
  return countTrailingUnresumedStalls(stallEvents) >= minCount;
}

/**
 * Pure: detecta se houve stall dado os timestamps.
 * Injetar `nowMs` para testes determinísticos (sem depender de Date.now()).
 */
export function detectStall(
  lastActivityMs: number,
  nowMs: number,
  thresholdMin: number = OVERNIGHT_STALL_THRESHOLD_MIN,
): boolean {
  return nowMs - lastActivityMs >= thresholdMin * 60_000;
}

/**
 * Pure: dado mtime do plan.json e o último timestamp do run-log, retorna
 * a fonte-de-verdade canônica de "última atividade" (max de ambos).
 * null = fonte indisponível; trata como 0 (mais antigo possível).
 */
export function computeLastActivity(
  planMtimeMs: number | null,
  runLogLastTs: number | null,
): { ts: number; source: string } {
  const planMs = planMtimeMs ?? 0;
  const logMs = runLogLastTs ?? 0;

  if (planMs === 0 && logMs === 0) {
    return { ts: 0, source: "nenhuma" };
  }
  if (planMs >= logMs) {
    return { ts: planMs, source: "plan.json mtime" };
  }
  return { ts: logMs, source: "run-log" };
}

/** Campos do registro de sessão que o watchdog lê (#12676). */
export type SessionHeartbeatSource = Pick<SessionRecord, "kind" | "sessionId" | "lastHeartbeat" | "active_worktrees">;

/**
 * #12676 — heartbeat da sessão coordenadora DESTA rodada no session-registry.
 *
 * O `.claude/hooks/session-beacon.mjs` grava `lastHeartbeat` a cada chamada de
 * ferramenta do COORDENADOR (subagente em worktree vinculado não emite beacon,
 * ver `isLinkedWorktree` no hook). Na rodada 261110c o
 * coordenador passou 50 min sem gravar `plan.json` nem run-log, esperando CI e
 * 10 subagentes de uma onda, e o watchdog abriu um STALL P1 (#12644) com o
 * heartbeat vivo e as ondas seguindo até o fim.
 *
 * Só conta a sessão cujo `sessionId` é o `session_id` gravado no `plan.json`:
 * o registro mora em `data/` (sincronizado entre máquinas) e outra rodada viva
 * do mesmo kind, em outra máquina, não pode mascarar o stall desta. Plano sem
 * `session_id` (legado) → `null`, comportamento anterior.
 */
export function sessionHeartbeatActivity(
  sessions: readonly SessionHeartbeatSource[],
  kind: WatchableKind,
  planSessionId: unknown,
): { ts: number; activeWorktrees: number } | null {
  if (typeof planSessionId !== "string" || planSessionId.length === 0) return null;
  let best: { ts: number; activeWorktrees: number } | null = null;
  for (const s of sessions) {
    if (s.kind !== kind || s.sessionId !== planSessionId) continue;
    const ts = Date.parse(s.lastHeartbeat ?? "");
    if (isNaN(ts) || ts <= 0) continue;
    if (best === null || ts > best.ts) best = { ts, activeWorktrees: s.active_worktrees ?? 0 };
  }
  return best;
}

/** Pure: `max(atividade de arquivo, heartbeat)` — o heartbeat só vence se for mais recente. */
export function withSessionHeartbeat(
  activity: { ts: number; source: string },
  heartbeat: { ts: number; activeWorktrees: number } | null,
): { ts: number; source: string } {
  if (heartbeat === null || heartbeat.ts <= activity.ts) return activity;
  const wt = heartbeat.activeWorktrees > 0 ? `, ${heartbeat.activeWorktrees} worktree(s) em voo` : "";
  return { ts: heartbeat.ts, source: `session-registry heartbeat${wt}` };
}

/**
 * Diretórios de rodada reconhecidos por `findActiveRun` (#5520).
 *
 * `AAMMDD` com sufixo opcional de letra: a 2ª rodada de um mesmo dia é
 * `260816b`, a 3ª `260816c`, e assim por diante. O padrão anterior
 * (`/^\d{6}$/`) só casava a PRIMEIRA rodada do dia — e como rodada com sufixo
 * virou o caso dominante (16/08/2026 teve 6 rodadas, 5 delas sufixadas), o
 * watchdog não enxergava nenhuma rodada real: sobravam só diretórios antigos
 * de 6 dígitos puros que morreram sem escrever `report.md`, e o mais recente
 * deles (`260707`, de 7 de julho) era eleito "ativo" indefinidamente.
 *
 * A ordenação lexicográfica de `sort()` continua correta com o sufixo:
 * `260816` < `260816b` < `260816f`, e `260816f` < `260817`.
 */
export const RUN_DIR_PATTERN = /^\d{6}[a-z]?$/;

/**
 * Idade máxima de atividade real antes de uma rodada deixar de contar como
 * "ativa" (#5520).
 *
 * `findActiveRun` elege como ativa a rodada mais recente com `plan.json` e sem
 * `report.md` — mas uma rodada que morreu sem escrever o relatório (crash,
 * sessão morta por fora) casa esse critério PARA SEMPRE. Sem expiração, assim
 * que a rodada legítima do dia termina e escreve `report.md`, o scan cai de
 * volta na carcaça mais recente e recomeça a alarmar. Foi exatamente o que
 * manteve `260707` como "rodada ativa" por 5 semanas.
 *
 * 24h é folgado de propósito: uma rodada overnight real jamais fica um dia
 * inteiro sem NENHUM evento no run-log e sem tocar `plan.json` — se ficou, ou
 * está morta, ou o stall já foi reportado muitas vezes e o alerta perdeu
 * utilidade.
 */
export const ABANDONED_RUN_MAX_AGE_MS = 24 * 60 * 60_000;

/**
 * Tolerância para reconhecer o mtime de `plan.json` como escrita do PRÓPRIO
 * watchdog (#5520).
 *
 * O bloco STALL grava `stall_events` de volta no `plan.json` — o que refresca
 * o mtime que `computeLastActivity` lê como "última atividade" na execução
 * seguinte. Numa rodada sem atividade genuína, o watchdog vira a única fonte
 * de "atividade" da rodada que ele mesmo vigia: `elapsed_min` nunca cresce,
 * nunca converge, e o alarme se repete a cada ciclo indefinidamente.
 *
 * A escrita acontece a milissegundos do `stall_event.at` registrado, então 2
 * min cobre folgadamente qualquer lentidão de FS. Uma escrita GENUÍNA do
 * coordenador dentro dessa janela seria mascarada, mas só até o próximo tick
 * (10 min depois — cadência fixa do timer systemd), quando o mtime já não casa
 * com nenhum `stall_event`. Numa rodada que nunca mais tem escrita genuína pra
 * corrigir isso, o piso de `resolveRunActivity` (`plan.started_at`) assume.
 */
export const SELF_WRITE_TOLERANCE_MS = 2 * 60_000;

/**
 * Pure: o mtime de `plan.json` veio de uma escrita do próprio watchdog?
 *
 * Compara contra os `stall_events` que ele mesmo gravou — cada um carrega o
 * instante exato (`at`) em que a escrita ocorreu.
 */
export function isSelfInflictedPlanMtime(
  planMtimeMs: number | null,
  stallEvents: StallEvent[] | undefined,
  toleranceMs: number = SELF_WRITE_TOLERANCE_MS,
): boolean {
  if (planMtimeMs === null) return false;
  if (!stallEvents || stallEvents.length === 0) return false;

  return stallEvents.some((ev) => {
    const at = new Date(ev.at).getTime();
    if (isNaN(at)) return false;
    return Math.abs(planMtimeMs - at) <= toleranceMs;
  });
}

/**
 * Pure: verifica se já existe uma entrada de stall não-resolvida recente
 * (dentro da janela de dedup) para evitar spam de entradas repetidas.
 */
export function isDeduped(
  stallEvents: StallEvent[],
  dedupWindowMs: number,
  nowMs: number,
): boolean {
  if (!stallEvents || stallEvents.length === 0) return false;
  const last = stallEvents[stallEvents.length - 1];
  // Se o último stall já foi retomado, não é duplicata
  if (last.resumed_at) return false;
  const lastStallMs = new Date(last.at).getTime();
  return nowMs - lastStallMs < dedupWindowMs;
}

/**
 * Lê plan.json no branch de tratamento de stall de `main()`, delegando pra
 * `readPlanFromDir` (scripts/overnight-statusline.ts) em vez de um
 * `JSON.parse(readFileSync(...))` cru (#3353 — mesmo bug de leitura truncada
 * que o #3264 corrigiu no OUTRO leitor do mesmo arquivo).
 *
 * `readPlanFromDir` já cobre a distinção entre "arquivo genuinamente
 * ausente" (null imediato, sem retry) e "arquivo existe mas o parse falhou"
 * (1 retry síncrono imediato — cobre a janela sub-ms de uma escrita
 * não-atômica concorrente). Reusar essa função (em vez de reimplementar o
 * mesmo retry aqui) evita duas versões divergentes da mesma lógica.
 *
 * `readers` é injetável (mesmo padrão de `PlanFileReaders` da statusline)
 * pra permitir testes determinísticos de JSON truncado sem depender de
 * timing real de I/O concorrente — ver test/overnight-watchdog.test.ts.
 *
 * Retorna `PlanJson | null`; o cast é seguro porque `Plan` (statusline) e
 * `PlanJson` (watchdog) são ambos supersets abertos (`[key: string]:
 * unknown`) do mesmo documento em disco — só os campos obrigatórios
 * declarados em cada interface diferem (uso local de cada consumidor).
 */
export function readPlanForStallHandling(
  planPath: string,
  readers?: PlanFileReaders,
): PlanJson | null {
  const plan = readPlanFromDir(planPath, readers);
  return plan === null ? null : (plan as unknown as PlanJson);
}

// ---------------------------------------------------------------------------
// I/O helpers
// ---------------------------------------------------------------------------

/** Kinds de rodada que este watchdog sabe vigiar (#5293 item 3 — antes só "overnight"). */
export type WatchableKind = "overnight" | "continuo";

/**
 * Varre `data/{kind}/` e retorna a rodada ativa mais recente.
 *
 * Semântica de "ativa" difere por kind:
 *   - `overnight`: diretório com `plan.json` mas SEM `report.md` — `report.md`
 *     é o marcador de fim de rodada (a rodada encerra e escreve o relatório).
 *   - `continuo` (#5293): a skill **nunca** escreve `report.md` — por desenho,
 *     ela não termina (ver `.claude/skills/diaria-continuo/SKILL.md`, "Loop
 *     invariável"). "Ativa" aqui é simplesmente "existe `plan.json`" no
 *     diretório `{AAMMDD}` mais recente — a rotação diária de
 *     `scripts/lib/continuo-plan-rotation.ts` (item 5) garante que o mais
 *     recente lexicograficamente é sempre o dia corrente da sessão viva (ou
 *     o último dia antes de a sessão ter sido morta externamente — mesmo
 *     "risco" que `overnight` já aceita pra uma rodada crashada sem
 *     `report.md`: o watchdog trata como ativa até expirar por outro motivo,
 *     ex: fila de issues genuinamente parada, que É o cenário que o stall
 *     detection existe pra pegar).
 */
export function findActiveRun(
  rootDir: string,
  kind: WatchableKind = "overnight",
  opts: {
    /** Instante de referência para a expiração (injetável em teste). */
    nowMs?: number;
    /** Idade máxima de atividade real — ver `ABANDONED_RUN_MAX_AGE_MS`. */
    maxAgeMs?: number;
    /**
     * Resolve a última atividade REAL de uma rodada candidata. Injetável em
     * teste; em produção é `resolveRunActivity` (mtime de `plan.json` sem as
     * escritas do próprio watchdog + run-log sem os eventos próprios).
     */
    lastActivityOf?: (aammdd: string, planPath: string) => { ts: number; source: string };
  } = {},
): {
  aammdd: string;
  planPath: string;
  reportPath: string;
} | null {
  const kindDir = join(rootDir, "data", kind);
  if (!existsSync(kindDir)) return null;

  const {
    nowMs = Date.now(),
    maxAgeMs = ABANDONED_RUN_MAX_AGE_MS,
    lastActivityOf = (aammdd, planPath) => resolveRunActivity(rootDir, kind, aammdd, planPath),
  } = opts;

  let entries: string[];
  try {
    entries = readdirSync(kindDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && RUN_DIR_PATTERN.test(d.name))
      .map((d) => d.name)
      .sort(); // lexicographic = cronológico para YYMMDD[a-z]
  } catch {
    return null;
  }

  // Mais recente primeiro
  for (let i = entries.length - 1; i >= 0; i--) {
    const aammdd = entries[i];
    const dir = join(kindDir, aammdd);
    const planPath = join(dir, "plan.json");
    const reportPath = join(dir, "report.md");

    // #10579: rodada overnight em voo (sem report.md) cujo plan.json virou
    // cópia de conflito do OneDrive ficaria invisível ao watchdog — restaura
    // antes do critério estrutural. O mtime do backup é preservado, então uma
    // carcaça restaurada continua expirando pelo `maxAgeMs` abaixo.
    if (kind === "overnight" && !existsSync(planPath) && !existsSync(reportPath)) {
      recoverPlanFromSafeBackupWithWarning(planPath);
    }
    const isActive = kind === "continuo" ? existsSync(planPath) : existsSync(planPath) && !existsSync(reportPath);
    if (!isActive) continue;

    // #5520: rodada que casa o critério estrutural mas está sem atividade real
    // há mais de `maxAgeMs` é carcaça, não rodada ativa — segue procurando.
    // `ts === 0` (atividade desconhecida) NÃO expira: esse caso já tem
    // tratamento próprio a jusante (`skip_unknown_activity`).
    const { ts } = lastActivityOf(aammdd, planPath);
    if (ts > 0 && nowMs - ts > maxAgeMs) {
      console.log(
        `[watchdog] Rodada ${aammdd} (${kind}) sem atividade há ` +
          `${Math.round((nowMs - ts) / 3_600_000)}h — tratada como abandonada, não vigiada.`,
      );
      continue;
    }

    return { aammdd, planPath, reportPath };
  }
  return null;
}

/**
 * Última atividade REAL de uma rodada — `max(mtime de plan.json, último evento
 * do run-log)`, descontando em ambas as vias as escritas do próprio watchdog
 * (#5520).
 *
 * Fonte única para os dois consumidores que precisam desse número: a
 * expiração de rodada abandonada em `findActiveRun` e o diagnóstico de stall
 * em `runWatchdogForKind`. Antes do #5520 só o segundo existia, e computava o
 * mtime cru — o que fazia o watchdog contar as próprias escritas de
 * `stall_events` como atividade da rodada que ele vigia.
 */
export function resolveRunActivity(
  rootDir: string,
  kind: WatchableKind,
  aammdd: string,
  planPath: string,
  /** #12676 — leitor do session-registry (injetável em teste). */
  listSessions: (rootDir: string, nowMs: number) => readonly SessionHeartbeatSource[] = listActiveSessions,
): { ts: number; source: string } {
  const rawPlanMtime = mtimeMs(planPath);
  const plan = readPlanForStallHandling(planPath);

  // O desconto de escrita própria depende de conhecer os `stall_events`. Sem o
  // plano legível, `isSelfInflictedPlanMtime` devolve `false` e o mtime CRU
  // volta a valer — o que reabre exatamente o bug do #5520 (a escrita do
  // watchdog contando como atividade da rodada) de forma invisível. Raro
  // (#3353 tornou a escrita atômica), mas silencioso demais pra passar batido.
  if (plan === null && existsSync(planPath)) {
    process.stderr.write(
      `[watchdog] Aviso: ${planPath} ilegível — desconto de escrita própria NÃO aplicado neste ciclo.\n`,
    );
  }

  const planMtime = isSelfInflictedPlanMtime(rawPlanMtime, plan?.stall_events)
    ? null
    : rawPlanMtime;

  const fileActivity = computeLastActivity(planMtime, getLastRunLogActivity(rootDir, aammdd, kind));
  // #12676: o heartbeat da sessão coordenadora (session-registry) também é
  // atividade da rodada — esperando CI e uma onda de subagentes, ela passa
  // 45+ min sem gravar plan.json nem run-log, mas o beacon segue vivo.
  const sessionHeartbeat = sessionHeartbeatActivity(listSessions(rootDir, Date.now()), kind, plan?.session_id);
  // #13744: o heartbeat `ci_wait_running` do `wait-pr-checks.sh` só conta
  // até `CI_WAIT_SESSION_GRACE_MS` depois do último beacon da sessão — o
  // helper em background sobrevive à morte do coordenador.
  const activity = withCiWaitHelperHeartbeat(
    withSessionHeartbeat(fileActivity, sessionHeartbeat),
    getLastCiWaitHelperActivity(rootDir, aammdd, kind, ciWaitHelperCap(sessionHeartbeat)),
  );
  if (activity.ts > 0) return activity;

  // #5520 (achado do review): quando as DUAS fontes são descontadas por serem
  // escrita própria, a atividade colapsa em `ts: 0` — que
  // `diagnoseWatchdogActivity` trata como `skip_unknown_activity` (só loga) e
  // que a expiração acima isenta de propósito. Numa rodada genuinamente morta
  // isso é auto-perpetuante: depois do PRIMEIRO alarme legítimo, o único
  // toque em `plan.json`/run-log passa a ser o do próprio watchdog, então todo
  // ciclo seguinte recai em `ts: 0` — a rodada nunca mais alarma E nunca
  // expira. Seria o bug do #5520 de novo, invertido: em vez de falso "sem
  // stall" pra sempre, um alarme verdadeiro seguido de silêncio pra sempre.
  //
  // `started_at` é o piso certo porque o watchdog NUNCA o escreve: é gravado
  // uma vez pelo coordenador ao abrir a rodada. Com ele, uma rodada morta
  // segue alarmando (com o dedup normal) e cruza `ABANDONED_RUN_MAX_AGE_MS`
  // no prazo, sendo aposentada como carcaça em vez de ficar num limbo mudo.
  const startedAt = typeof plan?.started_at === "string" ? new Date(plan.started_at).getTime() : NaN;
  if (!isNaN(startedAt) && startedAt > 0) {
    return { ts: startedAt, source: "plan.started_at (fontes descontadas)" };
  }

  return activity;
}

/**
 * Pure: o evento do run-log foi emitido pelo PRÓPRIO watchdog? (#5520)
 *
 * `emitRunLogEvent` grava `stall_detected` com `agent: kind` e
 * `edition: aammdd` — exatamente os campos que `getLastRunLogActivity` usa
 * pra reconhecer atividade da rodada. Numa rodada sem atividade genuína, o
 * alarme anterior do watchdog vira a "última atividade" do alarme seguinte,
 * fechando o mesmo loop descrito em `SELF_WRITE_TOLERANCE_MS` pela via do
 * run-log em vez do `plan.json`.
 *
 * O discriminador é `details.source` (`"overnight-watchdog"` /
 * `"continuo-watchdog"`), gravado por `emitRunLogEvent` — e não o
 * `message: "stall_detected"` sozinho, porque o COORDENADOR também emite
 * `stall_detected` (ex: subagente travado, #2768) e esse é sinal legítimo de
 * que a rodada está viva.
 *
 * #11339: o filtro vale para QUALQUER mensagem com esse `source`, não só
 * `stall_detected`. Antes ele exigia as duas coisas, e o
 * `watchdog_source_broken` (#7910, também emitido por `emitRunLogEvent` com a
 * `edition` da rodada) passava como atividade: a 261025, morta desde 25/10,
 * renovava a "última atividade" a cada aviso desses e nunca cruzava
 * `ABANDONED_RUN_MAX_AGE_MS`, seguindo a alarmar stall dois dias depois.
 */
export function isOwnWatchdogEvent(
  event: { message?: string; details?: { source?: string } | null },
  kind: WatchableKind,
): boolean {
  return event.details?.source === `${kind}-watchdog`;
}

/**
 * #13744 — `details.source` do heartbeat `ci_wait_running` que o próprio
 * `scripts/lib/wait-pr-checks.sh` grava (#13725). O helper roda em background
 * e SOBREVIVE à morte do coordenador: com um check rodando, seguiria gravando
 * a cada 15 min até o teto (7200s) e o STALL abriria em ~2h45 em vez de 45
 * min. Por isso esse evento não entra em `getLastRunLogActivity`; só conta
 * via `getLastCiWaitHelperActivity`, limitado pelo beacon da sessão.
 */
export const CI_WAIT_HELPER_SOURCE = "wait-pr-checks";

/**
 * #13744 — quanto o heartbeat do helper pode passar do último beacon da sessão
 * coordenadora (#12676) e ainda contar como atividade. 20 min = o fallback
 * wake de toda espera de CI (≤1200s, #11276/#2945): coordenador vivo esperando
 * CI faz ao menos uma chamada de ferramenta (beacon) nesse intervalo. Com o
 * coordenador morto, o STALL abre no máximo em limiar + 20 min.
 */
export const CI_WAIT_SESSION_GRACE_MS = 20 * 60_000;

/** Pure: o evento é o heartbeat do `wait-pr-checks.sh`? (#13744) */
export function isCiWaitHelperEvent(event: { details?: { source?: string } | null }): boolean {
  return event.details?.source === CI_WAIT_HELPER_SOURCE;
}

/**
 * Pure: até que instante o heartbeat do helper ainda conta (#13744). Sem
 * beacon da sessão desta rodada (`null` — plano legado sem `session_id`,
 * sessão fora do registry) o helper não conta nunca: não há como saber se o
 * coordenador está vivo.
 */
export function ciWaitHelperCap(sessionHeartbeat: { ts: number } | null): number | null {
  if (sessionHeartbeat === null) return null;
  return sessionHeartbeat.ts + CI_WAIT_SESSION_GRACE_MS;
}

/** Pure: `max(atividade, heartbeat do helper)` — o helper só vence se for mais recente. */
export function withCiWaitHelperHeartbeat(
  activity: { ts: number; source: string },
  helperTs: number | null,
): { ts: number; source: string } {
  if (helperTs === null || helperTs <= activity.ts) return activity;
  return { ts: helperTs, source: "wait-pr-checks ci_wait_running (sessão viva)" };
}

type RunLogScanEvent = {
  agent?: string;
  edition?: string;
  timestamp?: string;
  message?: string;
  details?: { source?: string } | null;
};

/** Último timestamp do run-log da edição/agente cujo evento passa em `accept`. */
function scanRunLogLastTs(
  rootDir: string,
  aammdd: string,
  agent: WatchableKind,
  accept: (event: RunLogScanEvent, ts: number) => boolean,
): number | null {
  const logPath = resolveRunLogPath(rootDir);
  if (!runLogExists(logPath)) return null;

  let content: string;
  try {
    content = readRunLogText(logPath);
  } catch {
    return null;
  }

  let lastTs: number | null = null;
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const event = JSON.parse(trimmed) as RunLogScanEvent;
      if (
        event.agent === agent &&
        event.edition === aammdd &&
        event.timestamp
      ) {
        const ts = new Date(event.timestamp).getTime();
        if (!isNaN(ts) && accept(event, ts) && (lastTs === null || ts > lastTs)) {
          lastTs = ts;
        }
      }
    } catch {
      // linha malformada — ignorar
    }
  }
  return lastTs;
}

/**
 * Extrai o timestamp mais recente do run-log para a edição/agente dado
 * (`agent`, default `"overnight"` — #5293 item 3 generaliza pra `"continuo"`).
 *
 * #5520: eventos emitidos pelo próprio watchdog são ignorados — ver
 * `isOwnWatchdogEvent`. #13744: o heartbeat do `wait-pr-checks.sh` também —
 * ver `getLastCiWaitHelperActivity`.
 */
export function getLastRunLogActivity(
  rootDir: string,
  aammdd: string,
  agent: WatchableKind = "overnight",
): number | null {
  return scanRunLogLastTs(
    rootDir,
    aammdd,
    agent,
    (event) => !isOwnWatchdogEvent(event, agent) && !isCiWaitHelperEvent(event),
  );
}

/**
 * #13744 — último heartbeat `ci_wait_running` do `wait-pr-checks.sh` para a
 * edição/agente, considerando só os gravados até `capTs` (ver
 * `ciWaitHelperCap`). `capTs === null` → `null`.
 */
export function getLastCiWaitHelperActivity(
  rootDir: string,
  aammdd: string,
  agent: WatchableKind,
  capTs: number | null,
): number | null {
  if (capTs === null) return null;
  return scanRunLogLastTs(rootDir, aammdd, agent, (event, ts) => isCiWaitHelperEvent(event) && ts <= capTs);
}

/**
 * Fases de `session-registry.ts` (`heartbeat --phase X`) que o watchdog trata
 * como "parada de propósito" — não stall (#5293 item 3).
 *
 *   - `"aguardando-resposta"`: `/diaria-continuo` parada no passo 4/6 do loop
 *     ("Loop invariável", `.claude/skills/diaria-continuo/SKILL.md`) —
 *     `AskUserQuestion` bloqueante pendente, ou dormindo entre re-varreduras
 *     sem resposta ainda.
 *   - `"pausado-edicao"`: `/diaria-continuo` pausada pelo guard de colisão
 *     com `Diaria-Edicao-Diaria` (ver "Item 4" no SKILL.md) — diferente do
 *     overnight, que ENCERRA a rodada nesse guard (`preempted_by:
 *     "edicao_editorial"`), a sessão contínua só PAUSA e retoma depois.
 *
 * `/diaria-overnight` nunca grava nenhuma destas fases (Regra 1: zero
 * `AskUserQuestion` pós-briefing, e o guard de colisão editorial dele
 * ENCERRA a rodada em vez de pausar) — a checagem abaixo roda pros dois
 * kinds por uniformidade, mas só tem efeito prático em `continuo`.
 */
export const HEALTHY_IDLE_PHASES = ["aguardando-resposta", "pausado-edicao"] as const;

/**
 * `true` se existe, em `session-registry.ts`, uma sessão ATIVA (não-stale —
 * mesma janela de 24h de `listActiveSessions`) do `kind` dado com `phase`
 * num dos `HEALTHY_IDLE_PHASES`. Fail-soft: `session-registry.ts` ausente ou
 * corrompido nunca lança aqui — `listActiveSessions` já é fail-soft por
 * contrato (array vazio em qualquer falha de leitura), então esta função só
 * precisa filtrar, nunca precisa de try/catch próprio.
 */
export function hasHealthyIdleSession(rootDir: string, kind: WatchableKind, nowMs: number): boolean {
  return listActiveSessions(rootDir, nowMs).some(
    (s) => s.kind === kind && s.phase !== undefined && (HEALTHY_IDLE_PHASES as readonly string[]).includes(s.phase),
  );
}

/**
 * #8174: `true` quando o coordenador `overnight` está no BRIEFING da Fase 0
 * (`data/overnight/.active-session-{hostname}*.json` → `phase: "briefing"`;
 * com várias rodadas na máquina, agregado por `readPhase` — #9347)
 * — bloqueado esperando a resposta do `AskUserQuestion` único do briefing,
 * um estado que **não tem teto de tempo** (a SKILL.md documenta: "o briefing
 * pressupõe editor presente... se ele sair no meio, a pergunta fica pendente
 * até ele voltar"). Sem esta checagem, o watchdog não distingue essa espera
 * legítima de "morreu no meio do loop autônomo" — achado ao vivo na rodada
 * 260916: ~8h30 de espera do editor produziram 17 `stall_detected` falsos
 * antes dele responder.
 *
 * Só se aplica a `kind === "overnight"` — `continuo` não tem essa fase
 * (`HEALTHY_IDLE_PHASES` acima já cobre as fases dela via
 * `session-registry.ts`, um mecanismo diferente). `readOvernightSessionMarkerPhase`
 * já é fail-soft (marker ausente/corrompido → `null`), então esta função
 * nunca precisa de try/catch próprio.
 *
 * **Escopo aceito conscientemente (achado do fleet review desta PR, #8174):**
 * `phase: "briefing"` cobre a Fase 0 INTEIRA (passos 1-8 da SKILL — sync,
 * varredura, classificação, o `AskUserQuestion` em si quando existe, e
 * confirmação final) — não só a janela em que o `AskUserQuestion` está de
 * fato pendente. Como a maioria das rodadas não tem nenhuma issue
 * `precisa-resposta` (#2640/#7493: 20 rodadas seguidas sem uma, o caso
 * comum), a maior parte do tempo em `phase: "briefing"` NEM chega a chamar
 * `AskUserQuestion` — é só a Fase 0 rodando suas etapas normais (git, `gh`,
 * classificação de issues), que deveriam levar segundos a poucos minutos,
 * não horas. Um hang genuíno nesses passos (rede lenta, `gh` travado) fica
 * mascarado até o phase virar `"autonomous"` (fim da Fase 0), em vez de
 * disparar em 45min como aconteceria em qualquer outro ponto da rodada.
 *
 * Decisão: aceitar esse escopo mais amplo em vez de introduzir uma 3ª fase
 * granular (`"awaiting-editor"`, só ao redor do `AskUserQuestion` em si) —
 * o caso que motivou esta issue (espera real de horas) é bem mais provável
 * e mais custoso (17 alarmes falsos numa única rodada) do que um hang nos
 * passos 1-8, que historicamente nunca foi observado. Reavaliar se essa
 * suposição mudar (um hang real na Fase 0 passando despercebido por >45min
 * seria o sinal de que vale o custo de instrumentar a fase granular).
 */
export function isOvernightAwaitingBriefingResponse(rootDir: string, kind: WatchableKind): boolean {
  return kind === "overnight" && readOvernightSessionMarkerPhase(rootDir) === "briefing";
}

/**
 * Checagem de plausibilidade (#7910): um `elapsed_min` cru pode ser um
 * artefato de FONTE quebrada (ex: pós-compactação de contexto, a
 * coordenadora "esquece" de chamar `log-event.ts --agent overnight` — ver
 * o relato completo na issue), não um stall genuíno. Merge de PR é o sinal
 * mais barato e inequívoco de trabalho real acontecendo: nenhum merge
 * acontece sem uma sessão viva rodando `gh pr merge` (guard #5716 — só a
 * coordenadora consegue). Se algum PR foi mergeado DEPOIS de `sinceMs` (a
 * "última atividade" que o watchdog mediu pela fonte run-log/plan.json), o
 * gap não é silêncio real.
 *
 * Pure: recebe os timestamps já resolvidos (não faz I/O) — o I/O fica em
 * `fetchRecentMergeActivity` abaixo, fail-soft por padrão.
 */
export function hasMergeActivitySince(
  mergedAtIsoTimestamps: readonly string[],
  sinceMs: number,
): boolean {
  return mergedAtIsoTimestamps.some((iso) => {
    const t = new Date(iso).getTime();
    return !isNaN(t) && t > sinceMs;
  });
}

/**
 * Busca PRs mergeados recentemente via `gh pr list --state merged` e aplica
 * `hasMergeActivitySince` contra `sinceMs`. Fail-soft TOTAL (#7910): `gh`
 * indisponível, rate-limited, ou timeout nunca lança — retorna `false`
 * (mesmo comportamento de antes desta checagem existir, ou seja, reporta o
 * stall cru como sempre reportou). O objetivo é reduzir falso-positivo
 * quando o sinal está disponível, nunca introduzir um novo modo de falha.
 *
 * `--limit 30` sozinho basta porque `gh pr list --state merged` devolve
 * mais-recente-primeiro por padrão (confirmado ao vivo) — se esse default
 * mudar, a checagem passaria a examinar os 30 merges MAIS ANTIGOS em vez
 * dos mais recentes, reintroduzindo o falso-positivo em silêncio.
 */
export async function fetchRecentMergeActivity(
  rootDir: string,
  sinceMs: number,
): Promise<boolean> {
  try {
    const out = execFileSync(
      "gh",
      ["pr", "list", "--state", "merged", "--json", "mergedAt", "--limit", "30"],
      { cwd: rootDir, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], timeout: WATCHDOG_IO_TIMEOUT_MS },
    );
    const parsed = JSON.parse(out) as Array<{ mergedAt: string }>;
    return hasMergeActivitySince(
      parsed.map((p) => p.mergedAt).filter((v): v is string => typeof v === "string"),
      sinceMs,
    );
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Alert channels
// ---------------------------------------------------------------------------

// #3564/#5341: a implementação de request/timeout foi extraída pra
// scripts/lib/push-notify.ts (reusada agora também pelo Studio UI — gate
// pendente/halt banner). `WATCHDOG_IO_TIMEOUT_MS` fica de pé como alias
// local só pra não quebrar `test/overnight-watchdog.test.ts` (#633 —
// regressão de import) e qualquer outro consumidor externo que já dependa
// dele; a lógica em si não é mais duplicada aqui.
export const WATCHDOG_IO_TIMEOUT_MS = PUSH_IO_TIMEOUT_MS;

/**
 * #7960 (item 5 da #7957) — o alerta de STALL passou a atravessar o portão
 * `notifyEditor` (`severity: "acao"`) em vez de chamar `sendPushNotification`
 * direto: abre/reusa **1 issue por rodada** (o `fingerprint` é
 * `{kind}:{aammdd}`, constante dentro da rodada) em vez de só mandar um
 * e-mail que se repete a cada stall detectado.
 *
 * ─── Por que `alreadyDeliveredThisRound`, e não `legacyResendIntent` fixo ──
 *
 * O objetivo do item 5 é "1 e-mail por rodada em vez de recorrente", o que
 * pede `legacyResendIntent: "dedupe-new-occurrences-only"` (issue
 * `"reused"` não re-emite e-mail). Mas fixar esse intent conflaria duas
 * coisas diferentes, e o review desta PR pegou a diferença: **`issue.action`
 * descreve o que aconteceu com a ISSUE, nunca se o E-MAIL chegou.** Se o
 * e-mail da 1ª detecção falhar de verdade (rede, quota, credencial
 * expirada), toda detecção seguinte da mesma rodada veria `"reused"` e
 * NUNCA mais tentaria e-mail — o canal ficaria mudo justamente na rodada
 * que travou, que é o pior momento possível pra perder o aviso.
 *
 * Então quem decide é a ENTREGA, não a issue: enquanto o alerta desta
 * rodada não chegou ao editor, o intent é `"resend-every-run"` (cada
 * detecção tenta de novo); depois que chegou, passa a
 * `"dedupe-new-occurrences-only"` e a rodada fica com 1 e-mail só, como o
 * item 5 quer. O flag vive em `plan.stall_alert_delivered` e é gravado
 * pelo caller DEPOIS desta função retornar — mesma disciplina de
 * `shouldPersistAlarmedState` nos outros remetentes desta fatia ("nada
 * chegou ao editor → o estado não persiste").
 *
 * Retorna `true` quando o alerta de fato chegou — e-mail entregue, OU
 * suprimido de propósito pela política (`urgent_only` nunca e-mailia
 * `"acao"`: ali a ISSUE é o canal, e ela existe). `false` só em falha de
 * infra real (gh falhou, ou push falhou).
 *
 * A dedup por JANELA que já existia (`isDeduped` sobre `plan.stall_events`)
 * continua intocada e roda ANTES disto — camadas independentes: uma corta
 * re-detecções próximas no tempo, a outra decide o e-mail.
 *
 * O halt banner no terminal (passo (c) de `runWatchdogForKind`) e o evento
 * no run-log (passo (b)) NÃO mudaram — o canal síncrono do #738 segue
 * exatamente como era.
 */
/**
 * #11276: escalada "stall sem retomada" — `urgente`, fingerprint próprio
 * (`{kind}:{aammdd}:sem-retomada`), 1 por rodada. Ver
 * `shouldEscalateUnresumedStalls`. Retorna `true` quando chegou ao editor.
 */
export async function sendUnresumedStallEscalation(
  rootDir: string,
  kind: WatchableKind,
  aammdd: string,
  unresumedCount: number,
  elapsedMin: number,
  notifyDeps: NotifyEditorDeps = {},
): Promise<boolean> {
  const result = await notifyEditor(
    {
      check: "overnight-watchdog-stall-sem-retomada",
      fingerprint: `${kind}:${aammdd}:sem-retomada`,
      severity: "urgente",
      subject: `[diar.ia.br ${kind}] sessão parada sem retomar — rodada ${aammdd}`,
      body: [
        `Rodada ${aammdd}: ${unresumedCount} alarmes de stall seguidos sem retomada (${elapsedMin} min sem atividade).`,
        `Nenhum wake/notificação trouxe a sessão de volta. Mande uma mensagem na sessão ${kind} para retomá-la, ou encerre a rodada.`,
      ].join("\n"),
      labels: ["bug"],
      priority: "P1",
      family: "estado",
      legacyResendIntent: "dedupe-new-occurrences-only",
    },
    { cwd: rootDir, rootDir, ...notifyDeps },
  );
  if (result.issue?.action === "failed") {
    process.stderr.write(`[watchdog] Issue de escalada não criada/reusada: ${result.issue.error}\n`);
  }
  if (result.emailError) {
    process.stderr.write(`[watchdog] E-mail de escalada falhou: ${result.emailError}\n`);
  }
  return notifyEditorResultReachedEditor(result);
}

export async function sendStallAlert(
  rootDir: string,
  kind: WatchableKind,
  aammdd: string,
  subject: string,
  body: string,
  alreadyDeliveredThisRound = false,
  notifyDeps: NotifyEditorDeps = {},
): Promise<boolean> {
  const result = await notifyEditor(
    {
      check: "overnight-watchdog-stall",
      fingerprint: `${kind}:${aammdd}`,
      severity: "acao",
      subject,
      body,
      labels: ["bug"],
      priority: "P1",
      family: "estado",
      legacyResendIntent: alreadyDeliveredThisRound ? "dedupe-new-occurrences-only" : "resend-every-run",
    },
    { cwd: rootDir, rootDir, ...notifyDeps },
  );
  if (result.issue?.action === "failed") {
    process.stderr.write(`[watchdog] Issue de stall não criada/reusada: ${result.issue.error}\n`);
  }
  if (result.emailError) {
    process.stderr.write(`[watchdog] Notificação push falhou: ${result.emailError}\n`);
  }
  // `notifyEditorResultReachedEditor` trata supressão DELIBERADA pela
  // política como "chegou" (sob `urgent_only` a issue É o canal de `acao`)
  // e falha de infra como "não chegou" — ver a docstring dele.
  return notifyEditorResultReachedEditor(result);
}

/**
 * #11502: checks cujas issues de alarme pertencem a UMA rodada (fingerprint
 * `{kind}:{rodada}` e `{kind}:{rodada}:sem-retomada`, ver `sendStallAlert` e
 * `sendUnresumedStallEscalation`).
 */
export const STALL_ALARM_CHECKS = [
  "overnight-watchdog-stall",
  "overnight-watchdog-stall-sem-retomada",
  // #16803: estado de uma rodada; o OOM em si é `evento` e não entra.
  "overnight-watchdog-oom-journal",
] as const;

export interface StallAlarmClosure {
  issueNumber: number;
  check: string;
  fingerprint: string;
  /** Rodada do fingerprint (`AAMMDD[a-z]`). */
  round: string;
}

/**
 * Pure (#11502): issues ABERTAS de alarme de stall deste `kind` cuja rodada
 * não é mais a vigiada (`activeRound`; `null` = nenhuma rodada ativa). Rodada
 * que não é a ativa de `findActiveRun` terminou (`report.md`), foi superada
 * por uma mais nova ou foi abandonada (sem atividade há mais de
 * `ABANDONED_RUN_MAX_AGE_MS`) — nos três casos o watchdog não a avalia mais,
 * então a issue dela nunca receberia outro sinal e ficava órfã (#11063,
 * #11272, fechadas à mão em 28/10/2026). Fingerprint de outro `kind`, sem
 * marcador destes checks ou com rodada ilegível fica de fora (não é desta
 * vigia). A issue da rodada ATIVA nunca entra: um stall dela ainda pode
 * estar em curso.
 */
export function planStallAlarmClosures(
  issues: readonly { number: number; body?: string | null }[],
  kind: WatchableKind,
  activeRound: string | null,
): StallAlarmClosure[] {
  const out: StallAlarmClosure[] = [];
  for (const issue of issues) {
    for (const check of STALL_ALARM_CHECKS) {
      const fingerprint = extractAlarmFingerprintForCheck(issue.body ?? "", check);
      if (fingerprint === null || !fingerprint.startsWith(`${kind}:`)) continue;
      const round = fingerprint.slice(kind.length + 1).replace(/:(sem-retomada|oom-journal)$/, "");
      if (!RUN_DIR_PATTERN.test(round) || round === activeRound) continue;
      out.push({ issueNumber: issue.number, check, fingerprint, round });
      break;
    }
  }
  return out;
}

export interface CloseEndedRunStallAlarmsResult {
  /** `false` quando a listagem via `gh` falhou — nada foi avaliado. */
  listed: boolean;
  closed: number[];
  failed: number[];
}

/**
 * #11502: fecha as issues de alarme de stall de rodadas que o watchdog não
 * vigia mais (`planStallAlarmClosures`). Uma listagem `gh` por execução,
 * fail-soft TOTAL — falha de listagem ou de fechamento nunca lança, volta no
 * resultado e a próxima execução tenta de novo. `--reason "not planned"`,
 * mesmo critério de `closeAlarmIssue` (#6798): é o alarme deixando de valer,
 * não uma correção.
 */
export function closeEndedRunStallAlarms(
  rootDir: string,
  kind: WatchableKind,
  activeRound: string | null,
  run: GhRunFn = defaultAlarmGhRun,
): CloseEndedRunStallAlarmsResult {
  const res = run(
    ["issue", "list", "--label", ALARM_LABEL, "--state", "open", "--json", "number,body", "--limit", "200"],
    rootDir,
  );
  if (res.status !== 0) return { listed: false, closed: [], failed: [] };
  let issues: { number: number; body?: string | null }[];
  try {
    issues = JSON.parse(res.stdout) as { number: number; body?: string | null }[];
    if (!Array.isArray(issues)) return { listed: false, closed: [], failed: [] };
  } catch {
    return { listed: false, closed: [], failed: [] };
  }
  const closed: number[] = [];
  const failed: number[] = [];
  for (const c of planStallAlarmClosures(issues, kind, activeRound)) {
    const comment =
      `Fechada automaticamente pelo watchdog (#11502): a rodada ${c.round} (${kind}) não é mais a vigiada ` +
      `(${activeRound === null ? "nenhuma rodada ativa" : `rodada ativa: ${activeRound}`}) — terminou, foi ` +
      "superada por uma mais nova ou foi abandonada, então este alarme não recebe mais sinal.";
    const closeRes = run(["issue", "close", String(c.issueNumber), "--comment", comment, "--reason", "not planned"], rootDir);
    (closeRes.status === 0 ? closed : failed).push(c.issueNumber);
  }
  return { listed: true, closed, failed };
}

/**
 * Argumentos passados a `scripts/render-halt-banner.ts` no stall. Pure e
 * exportada pra `test/overnight-watchdog.test.ts` conseguir alimentar o
 * parser real do banner com esta saída e provar que `--no-push` chega lá
 * como flag (#7215) — sem isso, o teste só conseguiria afirmar que a string
 * está no array, e um reposicionamento que a transformasse no VALOR da flag
 * anterior passaria despercebido, ressuscitando o segundo e-mail.
 *
 * `--no-push` (#7215): o watchdog já manda o próprio e-mail de stall no
 * passo (d); sem esta flag, o banner mandava um segundo e-mail sobre o mesmo
 * evento. Vai por último de propósito — no fim do argv, `parseCliArgs` a lê
 * como flag booleana. Ver o doc-comment de `render-halt-banner.ts`.
 */
export function buildHaltBannerArgs(
  kind: WatchableKind,
  aammdd: string,
  elapsedMin: number,
  thresholdMin: number,
): string[] {
  return [
    "--stage",
    `${kind} — rodada ${aammdd}`,
    "--reason",
    `stall detectado pelo watchdog externo: ${elapsedMin} min sem atividade (limiar ${thresholdMin} min)`,
    "--action",
    `verifique a sessão ${kind} no terminal; responda 'retry' pra retomar ou 'abort' pra encerrar`,
    "--no-push",
  ];
}

function renderHaltBanner(
  rootDir: string,
  kind: WatchableKind,
  aammdd: string,
  elapsedMin: number,
  thresholdMin: number,
): void {
  const haltScript = resolve(rootDir, "scripts", "render-halt-banner.ts");
  if (!existsSync(haltScript)) {
    process.stdout.write(
      `\n=== ${kind.toUpperCase()} WATCHDOG: STALL DETECTADO ===\n` +
        `Rodada ${aammdd} sem atividade há ${elapsedMin} min (limiar: ${thresholdMin} min).\n` +
        `Verifique a sessão ${kind} e responda 'retry' pra retomar ou 'abort' pra encerrar.\n` +
        `=========================================\n`,
    );
    return;
  }

  runHaltBanner(
    rootDir,
    haltScript,
    buildHaltBannerArgs(kind, aammdd, elapsedMin, thresholdMin),
    `[watchdog] STALL: rodada ${aammdd}, ${elapsedMin} min sem atividade.\n`,
  );
}

/** Roda o `render-halt-banner.ts`; `fallback` sai se ele falhar. */
function runHaltBanner(rootDir: string, haltScript: string, args: string[], fallback: string): void {
  try {
    // #11488: node direto, sem `npx` — no Windows `npx` sem shell dá ENOENT.
    const out = execFileSync(process.execPath, ["--import", "tsx", haltScript, ...args], {
      cwd: rootDir,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: WATCHDOG_IO_TIMEOUT_MS,
    });
    process.stdout.write(out);
  } catch (e: unknown) {
    // Se render-halt-banner falhou, mostra fallback inline
    const err = e as { stdout?: string };
    process.stdout.write(err.stdout ?? fallback);
  }
}

function emitRunLogEvent(
  rootDir: string,
  kind: WatchableKind,
  aammdd: string,
  // #7910: "stall_detected", "watchdog_source_broken" (checagem de
  // plausibilidade achou merge recente; não é stall real) ou "oom_detected".
  message: string,
  details: Record<string, unknown>,
): void {
  const logScript = resolve(rootDir, "scripts", "log-event.ts");
  if (!existsSync(logScript)) return;

  try {
    // #11488: node direto, sem `npx` — no Windows `npx` sem shell dá ENOENT.
    execFileSync(
      process.execPath,
      [
        "--import",
        "tsx",
        logScript,
        "--edition",
        aammdd,
        "--agent",
        kind,
        "--level",
        "warn",
        "--message",
        message,
        "--details",
        JSON.stringify({ source: `${kind}-watchdog`, ...details }),
      ],
      { cwd: rootDir, stdio: "pipe", timeout: WATCHDOG_IO_TIMEOUT_MS },
    );
  } catch {
    process.stderr.write("[watchdog] Aviso: falha ao emitir evento no run-log.\n");
  }
}

// ---------------------------------------------------------------------------
// OOM da sessão no tmux (#16803)
// ---------------------------------------------------------------------------

/** Folga relida a cada passada; a dedup por evento absorve a repetição. */
const OOM_SCAN_OVERLAP_MS = 2 * 60_000;

/** Estado da varredura, um por máquina (`data/` é sincronizada). */
interface OomScanState {
  round: string;
  last_scan_ms: number;
  /** Eventos de OOM já entregues ao editor. */
  delivered: TmuxOomEvent[];
  /** Avisos que falharam: a próxima passada força o e-mail. */
  pending: TmuxOomEvent[];
  /** Issue de journal ilegível aberta, fechada quando a leitura volta. */
  journal_issue?: number;
}

export function oomScanStatePath(rootDir: string, kind: WatchableKind, host: string): string {
  return join(rootDir, "data", kind, `.watchdog-oom-${host}.json`);
}

function readOomScanState(path: string, round: string): OomScanState | null {
  if (!existsSync(path)) return null;
  try {
    const s = JSON.parse(readFileSync(path, "utf-8")) as OomScanState;
    if (s.round !== round || typeof s.last_scan_ms !== "number") return null;
    return { ...s, delivered: s.delivered ?? [], pending: s.pending ?? [] };
  } catch (e) {
    process.stderr.write(`[watchdog] Estado de OOM ilegível (${path}), recomeçando a rodada: ${String(e)}\n`);
    return null;
  }
}

export interface CheckSessionOomOptions {
  dryRun: boolean;
  nowMs: number;
  /** `plan.started_at`: OOM anterior à rodada não é desta rodada. */
  startedAt?: string;
  readJournal?: (sinceMs: number) => JournalRead;
  notifyDeps?: NotifyEditorDeps;
  host?: string;
  /** Run-log + halt banner de um OOM novo (injetável em teste). */
  announce?: (event: TmuxOomEvent) => void;
}

export interface CheckSessionOomResult {
  journal: JournalRead["status"];
  /** Eventos novos desta passada (em dry-run, os que seriam avisados). */
  events: TmuxOomEvent[];
}

function announceSessionOom(rootDir: string, kind: WatchableKind, aammdd: string, event: TmuxOomEvent, host: string): void {
  emitRunLogEvent(rootDir, kind, aammdd, "oom_detected", {
    reason: "oom-kill",
    host,
    unit: event.unit,
    count: event.count,
    oom_at: new Date(event.firstMs).toISOString(),
    last_oom_at: new Date(event.lastMs).toISOString(),
  });
  const haltScript = resolve(rootDir, "scripts", "render-halt-banner.ts");
  const fallback = `[watchdog] OOM num painel tmux de ${host}: ${event.unit}.\n`;
  if (!existsSync(haltScript)) {
    process.stdout.write(fallback);
    return;
  }
  runHaltBanner(
    rootDir,
    haltScript,
    [
      "--stage",
      `${kind} — rodada ${aammdd}`,
      "--reason",
      `falta de memória (oom-kill) num painel tmux de ${host}: ${event.unit}`,
      "--action",
      `confira os painéis tmux em ${host}; o watchdog não reinicia nada`,
      "--no-push",
    ],
    fallback,
  );
}

/**
 * Procura OOM em `tmux-spawn-*` desde a última passada e avisa na hora.
 * `urgente`: a sessão pode ter morrido, e `acao` não vira e-mail sob
 * `urgent_only` (#11276). Nunca reinicia nada. Leitura do journal que falha é
 * avisada e não avança o cursor.
 */
export async function checkSessionOom(
  rootDir: string,
  kind: WatchableKind,
  aammdd: string,
  opts: CheckSessionOomOptions,
): Promise<CheckSessionOomResult> {
  const { dryRun, nowMs } = opts;
  const host = opts.host ?? osHostname();
  const statePath = oomScanStatePath(rootDir, kind, host);
  const state = readOomScanState(statePath, aammdd);
  const startedMs = Date.parse(opts.startedAt ?? "");
  const roundStart = Number.isNaN(startedMs) ? nowMs - ABANDONED_RUN_MAX_AGE_MS : startedMs;
  const sinceMs = state ? Math.max(roundStart, state.last_scan_ms - OOM_SCAN_OVERLAP_MS) : roundStart;
  const read = (opts.readJournal ?? readUserJournalSince)(sinceMs);
  const notifyDeps = { cwd: rootDir, rootDir, ...opts.notifyDeps };

  if (read.status === "unsupported") {
    console.log(`[watchdog] OOM não verificado: ${read.reason}.`);
    return { journal: read.status, events: [] };
  }

  let journalIssue = state?.journal_issue;
  if (read.status === "error") {
    process.stderr.write(`[watchdog] NÃO consegui ler o journal inteiro, OOM da sessão NÃO verificado: ${read.reason}\n`);
    if (!dryRun) {
      const result = await notifyEditor(
        {
          check: "overnight-watchdog-oom-journal",
          fingerprint: `${kind}:${aammdd}:oom-journal`,
          severity: "acao",
          subject: `[diar.ia.br ${kind}] watchdog não lê o journal — rodada ${aammdd}`,
          body: [
            `Rodada ${aammdd}, máquina ${host}: a leitura do journal do usuário falhou, então um OOM passaria sem aviso.`,
            `Erro: ${read.reason}`,
          ].join("\n"),
          labels: ["bug"],
          priority: "P2",
          family: "estado",
          legacyResendIntent: "dedupe-new-occurrences-only",
        },
        notifyDeps,
      );
      if (result.issue?.action === "failed") {
        process.stderr.write(`[watchdog] Issue do journal ilegível não criada: ${result.issue.error}\n`);
      } else {
        journalIssue = result.issue?.issueNumber ?? journalIssue;
      }
    }
  } else {
    if (read.warning) process.stderr.write(`[watchdog] journalctl avisou: ${read.warning}\n`);
    if (journalIssue !== undefined && !dryRun) {
      const res = (notifyDeps.ghRun ?? defaultAlarmGhRun)(
        ["issue", "close", String(journalIssue), "--comment", "Fechada automaticamente pelo watchdog: o journal voltou a ser lido.", "--reason", "not planned"],
        rootDir,
      );
      if (res.status === 0) journalIssue = undefined;
      else process.stderr.write(`[watchdog] Falha ao fechar a issue do journal #${journalIssue}: ${res.stderr}\n`);
    }
  }

  const delivered = [...(state?.delivered ?? [])];
  // O `--since` do journalctl já corta; o filtro repete por causa do
  // arredondamento ao segundo e de relógio ajustado.
  const events = parseTmuxOomEvents(read.text ?? "", nowMs, delivered).filter((e) => e.lastMs >= roundStart - 1000);
  if (events.length === 0 && read.status === "ok") {
    console.log(`[watchdog] Sem OOM novo em tmux-spawn desde ${new Date(sinceMs).toISOString()}.`);
  }
  const pending = new Map((state?.pending ?? []).map((e) => [oomEventKey(e), e]));
  let allDelivered = true;
  for (const event of events) {
    const first = new Date(event.firstMs).toISOString();
    const last = new Date(event.lastMs).toISOString();
    // A issue é reusada no reenvio sem atualizar o corpo: a contagem vale até a leitura.
    const when = `${event.count} estouro(s) até a leitura de ${new Date(nowMs).toISOString()}, de ${first} a ${last}`;
    console.log(`[watchdog] ${dryRun ? "DRY-RUN — " : ""}OOM em ${event.unit}: ${when} (rodada ${aammdd}).`);
    if (dryRun) continue;
    const key = oomEventKey(event);
    const retry = pending.get(key);
    // Reenvio só volta ao run-log e ao banner se o OOM continuou.
    if (!retry || event.count > retry.count) (opts.announce ?? ((e) => announceSessionOom(rootDir, kind, aammdd, e, host)))(event);
    const result = await notifyEditor(
      {
        check: "overnight-watchdog-oom",
        fingerprint: `${kind}:${aammdd}:oom:${event.unit}:${Math.floor(event.firstMs / 1000)}`,
        severity: "urgente",
        subject: `[diar.ia.br ${kind}] falta de memória num painel tmux de ${host}`,
        body: [
          `Máquina ${host}, rodada ${aammdd} em curso: processos mortos por falta de memória num painel tmux (${event.unit}): ${when}.`,
          "Pode não ser o painel da sessão da rodada. Confira no tmux; o watchdog não reinicia nada.",
        ].join("\n"),
        labels: ["bug"],
        priority: "P1",
        family: "evento",
        legacyResendIntent: "dedupe-new-occurrences-only",
        forceEmail: retry !== undefined,
      },
      notifyDeps,
    );
    if (result.issue?.action === "failed") {
      process.stderr.write(`[watchdog] Issue de OOM não criada: ${result.issue.error}\n`);
    }
    if (result.emailError) {
      process.stderr.write(`[watchdog] E-mail de OOM falhou: ${result.emailError}\n`);
    }
    if (notifyEditorResultReachedEditor(result)) {
      delivered.push(event);
      pending.delete(key);
    } else {
      allDelivered = false;
      pending.set(key, event);
    }
  }

  if (!dryRun) {
    // Aviso não entregue ou leitura incompleta: o cursor fica.
    const cursor = allDelivered && read.status === "ok" ? nowMs : (state?.last_scan_ms ?? roundStart);
    const next: OomScanState = {
      round: aammdd,
      last_scan_ms: cursor,
      delivered,
      pending: [...pending.values()],
      journal_issue: journalIssue,
    };
    try {
      writeFileAtomic(statePath, JSON.stringify(next, null, 2) + "\n");
    } catch (e) {
      process.stderr.write(`[watchdog] Erro ao gravar o estado de OOM (o aviso pode repetir): ${String(e)}\n`);
    }
  }
  return { journal: read.status, events };
}

// ---------------------------------------------------------------------------
// CLI arg parsing
// ---------------------------------------------------------------------------

/**
 * Resolve as flags da invocação. Precedência: `--threshold` > env
 * `OVERNIGHT_WATCHDOG_STALL_MIN` > `OVERNIGHT_STALL_THRESHOLD_MIN`.
 *
 * **Exportada e com `env`/`warn` injetáveis desde o #5568** — antes era
 * privada e sem teste algum, o que a tornava o ponto cego mais perigoso
 * deste script: é ELA que resolve o limiar que o systemd timer usa de fato
 * em produção (`detectStall` é sempre chamado com o valor explícito que sai
 * daqui, nunca com o default do parâmetro). O review do #5568 provou por
 * mutação que reverter esta função para o literal `"60"` passava a suíte
 * inteira sem uma falha — exatamente a divergência silenciosa que a
 * extração da constante existe pra impedir, no consumidor que mais importa.
 *
 * **Entrada inválida AVISA em vez de ser descartada calada** (mesmo review):
 * env vazia/`"abc"`/`"0"`/negativa e `--threshold` sem valor ou não-numérico
 * antes caíam no default/eram ignorados sem nenhum sinal — um typo no `.env`
 * fazia o watchdog rodar com um limiar que o operador não escolheu, e nada
 * indicava isso. O aviso vai pra stderr (log da unit systemd) e a execução
 * SEGUE com o default: avisar é o objetivo, abortar o watchdog por causa de
 * um override malformado seria pior que rodar com o valor padrão.
 *
 * Fronteira (#12528): esta função só cuida do VALOR (`--threshold abc`/`0`).
 * Argv estruturalmente quebrado — flag desconhecida (`--dryrun`), argumento
 * solto, `--threshold` sem valor ou com valor que parece flag — é recusado
 * antes, em `main()`, por `applyCliAction(CLI_SPEC)`: sai 1 sem rodar, porque
 * um typo de `--dry-run` rodaria o watchdog REAL (e-mail + banner). A
 * tolerância "sem valor → avisa" abaixo continua valendo pra quem chama a
 * função direto (testes).
 *
 * O guard de piso (`CI_WAIT_TIMEOUT_MIN`) também só avisa, nunca recusa — um
 * limiar abaixo do timeout de CI é quase certamente engano (alarme em toda
 * espera de CI saudável), mas pode ser intencional num teste pontual, e é
 * justamente pra isso que `--threshold` existe.
 */
export function parseArgs(
  argv: string[],
  env: Record<string, string | undefined> = process.env,
  warn: (msg: string) => void = (msg) => void process.stderr.write(msg),
): {
  dryRun: boolean;
  thresholdMin: number;
} {
  const dryRun = argv.includes("--dry-run");

  let thresholdMin = OVERNIGHT_STALL_THRESHOLD_MIN;

  const rawEnv = env.OVERNIGHT_WATCHDOG_STALL_MIN;
  if (rawEnv !== undefined) {
    const v = parseInt(rawEnv, 10);
    if (!isNaN(v) && v >= 1) {
      thresholdMin = v;
    } else {
      warn(
        `[watchdog] Aviso: OVERNIGHT_WATCHDOG_STALL_MIN="${rawEnv}" inválido — ` +
          `usando o default de ${OVERNIGHT_STALL_THRESHOLD_MIN} min.\n`,
      );
    }
  }

  const tIdx = argv.indexOf("--threshold");
  if (tIdx !== -1) {
    const raw = argv[tIdx + 1];
    const v = raw === undefined ? NaN : parseInt(raw, 10);
    if (!isNaN(v) && v > 0) {
      thresholdMin = v;
    } else {
      warn(
        `[watchdog] Aviso: --threshold ${raw === undefined ? "(sem valor)" : `"${raw}"`} ` +
          `inválido — mantendo ${thresholdMin} min.\n`,
      );
    }
  }

  if (thresholdMin <= CI_WAIT_TIMEOUT_MIN) {
    warn(
      `[watchdog] Aviso: limiar de ${thresholdMin} min está no piso ou abaixo dele ` +
        `(timeout de espera de CI = ${CI_WAIT_TIMEOUT_MIN} min). Toda espera de CI ` +
        `saudável tende a virar alarme falso — ver scripts/lib/overnight-stall-threshold.ts.\n`,
    );
  }

  return { dryRun, thresholdMin };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

export type WatchdogDiagnosisAction =
  | "skip_unknown_activity"
  | "dry_run"
  | "no_stall"
  | "healthy_idle"
  | "stall_source_broken"
  | "stall";

export interface WatchdogDiagnosis {
  action: WatchdogDiagnosisAction;
  lines: string[];
  /**
   * #2781: `elapsedMin` era recomputado de forma duplicada aqui dentro E em
   * `main()` (mesma fórmula, 2 lugares) — risco de re-divergir se um dos dois
   * mudar sem o outro (o mesmo padrão que motivou a extração original de
   * `diagnoseWatchdogActivity`, ver docstring acima). Agora `main()` reusa
   * este valor em vez de recalcular.
   */
  elapsedMin: number;
}

/**
 * #2715 item 5: decisão pura de diagnóstico, extraída de `main()` pra ser
 * testável sem depender de filesystem/subprocess.
 *
 * A ordem dos guards importa: `lastActivityMs === 0` (mtime indisponível —
 * ex: race de write/stat no Windows) tem que ser checado ANTES do ramo
 * `dryRun`, não depois. Antes do fix, o caminho `--dry-run` em `main()`
 * retornava cedo demais (era o PRIMEIRO branch) sem nunca passar pelo guard
 * de `lastActivityMs === 0` — então `detectStall(0, nowMs, ...)` calculava
 * "inatividade" a partir de epoch 1970 e SEMPRE reportava "STALL detectado"
 * com elapsed absurdo, mesmo numa rodada recém-iniciada sem timestamp ainda
 * disponível. O caminho normal (não-dry-run) já pulava esse falso positivo —
 * dry-run precisa do MESMO guard (não uma cópia divergente que pode
 * re-regredir), daí a extração para uma única função compartilhada.
 */
export function diagnoseWatchdogActivity(params: {
  aammdd: string;
  dryRun: boolean;
  lastActivityMs: number;
  lastSource: string;
  nowMs: number;
  thresholdMin: number;
  /**
   * #5293 item 3: `true` quando `hasHealthyIdleSession` encontrou uma sessão
   * registrada (`session-registry.ts`) do mesmo kind com `phase` num dos
   * `HEALTHY_IDLE_PHASES` (ex: `/diaria-continuo` parada no passo 4/6 do loop
   * — esperando resposta do editor, ou pausada pelo guard de colisão
   * editorial). Distingue "parada de propósito, saudável" de "travada" — sem
   * isso, uma sessão contínua saudável dispara o MESMO alerta de stall que
   * este mecanismo existe pra evitar (mesmo princípio do incidente 260706/07,
   * #3037/#3038, registrado em `.claude/skills/diaria-continuo/SKILL.md`
   * §"Risco aceito" — não confundir com #2768, que é o guard de subagente
   * travado do coordenador overnight, um mecanismo diferente).
   */
  isHealthyIdle: boolean;
  /**
   * #7910: `true` quando `fetchRecentMergeActivity` achou ao menos um PR
   * mergeado DEPOIS de `lastActivityMs` — sinal de trabalho real acontecendo
   * apesar do gap aparente na fonte run-log/plan.json (típico de
   * instrumentação degradada pós-compactação de contexto da coordenadora).
   * Default `false` nos testes existentes que não passam este campo —
   * preserva o comportamento anterior a esta checagem quando o caller não
   * a calculou (ex: dry-run, que não faz I/O de rede).
   */
  hasRecentMergeActivity?: boolean;
}): WatchdogDiagnosis {
  const { aammdd, dryRun, lastActivityMs, lastSource, nowMs, thresholdMin, isHealthyIdle } = params;
  const hasRecentMergeActivity = params.hasRecentMergeActivity ?? false;
  const elapsedMin = Math.round((nowMs - lastActivityMs) / 60_000);

  if (lastActivityMs === 0) {
    const prefix = dryRun ? "[watchdog] DRY-RUN — " : "[watchdog] ";
    const suffix = dryRun ? " (sem writes/alertas de qualquer forma em dry-run)" : "";
    return {
      action: "skip_unknown_activity",
      lines: [`${prefix}Rodada ativa ${aammdd} mas sem timestamp de atividade. Skipping${suffix}.`],
      elapsedMin,
    };
  }

  const isStall = detectStall(lastActivityMs, nowMs, thresholdMin);

  if (dryRun) {
    return {
      action: "dry_run",
      lines: [
        `[watchdog] DRY-RUN — rodada ativa: ${aammdd}`,
        `[watchdog] Última atividade: ${new Date(lastActivityMs).toISOString()} (fonte: ${lastSource})`,
        `[watchdog] Inatividade: ${elapsedMin} min (limiar: ${thresholdMin} min)`,
        `[watchdog] → ${isStall ? "STALL detectado" : "sem stall"}${
          isStall && isHealthyIdle ? " — mas sessão registrada como aguardando-resposta/pausada/briefing, seria tratado como healthy_idle fora de dry-run" : ""
        } (dry-run, sem writes/alertas)`,
      ],
      elapsedMin,
    };
  }

  if (!isStall) {
    return {
      action: "no_stall",
      lines: [`[watchdog] Rodada ${aammdd} ativa, sem stall (${elapsedMin}/${thresholdMin} min).`],
      elapsedMin,
    };
  }

  if (isHealthyIdle) {
    return {
      action: "healthy_idle",
      lines: [
        `[watchdog] Rodada ${aammdd} sem atividade há ${elapsedMin} min, mas sessão registrada como ` +
          `aguardando-resposta/pausada (session-registry.ts) ou coordenador overnight em briefing ` +
          `(#8174, .active-session-{hostname}*.json → phase:"briefing") — não é stall. Skipping.`,
      ],
      elapsedMin,
    };
  }

  if (hasRecentMergeActivity) {
    return {
      action: "stall_source_broken",
      lines: [
        `[watchdog] Rodada ${aammdd} parece sem atividade há ${elapsedMin} min pela fonte '${lastSource}', ` +
          `mas há PR mergeado depois desse instante — sinal de FONTE quebrada (ex: instrumentação degradada ` +
          `pós-compactação de contexto, #7910), não stall real. Registrando aviso sem halt banner/alerta.`,
      ],
      elapsedMin,
    };
  }

  return { action: "stall", lines: [], elapsedMin };
}

/**
 * Roda o diagnóstico/ação de stall para UM kind (`overnight` ou `continuo`,
 * #5293 item 3). Extraído de `main()` pra permitir rodar múltiplos kinds na
 * mesma invocação do watchdog sem duplicar a lógica — `data/overnight/` e
 * `data/continuo/` podem ter rodadas ativas SIMULTANEAMENTE (máquinas/sessões
 * diferentes), e cada uma precisaria do próprio diagnóstico independente.
 * Continua aceitando `"continuo"` (parâmetro tipado, não hardcoded pra
 * `"overnight"`), mas desde #5390 `WATCHED_KINDS` (abaixo) não inclui mais
 * esse kind em produção — ver o rationale lá.
 */
export async function runWatchdogForKind(
  ROOT: string,
  kind: WatchableKind,
  dryRun: boolean,
  thresholdMin: number,
  checkOom: typeof checkSessionOom = checkSessionOom,
): Promise<void> {
  const active = findActiveRun(ROOT, kind);

  // #11502: antes de qualquer `return` — alarme de stall de rodada que não é
  // mais a vigiada (encerrada, superada ou abandonada) nunca mais recebe sinal.
  if (!dryRun) {
    const closures = closeEndedRunStallAlarms(ROOT, kind, active?.aammdd ?? null);
    if (!closures.listed) {
      process.stderr.write(`[watchdog] Não consegui listar as issues de alarme de stall (fica pra próxima execução).\n`);
    }
    if (closures.closed.length > 0) {
      console.log(`[watchdog] Alarmes de stall de rodada encerrada fechados: ${closures.closed.map((n) => `#${n}`).join(", ")}.`);
    }
    if (closures.failed.length > 0) {
      process.stderr.write(`[watchdog] Falha ao fechar alarme de stall: ${closures.failed.map((n) => `#${n}`).join(", ")}.\n`);
    }
  }

  if (!active) {
    console.log(`[watchdog] Nenhuma rodada ${kind} ativa detectada.`);
    return;
  }

  const { aammdd, planPath } = active;
  const nowMs = Date.now();
  const thresholdMs = thresholdMin * 60_000;

  // #16803: antes dos `return` do stall — sessão derrubada por OOM é avisada
  // nesta passada. Uma falha aqui não pode calar o stall.
  try {
    await checkOom(ROOT, kind, aammdd, {
      dryRun,
      nowMs,
      startedAt: readPlanForStallHandling(planPath)?.started_at,
    });
  } catch (e) {
    process.stderr.write(`[watchdog] Verificação de OOM falhou, OOM NÃO verificado: ${String(e)}\n`);
  }

  // #5520: fonte única com `findActiveRun` — desconta as escritas do próprio
  // watchdog (`stall_events` no plan.json, eventos do próprio watchdog no
  // run-log — `stall_detected` e `watchdog_source_broken`, #11339), que antes
  // realimentavam o alarme indefinidamente.
  const { ts: lastActivityMs, source: lastSource } = resolveRunActivity(
    ROOT,
    kind,
    aammdd,
    planPath,
  );
  const isHealthyIdle =
    hasHealthyIdleSession(ROOT, kind, nowMs) || isOvernightAwaitingBriefingResponse(ROOT, kind);

  // #7910: só paga a chamada de rede (`gh pr list`) quando há candidato
  // real a stall — não-dry-run, timestamp disponível, e de fato acima do
  // limiar. `detectStall` é a mesma checagem pura que `diagnoseWatchdogActivity`
  // faz internamente; recalculá-la aqui evita reestruturar essa função só
  // pra decidir SE deve buscar o sinal de merge (o resultado final ainda
  // passa por `diagnoseWatchdogActivity`, fonte única do veredito).
  const isStallCandidate =
    !dryRun && lastActivityMs !== 0 && detectStall(lastActivityMs, nowMs, thresholdMin);
  const hasRecentMergeActivity = isStallCandidate
    ? await fetchRecentMergeActivity(ROOT, lastActivityMs)
    : false;

  const diagnosis = diagnoseWatchdogActivity({
    aammdd,
    dryRun,
    lastActivityMs,
    lastSource,
    nowMs,
    thresholdMin,
    isHealthyIdle,
    hasRecentMergeActivity,
  });

  for (const line of diagnosis.lines) console.log(line);

  if (diagnosis.action === "stall_source_broken") {
    // Aviso mais leve no run-log — sem halt banner nem push. `main()`
    // seguirá normalmente na próxima invocação; nenhum `stall_event` é
    // gravado em `plan.json` (não é dedup material, e escrever ali
    // realimentaria o próprio mtime como "atividade", mascarando um stall
    // genuíno subsequente).
    emitRunLogEvent(ROOT, kind, aammdd, "watchdog_source_broken", {
      reason: "unknown",
      elapsed_min: diagnosis.elapsedMin,
      last_activity_source: lastSource,
    });
    return;
  }

  if (diagnosis.action !== "stall") return;

  // #2781: `elapsedMin` usado no bloco STALL abaixo (emitRunLogEvent,
  // renderHaltBanner, alerta push) vem de `diagnosis.elapsedMin` — não é
  // recomputado aqui. Antes essa mesma fórmula existia duplicada em
  // `diagnoseWatchdogActivity` E em `main()`, com risco de os 2 valores
  // divergirem se um fosse alterado sem o outro.
  const { elapsedMin } = diagnosis;

  // --- STALL DETECTADO ---

  const plan = readPlanForStallHandling(planPath);
  if (plan === null) {
    process.stderr.write(`[watchdog] Erro ao ler plan.json: ${planPath}\n`);
    return;
  }

  // #11433: houve atividade real depois do último stall? Então ele foi
  // retomado — marca `resumed_at` antes do dedup e da escalada. Sem gravação
  // extra: vai junto com o append do passo (a), cujo mtime cai dentro de
  // `SELF_WRITE_TOLERANCE_MS` do novo `stall_event.at` (não vira "atividade").
  plan.stall_events = markLastStallResumed(plan.stall_events, lastActivityMs);

  // Dedup: janela = metade do threshold (nunca menos de 15 min)
  const dedupWindowMs = Math.max(Math.floor(thresholdMs / 2), 15 * 60_000);
  if (isDeduped(plan.stall_events ?? [], dedupWindowMs, nowMs)) {
    console.log(
      `[watchdog] Stall já registrado recentemente (dedup ${
        dedupWindowMs / 60_000
      } min). Skipping.`,
    );
    return;
  }

  const stallEvent: StallEvent = {
    at: new Date(nowMs).toISOString(),
    reason: "unknown",
    resumed_at: null,
  };

  // (a) Append stall_events no plan.json
  //
  // #7960 (achado do review): este append acontece ANTES da notificação do
  // passo (d), então `stall_events` é um marcador de RATE-LIMIT ("já
  // detectei este stall há pouco"), NUNCA de entrega — se a notificação
  // falhar inteira, `isDeduped` ainda suprime a próxima detecção dentro da
  // janela. É um atraso LIMITADO e deliberado (a janela é no máximo metade
  // do limiar de stall), não perda: passada a janela, a detecção seguinte
  // re-tenta, e agora re-tenta o E-MAIL também, porque
  // `stall_alert_delivered` (o marcador de entrega de verdade) não terá
  // avançado. Ver o passo (d).
  // #3353: writeFileAtomic (write-to-temp + fsync + rename) em vez de
  // writeFileSync cru — este módulo era, ele próprio, uma fonte adicional da
  // race de truncamento que afeta os leitores de plan.json (esta função e
  // readPlanFromDir/overnight-statusline.ts).
  plan.stall_events = [...(plan.stall_events ?? []), stallEvent];
  try {
    writePlanJsonAtomic(planPath, JSON.stringify(plan, null, 2) + "\n");
  } catch {
    process.stderr.write(`[watchdog] Erro ao gravar stall_event em plan.json.\n`);
  }

  // (b) Emite evento no run-log
  emitRunLogEvent(ROOT, kind, aammdd, "stall_detected", {
    reason: "unknown",
    elapsed_min: elapsedMin,
    last_activity_source: lastSource,
  });

  // (c) Renderiza halt banner
  renderHaltBanner(ROOT, kind, aammdd, elapsedMin, thresholdMin);

  // (d) Notificação ao editor (#5341; via portão `notifyEditor` desde #7960
  // — 1 issue por rodada + no máximo 1 e-mail ENTREGUE por rodada,
  // fail-soft TOTAL)
  const alreadyDelivered = plan.stall_alert_delivered === true;
  const reachedEditor = await sendStallAlert(
    ROOT,
    kind,
    aammdd,
    `[diar.ia.br ${kind}] STALL detectado — rodada ${aammdd}`,
    [
      `Rodada ${aammdd} sem atividade há ${elapsedMin} min (limiar: ${thresholdMin} min).`,
      `Fonte: ${lastSource}.`,
      `Verifique a sessão ${kind} e responda 'retry' pra retomar ou 'abort' pra encerrar.`,
    ].join("\n"),
    alreadyDelivered,
  );

  // #7960 — só agora o marcador de ENTREGA é gravado: se nada chegou ao
  // editor, `stall_alert_delivered` fica como estava e a próxima detecção
  // desta rodada tenta o e-mail de novo (`resend-every-run`), em vez de
  // ficar muda pro resto da rodada porque a issue já existia. Mesma
  // disciplina de `shouldPersistAlarmedState` nos outros remetentes desta
  // fatia. Gravação separada da do passo (a) de propósito — aquela é o
  // rate-limit, esta é a entrega.
  if (reachedEditor && !alreadyDelivered) {
    plan.stall_alert_delivered = true;
    try {
      writePlanJsonAtomic(planPath, JSON.stringify(plan, null, 2) + "\n");
    } catch {
      // Fail-soft: no pior caso o editor recebe o alerta 2x nesta rodada —
      // preferível a perdê-lo.
      process.stderr.write(`[watchdog] Erro ao gravar stall_alert_delivered em plan.json.\n`);
    }
  }

  // (e) #11276 — escalada quando os stalls se repetem sem retomada.
  if (shouldEscalateUnresumedStalls(plan.stall_events, plan.stall_escalated === true)) {
    const escalated = await sendUnresumedStallEscalation(
      ROOT,
      kind,
      aammdd,
      countTrailingUnresumedStalls(plan.stall_events),
      elapsedMin,
    );
    if (escalated) {
      plan.stall_escalated = true;
      try {
        writePlanJsonAtomic(planPath, JSON.stringify(plan, null, 2) + "\n");
      } catch {
        process.stderr.write(`[watchdog] Erro ao gravar stall_escalated em plan.json.\n`);
      }
    }
  }

  console.log(
    `[watchdog] Stall registrado: rodada ${aammdd} (${kind}) — ${elapsedMin} min sem atividade.`,
  );
}

/**
 * Kinds vigiados por esta invocação do watchdog. `continuo` foi removido
 * daqui em #5390 (15/08/2026): com o wake ocioso de `/diaria-continuo`
 * alongado pra 4h (`.claude/skills/diaria-continuo/SKILL.md`, seção
 * "Cadência do wake em modo ocioso"), o limiar de stall
 * (`OVERNIGHT_STALL_THRESHOLD_MIN` — 60 min à época desta decisão, 45 desde
 * o #5568) passava a disparar em TODA sessão contínua ociosa
 * — o alarme virava ruído garantido, não sinal, porque não existe limiar
 * <4h que distinga "ociosa de propósito" de "travada de verdade" sem
 * disparar em toda janela ociosa saudável. O maquinário que o kind
 * `"continuo"` precisa (`WatchableKind`, o ramo `kind === "continuo"` de
 * `findActiveRun`, `HEALTHY_IDLE_PHASES`, `hasHealthyIdleSession`)
 * **continua no arquivo, intacto** — custo de manter é ~zero, e reverter
 * esta decisão vira só devolver `"continuo"` a este array. Efeito colateral
 * aceito (documentado na issue de origem): uma sessão `continuo`
 * genuinamente travada não gera mais halt banner/push automático deste
 * watchdog — só o editor notando por fora.
 */
export const WATCHED_KINDS: readonly WatchableKind[] = ["overnight"];

/**
 * Pure-ish orquestração do loop multi-kind (#5293 fleet review, achado 3),
 * extraída de `main()` pra ser testável sem I/O real — `runOne` é
 * injetável (produção: `runWatchdogForKind`; teste: um fake que lança pra
 * simular um kind quebrado). Cada `kind` roda no PRÓPRIO try/catch: uma
 * exceção ao processar um kind NUNCA impede os demais de serem tentados —
 * sem isso, um bug isolado num helper (shape inesperado de `plan.json`,
 * etc) abortava o loop inteiro antes de sequer tentar o kind seguinte,
 * contradizendo a premissa deste item ("vigia todos os kinds vigiados na
 * mesma invocação"). Retorna `true` se ALGUM kind falhou — `main()` usa
 * isso pra decidir o exit code, sem deixar essa decisão short-circuitar o
 * loop em si.
 */
export async function runAllWatchedKinds(
  kinds: readonly WatchableKind[],
  runOne: (kind: WatchableKind) => Promise<void>,
  onError: (kind: WatchableKind, error: unknown) => void = (kind, e) =>
    process.stderr.write(`[watchdog] Erro ao processar kind=${kind}: ${String(e)}\n`),
): Promise<boolean> {
  let anyFailed = false;
  for (const kind of kinds) {
    try {
      await runOne(kind);
    } catch (e) {
      anyFailed = true;
      onError(kind, e);
    }
  }
  return anyFailed;
}

/**
 * Flags aceitas; o resto sai 1 antes de qualquer I/O, `--help` sai 0 (#12528).
 * `threshold` fica fora de `numeric`: valor não-numérico avisa e segue com o
 * default (`parseArgs` acima), não aborta o watchdog.
 */
export const CLI_SPEC: CliSpec = {
  script: "scripts/overnight-watchdog.ts",
  booleans: ["dry-run"],
  values: ["threshold"],
};

async function main(): Promise<void> {
  const cliExit = applyCliAction(process.argv.slice(2), CLI_SPEC);
  if (cliExit !== null) {
    process.exitCode = cliExit;
    return;
  }
  loadProjectEnv();

  const ROOT = resolve(process.cwd());
  const { dryRun, thresholdMin } = parseArgs(process.argv.slice(2));

  const anyFailed = await runAllWatchedKinds(WATCHED_KINDS, (kind) =>
    runWatchdogForKind(ROOT, kind, dryRun, thresholdMin),
  );
  if (anyFailed) process.exitCode = 1;
}

// #2958: sem este guard, importar o módulo (ex: test/overnight-watchdog.test.ts
// importando as funções puras exportadas acima) também disparava main() como
// efeito colateral do import — rodando a lógica real do watchdog (leitura de
// data/overnight/, e potencialmente emitRunLogEvent/renderHaltBanner/push
// se uma rodada real estivesse em stall) durante `npm test`. Mesmo padrão de
// guard já usado em scripts/lib/check-watchdog-armed.ts.
if (isMainModule(import.meta.url)) {
  main().catch((e: unknown) => {
    process.stderr.write(`[watchdog] Erro fatal: ${String(e)}\n`);
    process.exit(1);
  });
}
