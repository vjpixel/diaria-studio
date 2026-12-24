#!/usr/bin/env node
/**
 * scripts/claude-session-version-drift-alarm.ts (#6927)
 *
 * Alarme "sem política" (opção 3 do #6927): detecta sessão(ões) de Claude
 * Code de vida longa (`--remote-control`, tmux) cujo binário em memória
 * está defasado do que o auto-updater já reinstalou em disco — o sintoma
 * medido ao vivo em #6875/#6891 que realimentava um ciclo de reinstalação
 * (~30min, ~214MB/ciclo, 4 quebras de cron em ~15h antes do fix mecânico
 * do #6891 Partes A/B). Não repara nada — só nomeia o estado (alarme via
 * notifyEditor) e fecha a issue do alarme quando o drift some (#15333).
 *
 * Lógica pura em `scripts/lib/claude-session-version-drift-alarm.ts` — este
 * arquivo é só I/O (`ps` pra enumerar processos + idade, `readlink` de
 * `/proc/<pid>/exe`, estado, e-mail), mesmo molde de
 * `scripts/node-modules-loop-alarm.ts`/`scripts/robots-txt-drift-check.ts`.
 *
 * Uso:
 *   npx tsx scripts/claude-session-version-drift-alarm.ts                  # avalia + persiste + alarma se achado NOVO
 *   npx tsx scripts/claude-session-version-drift-alarm.ts --dry-run        # avalia + imprime, NÃO persiste nem alarma
 *   npx tsx scripts/claude-session-version-drift-alarm.ts --to email@x     # override do destinatário
 *   npx tsx scripts/claude-session-version-drift-alarm.ts --threshold-hours 24  # default 24 (medição real: 31h/36h)
 *
 * Plataforma: Linux apenas — depende de `/proc/<pid>/exe` (achado do #6875
 * é específico do `300`, único servidor que roda sessões de vida longa
 * hoje). Em qualquer outra plataforma (`process.platform !== "linux"`), o
 * script sai 0 sem checar nada (fail-soft — nunca falha o timer systemd por
 * rodar num SO onde a técnica não se aplica).
 *
 * Env: precisa de `~/.config/diaria/.credentials.json` com o scope `gmail.send` só
 * quando há achado pra de fato enviar o e-mail; a checagem em si (`ps` +
 * `readlink`) não depende de nenhuma credencial. Persistir o estado de
 * idempotência precisa do junction `data/`.
 *
 * Estado (idempotência): `data/claude-session-version-drift-alarm/state.json`.
 *
 * Escopo deliberadamente mínimo (#6927 "alarme, sem política"): o alarme só
 * nomeia o estado e não repara nada. O achado passa pelo portão `notifyEditor`
 * (que pode abrir issue) e, quando o drift deixa de reproduzir, a rotina fecha
 * as issues de alarme superadas via `closeSupersededAlarmIssues` (#15333) —
 * nunca numa execução com sessão `unresolved`, que é ruído de leitura
 * (#15355, `planClaudeSessionDriftClose`). O fluxo vive em
 * `runClaudeSessionDriftAlarm(argv, deps)`, com I/O injetável.
 */
import { existsSync, readFileSync, mkdirSync, readlinkSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { applyCliAction, type CliSpec, hasFlag, getStringArg, isMainModule } from "./lib/cli-args.ts";
import { writeFileAtomic } from "./lib/atomic-write.ts";
import { notifyEditor, type NotifyEditorFinding, type NotifyEditorResult } from "./lib/editor-notify.ts";
import { closeSupersededAlarmIssues, type CloseSupersededResult } from "./lib/alarm-issues.ts";
import {
  evaluateSessionDrift,
  isSessionDriftPending,
  shouldAlarmClaudeSessionDrift,
  advanceClaudeSessionDriftAlarmState,
  emptyClaudeSessionDriftAlarmState,
  buildClaudeSessionDriftAlarmEmail,
  claudeSessionDriftFindingKey,
  planClaudeSessionDriftClose,
  type ClaudeSessionProcess,
  type SessionDriftEvaluation,
  type ClaudeSessionDriftAlarmState,
} from "./lib/claude-session-version-drift-alarm.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const STATE_PATH = resolve(ROOT, "data", "claude-session-version-drift-alarm", "state.json");
const LOG_PREFIX = "[claude-session-version-drift-alarm]";

/** Threshold default (#6927) — a medição real do #6875 que causava o loop
 * usava sessões de 31h/36h; 24h dá folga suficiente pra não alarmar sobre
 * uma sessão de trabalho normal do dia. */
const DEFAULT_THRESHOLD_HOURS = 24;

// ─── Estado (idempotência) — mesmo padrão I/O de node-modules-loop-alarm.ts ─

export function loadState(statePath: string = STATE_PATH): ClaudeSessionDriftAlarmState {
  if (!existsSync(statePath)) return emptyClaudeSessionDriftAlarmState();
  try {
    const raw = JSON.parse(readFileSync(statePath, "utf8")) as Partial<ClaudeSessionDriftAlarmState>;
    const fingerprint =
      typeof raw.lastAlarmedFingerprint === "string" || raw.lastAlarmedFingerprint === null
        ? raw.lastAlarmedFingerprint
        : null;
    const checkedAt = typeof raw.lastCheckedAt === "string" || raw.lastCheckedAt === null ? raw.lastCheckedAt : null;
    return { lastAlarmedFingerprint: fingerprint ?? null, lastCheckedAt: checkedAt ?? null };
  } catch {
    return emptyClaudeSessionDriftAlarmState();
  }
}

export function saveState(state: ClaudeSessionDriftAlarmState, statePath: string = STATE_PATH): void {
  mkdirSync(dirname(statePath), { recursive: true });
  writeFileAtomic(statePath, JSON.stringify(state, null, 2) + "\n");
}

// ─── Descoberta de processos (I/O) ─────────────────────────────────────────

/** Injeção de `execFileSync`/`readlinkSync` — só pra testabilidade
 * determinística, mesmo racional de `NodeModulesFsOps` em
 * `node-modules-loop-alarm.ts`. */
export interface SessionDiscoveryOps {
  execFileSync: typeof execFileSync;
  readlinkSync: typeof readlinkSync;
}

const defaultOps: SessionDiscoveryOps = { execFileSync, readlinkSync };

/**
 * Enumera processos `claude ... --remote-control` vivos via `ps -eo
 * pid=,etimes=,comm=,args=` — só sessões de vida longa via Remote Control (tmux,
 * sem terminal anexado) contam (o achado do #6875 foi medido nelas; uma
 * sessão comum num terminal anexado não fica dias viva).
 *
 * `ps` falhando PROPAGA (nunca vira lista vazia) — achado do #6953 (review
 * silent-failure-hunter): num host Linux (este script já saiu cedo em
 * qualquer outro `process.platform`), `ps` está sempre presente; uma falha
 * aqui é ela mesma uma anomalia do host (binário quebrado, `/proc`
 * indisponível, recurso exaurido), nunca "confirmado zero sessões". Tratar
 * como lista vazia faria exatamente o que este alarme existe pra evitar em
 * QUALQUER outro lugar do módulo (indeterminado virando "ok" por omissão)
 * — e tem efeito colateral pior: uma falha transitória de `ps` zeraria
 * `evaluations`, `advanceClaudeSessionDriftAlarmState` leria isso como
 * "nada pendente" e resetaria `lastAlarmedFingerprint` pra `null`, fazendo
 * a PRÓXIMA execução bem-sucedida re-alarmar um drift que já tinha sido
 * avisado (duplicata) em vez de simplesmente re-tentar a checagem que
 * falhou. Deixar propagar faz `main()` sair com `exitCode = 1` sem tocar
 * `saveState` — o task-runner registra a run como falha de verdade, e o
 * cursor de idempotência fica intacto pra próxima tentativa.
 */
export function listLongLivedClaudeProcesses(ops: SessionDiscoveryOps = defaultOps): ClaudeSessionProcess[] {
  const raw = ops.execFileSync("ps", ["-eo", "pid=,etimes=,comm=,args="], { encoding: "utf8" });

  const sessions: ClaudeSessionProcess[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/);
    if (!match) continue;
    const [, pidStr, etimesStr, comm, cmd] = match;
    // #15841: tmux guarda o comando Claude no argv do servidor.
    // comm identifica o executável, sem confundir argumentos com sessões.
    if (comm !== "claude" && comm !== "claude.exe") continue;
    if (!cmd.includes("--remote-control")) continue;
    const pid = Number(pidStr);
    const ageSeconds = Number(etimesStr);
    if (!Number.isFinite(pid) || !Number.isFinite(ageSeconds)) continue;
    sessions.push({ pid, cmd, comm, ageSeconds });
  }
  return sessions;
}

/** `readlink /proc/<pid>/exe` — `null` se a leitura falhar por QUALQUER
 * motivo (processo já morreu entre o `ps` e agora, permissão, plataforma
 * sem `/proc`). Nunca lança — quem chama trata `null` como "unresolved",
 * nunca como "ok" (ver `evaluateSessionDrift`). */
export function readExeLink(pid: number, ops: SessionDiscoveryOps = defaultOps): string | null {
  try {
    return ops.readlinkSync(`/proc/${pid}/exe`);
  } catch {
    return null;
  }
}

/**
 * #16599: versão que o próprio processo gravou em `sessions/<pid>.json` do
 * diretório de config do Claude Code. Arquivo interno e sem contrato: só vale
 * se `pid` e `procStart` (campo 22 de `/proc/<pid>/stat`) forem os do processo
 * vivo, o que descarta registro antigo de PID reaproveitado. Qualquer falha ou
 * formato inesperado devolve `undefined`.
 */
export function readSessionVersion(
  pid: number,
  read: (path: string) => string = (path) => readFileSync(path, "utf8"),
  configDir: string = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"),
): string | undefined {
  try {
    const record = JSON.parse(read(join(configDir, "sessions", `${pid}.json`))) as Record<string, unknown>;
    const stat = read(`/proc/${pid}/stat`);
    // Os campos depois do `(comm)`, que pode ter espaços: o 1º é o campo 3.
    const procStart = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    if (record.pid !== pid || String(record.procStart) !== procStart) return undefined;
    const { version } = record;
    return typeof version === "string" && /^\d+\.\d+\.\d+$/.test(version) ? version : undefined;
  } catch {
    return undefined;
  }
}

// ─── main ───────────────────────────────────────────────────────────────────

/** Flags aceitas; o resto sai 1 antes de qualquer I/O, `--help` sai 0 (#12503). */
export const CLI_SPEC: CliSpec = {
  script: "scripts/claude-session-version-drift-alarm.ts",
  booleans: ["dry-run"],
  values: ["to", "threshold-hours"],
};

/** `/proc/<pid>` ainda existe? Distingue "o processo morreu entre o `ps` e o
 * `readlink`" (#15355, não é sessão nenhuma) de "não deu pra ler o exe de um
 * processo vivo" (`unresolved` legítimo). */
export function processExists(pid: number): boolean {
  return existsSync(`/proc/${pid}`);
}

/** Injeção de I/O de `runClaudeSessionDriftAlarm` (#15355) — testes trocam
 * plataforma, descoberta de processos, estado, notificação e fechamento por
 * fakes; produção usa os defaults reais. Mesmo molde de
 * `NpmVersionDriftAlarmDeps` (#15266). */
export interface ClaudeSessionDriftAlarmDeps {
  platform?: NodeJS.Platform;
  listProcesses?: () => ClaudeSessionProcess[];
  readExeLink?: (pid: number) => string | null;
  processExists?: (pid: number) => boolean;
  readSessionVersion?: (pid: number) => string | undefined;
  loadState?: () => ClaudeSessionDriftAlarmState;
  saveState?: (state: ClaudeSessionDriftAlarmState) => void;
  notify?: (finding: NotifyEditorFinding, opts: { cwd: string; emailTo?: string }) => Promise<NotifyEditorResult>;
  closeSuperseded?: (check: string, currentFingerprint: string | null, cwd: string) => CloseSupersededResult;
  now?: () => Date;
  cwd?: string;
}

const CHECK = "claude-session-version-drift-alarm";

export async function runClaudeSessionDriftAlarm(argv: string[], deps: ClaudeSessionDriftAlarmDeps = {}): Promise<void> {
  const cwd = deps.cwd ?? ROOT;
  const isDryRun = hasFlag(argv, "dry-run");
  const toOverride = getStringArg(argv, "to");
  const thresholdArg = getStringArg(argv, "threshold-hours");
  const thresholdHours = thresholdArg ? Number(thresholdArg) : DEFAULT_THRESHOLD_HOURS;
  if (!Number.isFinite(thresholdHours) || thresholdHours <= 0) {
    throw new Error(`--threshold-hours deve ser um número positivo, recebido "${thresholdArg}"`);
  }

  const platform = deps.platform ?? process.platform;
  if (platform !== "linux") {
    console.log(`${LOG_PREFIX} plataforma ${platform} não suportada (depende de /proc/<pid>/exe) — nada a checar.`);
    return;
  }

  const readExe = deps.readExeLink ?? ((pid: number) => readExeLink(pid));
  const isAlive = deps.processExists ?? processExists;
  const processes = (deps.listProcesses ?? (() => listLongLivedClaudeProcesses()))();
  const evaluations: SessionDriftEvaluation[] = [];
  for (const session of processes) {
    const ageHours = session.ageSeconds / 3600;
    const exeLinkTarget = ageHours >= thresholdHours ? readExe(session.pid) : null;
    // #15355: o processo morreu entre o `ps` e o `readlink` — não é sessão
    // nenhuma, e contá-lo como `unresolved` abria uma issue que a execução
    // seguinte fechava.
    if (ageHours >= thresholdHours && exeLinkTarget === null && !isAlive(session.pid)) {
      console.log(`${LOG_PREFIX} pid ${session.pid}: terminou durante a checagem — ignorado.`);
      continue;
    }
    const sessionVersion = (deps.readSessionVersion ?? readSessionVersion)(session.pid);
    evaluations.push(evaluateSessionDrift({ ...session, sessionVersion }, exeLinkTarget, thresholdHours));
  }

  for (const e of evaluations) console.log(`${LOG_PREFIX} ${e.message}`);
  if (evaluations.length === 0) console.log(`${LOG_PREFIX} nenhum processo claude --remote-control em avaliação.`);

  const pending = evaluations.filter(isSessionDriftPending);
  const state = (deps.loadState ?? (() => loadState()))();
  const now = (deps.now ?? (() => new Date()))();

  if (shouldAlarmClaudeSessionDrift(state, evaluations)) {
    const { subject, body } = buildClaudeSessionDriftAlarmEmail(evaluations, thresholdHours, now);
    if (isDryRun) {
      console.log(`${LOG_PREFIX} --dry-run: registraria alarme:\n--- subject ---\n${subject}\n--- body ---\n${body}`);
    } else {
      // Sem try/catch — mesmo racional de node-modules-loop-alarm.ts: se a
      // issue/e-mail falhar, o cursor abaixo não avança, então a próxima
      // execução tenta alarmar de novo em vez de marcar como "já avisado"
      // sem o editor ter recebido nada (#7960: migrado pro portão
      // notifyEditor — severidade "acao", issue sem e-mail sob
      // `email_policy: "urgent_only"`).
      const notify = deps.notify ?? ((f, o) => notifyEditor(f, o));
      const result = await notify(
        {
          check: CHECK,
          fingerprint: claudeSessionDriftFindingKey(evaluations),
          severity: "acao",
          subject,
          body,
        },
        { cwd, emailTo: toOverride },
      );
      if (result.issue?.action === "failed") {
        throw new Error(`ensureAlarmIssue falhou: ${result.issue.error}`);
      }
      console.log(`${LOG_PREFIX} alarme registrado (issue #${result.issue?.issueNumber ?? "?"}, ${pending.length} sessão(ões) pendente(s)).`);
    }
  } else {
    console.log(`${LOG_PREFIX} nenhum alarme necessário (sem sessão pendente, ou o mesmo conjunto já foi alarmado antes).`);
  }

  if (isDryRun) {
    console.log(`${LOG_PREFIX} --dry-run: cursor NÃO avançado.`);
    return;
  }

  // #15333: sem sessão em drift (ou conjunto mudou), a issue antiga descreve
  // um estado que não existe mais — fecha. Fail-soft: retry na próxima.
  // #15355: com sessão `unresolved` (ruído de leitura) nada fecha nesta
  // execução — ver `planClaudeSessionDriftClose`.
  const closePlan = planClaudeSessionDriftClose(evaluations);
  if (closePlan.action === "skip") {
    console.log(
      `${LOG_PREFIX} fechamento de issues adiado: pid(s) ${closePlan.unresolvedPids.join(", ")} sem leitura de /proc/<pid>/exe nesta execução.`,
    );
  } else {
    const closeSuperseded = deps.closeSuperseded ?? ((c, f, d) => closeSupersededAlarmIssues(c, f, d));
    const closeRes = closeSuperseded(CHECK, closePlan.fingerprint, cwd);
    if (!closeRes.listed) console.warn(`${LOG_PREFIX} não foi possível listar issues de alarme abertas — fechamento adiado.`);
    for (const n of closeRes.closed) console.log(`${LOG_PREFIX} issue #${n} fechada (drift não reproduz mais).`);
    for (const n of closeRes.failed) console.error(`${LOG_PREFIX} falha ao fechar #${n} — retry na próxima execução.`);
  }

  (deps.saveState ?? ((s) => saveState(s)))(advanceClaudeSessionDriftAlarmState(evaluations, now));
}

async function main(): Promise<void> {
  const cliExit = applyCliAction(process.argv.slice(2), CLI_SPEC);
  if (cliExit !== null) {
    process.exitCode = cliExit;
    return;
  }
  loadProjectEnv(ROOT);
  await runClaudeSessionDriftAlarm(process.argv.slice(2));
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error(`${LOG_PREFIX} erro:`, e);
    process.exitCode = 1;
  });
}
