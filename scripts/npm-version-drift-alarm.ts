#!/usr/bin/env node
/**
 * scripts/npm-version-drift-alarm.ts (#6960)
 *
 * O contrapeso pedido em #6960 depois de o editor desligar o auto-updater
 * do Claude Code no `300` (decisão registrada na #6927 — o binário
 * quebrou 5x no mesmo dia). O alarme do #6927
 * (`scripts/claude-session-version-drift-alarm.ts`) mede reinstalação
 * RECENTE (`/proc/<pid>/exe` apontando pra staging removido) — com o
 * updater desligado, esse sinal nunca mais aparece, e o silêncio dele fica
 * indistinguível de saúde. Este script mede outra coisa: quantos dias faz
 * que a versão em disco diverge da versão publicada no npm.
 *
 * Lógica pura em `scripts/lib/npm-version-drift-alarm.ts` — este arquivo é
 * só I/O (`npm root -g`, leitura do `package.json`, `npm view`), mesmo
 * molde de `scripts/claude-session-version-drift-alarm.ts`.
 *
 * Uso:
 *   npx tsx scripts/npm-version-drift-alarm.ts                    # avalia + persiste + alarma se achado NOVO
 *   npx tsx scripts/npm-version-drift-alarm.ts --dry-run          # avalia + imprime, NÃO persiste nem alarma
 *   npx tsx scripts/npm-version-drift-alarm.ts --to email@x       # override do destinatário
 *   npx tsx scripts/npm-version-drift-alarm.ts --threshold-days 7 # default 7
 *
 * Limiar (7 dias, default): o Claude Code publica com frequência alta
 * (medição citada na #6960: 2.1.251 → 2.1.257 em um dia), então 1-2 dias de
 * defasagem é ruído de cadência normal de release, não sinal. 7 dias é o
 * ponto em que "desligamos o updater" deixou de ser uma decisão recente e
 * passou a ser, na prática, "ninguém atualizou esta semana" — o estado
 * que a issue nomeia como risco.
 *
 * Restrição de desenho central da issue: NUNCA falhar em silêncio.
 * `npm root -g`, a leitura do `package.json` em disco, e `npm view`
 * PROPAGAM qualquer erro (rede indisponível, path mudou de lugar,
 * `package.json` ilegível/corrompido) — `main()` sai com `exitCode = 1`
 * sem tocar `saveState`, nunca lê um erro como "sem defasagem" (mesma
 * disciplina do `ps` propagando em `claude-session-version-drift-alarm.ts`,
 * achado de review #6953).
 *
 * Env: precisa de `~/.config/diaria/.credentials.json` com o scope `gmail.send` só
 * quando há achado pra de fato enviar o e-mail. Persistir o cursor de
 * `driftSince`/idempotência precisa do junction `data/`.
 *
 * Estado: `data/npm-version-drift-alarm/state.json`.
 *
 * Issue de alarme (#7960, via `notifyEditor`): uma por versão de disco
 * (#8507). Quando o disco muda de versão ou alcança o upstream, a issue da
 * versão anterior fecha sozinha (`closeSupersededAlarmIssues`, #15266).
 */
import { existsSync, readFileSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { applyCliAction, type CliSpec, hasFlag, getStringArg, isMainModule } from "./lib/cli-args.ts";
import { writeFileAtomic } from "./lib/atomic-write.ts";
import { notifyEditor, type NotifyEditorFinding, type NotifyEditorResult } from "./lib/editor-notify.ts";
import { closeSupersededAlarmIssues, type CloseSupersededResult } from "./lib/alarm-issues.ts";
import {
  evaluateNpmVersionDrift,
  advanceNpmVersionDriftState,
  shouldAlarmNpmVersionDrift,
  markNpmVersionDriftAlarmed,
  emptyNpmVersionDriftAlarmState,
  buildNpmVersionDriftAlarmEmail,
  npmVersionDriftFindingKey,
  npmVersionDriftCurrentFingerprint,
  type NpmVersionCheck,
  type NpmVersionDriftAlarmState,
} from "./lib/npm-version-drift-alarm.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const STATE_PATH = resolve(ROOT, "data", "npm-version-drift-alarm", "state.json");
const LOG_PREFIX = "[npm-version-drift-alarm]";
const PACKAGE_NAME = "@anthropic-ai/claude-code";
const CHECK = "npm-version-drift-alarm";

const DEFAULT_THRESHOLD_DAYS = 7;

// ─── Estado (idempotência + cursor "desde quando") ─────────────────────────

export function loadState(statePath: string = STATE_PATH): NpmVersionDriftAlarmState {
  if (!existsSync(statePath)) return emptyNpmVersionDriftAlarmState();
  try {
    const raw = JSON.parse(readFileSync(statePath, "utf8")) as Partial<NpmVersionDriftAlarmState>;
    const driftSince = typeof raw.driftSince === "string" || raw.driftSince === null ? (raw.driftSince ?? null) : null;
    const lastAlarmedFingerprint =
      typeof raw.lastAlarmedFingerprint === "string" || raw.lastAlarmedFingerprint === null
        ? (raw.lastAlarmedFingerprint ?? null)
        : null;
    const lastCheckedAt =
      typeof raw.lastCheckedAt === "string" || raw.lastCheckedAt === null ? (raw.lastCheckedAt ?? null) : null;
    // #15298: ausente no estado gravado antes do campo -> `null` (o avanço
    // cai na pista do `lastAlarmedFingerprint`).
    const driftDiskVersion = typeof raw.driftDiskVersion === "string" ? raw.driftDiskVersion : null;
    return { driftSince, driftDiskVersion, lastAlarmedFingerprint, lastCheckedAt };
  } catch {
    return emptyNpmVersionDriftAlarmState();
  }
}

export function saveState(state: NpmVersionDriftAlarmState, statePath: string = STATE_PATH): void {
  mkdirSync(dirname(statePath), { recursive: true });
  writeFileAtomic(statePath, JSON.stringify(state, null, 2) + "\n");
}

// ─── Descoberta das duas versões (I/O) ─────────────────────────────────────

/** Injeção de `execFileSync`/`readFileSync` — só pra testabilidade
 * determinística, mesmo racional de `SessionDiscoveryOps` em
 * `claude-session-version-drift-alarm.ts`. */
export interface VersionCheckOps {
  execFileSync: typeof execFileSync;
  readFileSync: typeof readFileSync;
}

const defaultOps: VersionCheckOps = { execFileSync, readFileSync };

/**
 * Versão em disco: `npm root -g` + `<pkg>/package.json`. PROPAGA qualquer
 * falha (comando ausente, path inesperado, `package.json` ilegível ou sem
 * campo `version`) — nunca devolve `null`/placeholder. Silenciar aqui é
 * exatamente a garantia falsa que a issue pede pra evitar: um erro de
 * leitura não pode virar "sem defasagem".
 */
export function readDiskVersion(ops: VersionCheckOps = defaultOps): string {
  const globalRoot = ops.execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim();
  if (!globalRoot) throw new Error(`${LOG_PREFIX} "npm root -g" devolveu string vazia — não dá pra localizar o pacote.`);
  const packageJsonPath = join(globalRoot, PACKAGE_NAME, "package.json");
  const raw = ops.readFileSync(packageJsonPath, "utf8");
  const parsed = JSON.parse(raw) as { version?: unknown };
  if (typeof parsed.version !== "string" || parsed.version === "") {
    throw new Error(`${LOG_PREFIX} ${packageJsonPath} não tem campo "version" válido.`);
  }
  return parsed.version;
}

/**
 * Versão upstream: `npm view <pkg> version`. PROPAGA qualquer falha (sem
 * rede, registry fora do ar, nome de pacote mudou) — mesma disciplina de
 * `readDiskVersion`.
 */
export function readUpstreamVersion(ops: VersionCheckOps = defaultOps): string {
  const raw = ops.execFileSync("npm", ["view", PACKAGE_NAME, "version"], { encoding: "utf8" }).trim();
  if (!raw) throw new Error(`${LOG_PREFIX} "npm view ${PACKAGE_NAME} version" devolveu string vazia.`);
  return raw;
}

// ─── main ───────────────────────────────────────────────────────────────────

/** Injeção de I/O de `runNpmVersionDriftAlarm` (#15266) — testes trocam
 * leitura de versões, estado, notificação e fechamento por fakes; produção
 * usa os defaults reais. */
export interface NpmVersionDriftAlarmDeps {
  readDiskVersion?: () => string;
  readUpstreamVersion?: () => string;
  loadState?: () => NpmVersionDriftAlarmState;
  saveState?: (state: NpmVersionDriftAlarmState) => void;
  notify?: (finding: NotifyEditorFinding, opts: { cwd: string; emailTo?: string }) => Promise<NotifyEditorResult>;
  closeSuperseded?: (check: string, currentFingerprint: string | null, cwd: string) => CloseSupersededResult;
  now?: () => Date;
  cwd?: string;
}

/** #15266 — loga o resultado de `closeSupersededAlarmIssues`. Fail-soft:
 * listagem/fechamento que falha só adia o fechamento pra próxima execução,
 * nunca derruba o alarme (o achado em si já foi tratado). */
function logSupersededClose(res: CloseSupersededResult): void {
  if (!res.listed) {
    console.warn(`${LOG_PREFIX} não foi possível listar issues de alarme abertas — fechamento automático adiado.`);
    return;
  }
  for (const n of res.closed) console.log(`${LOG_PREFIX} issue #${n} fechada (versão do disco mudou ou alcançou o upstream).`);
  for (const n of res.failed) console.error(`${LOG_PREFIX} falha ao fechar #${n} — retry na próxima execução.`);
}

export async function runNpmVersionDriftAlarm(argv: string[], deps: NpmVersionDriftAlarmDeps = {}): Promise<void> {
  const cwd = deps.cwd ?? ROOT;
  const isDryRun = hasFlag(argv, "dry-run");
  const toOverride = getStringArg(argv, "to");
  const thresholdArg = getStringArg(argv, "threshold-days");
  const thresholdDays = thresholdArg ? Number(thresholdArg) : DEFAULT_THRESHOLD_DAYS;
  if (!Number.isFinite(thresholdDays) || thresholdDays <= 0) {
    throw new Error(`--threshold-days deve ser um número positivo, recebido "${thresholdArg}"`);
  }

  // Sem try/catch ao redor das duas leituras abaixo, de propósito: qualquer
  // falha (rede, path, parsing) deve propagar e sair com exitCode != 0 —
  // nunca virar "0 defasagem" por omissão (restrição central da #6960) e
  // nunca fechar issue aberta sem ter medido nada (#15266).
  const diskVersion = (deps.readDiskVersion ?? (() => readDiskVersion()))();
  const upstreamVersion = (deps.readUpstreamVersion ?? (() => readUpstreamVersion()))();
  const check: NpmVersionCheck = { diskVersion, upstreamVersion };

  const now = (deps.now ?? (() => new Date()))();
  const prevState = (deps.loadState ?? (() => loadState()))();
  const nextState = advanceNpmVersionDriftState(prevState, check, now);
  const evaluation = evaluateNpmVersionDrift(check, nextState.driftSince, now, thresholdDays);

  console.log(`${LOG_PREFIX} ${evaluation.message}`);

  const willAlarm = shouldAlarmNpmVersionDrift(nextState, check, now, thresholdDays);
  let finalState = nextState;

  if (willAlarm) {
    const { subject, body } = buildNpmVersionDriftAlarmEmail(evaluation, thresholdDays, now);
    if (isDryRun) {
      console.log(`${LOG_PREFIX} --dry-run: registraria alarme:\n--- subject ---\n${subject}\n--- body ---\n${body}`);
    } else {
      // Sem try/catch — mesmo racional dos alarmes irmãos: se a issue/e-mail
      // falhar, propagamos e `saveState` abaixo nunca roda — o cursor
      // `lastAlarmedFingerprint` fica intacto pra próxima tentativa em vez
      // de marcar "já avisado" sem o editor ter recebido nada. Só depois de
      // sucesso marcamos como alarmado (#7960: migrado pro portão
      // notifyEditor — severidade "acao", issue sem e-mail sob
      // `email_policy: "urgent_only"`).
      const notify = deps.notify ?? ((f, o) => notifyEditor(f, o));
      const notifyResult = await notify(
        { check: CHECK, fingerprint: npmVersionDriftFindingKey(evaluation), severity: "acao", subject, body },
        { cwd, emailTo: toOverride },
      );
      if (notifyResult.issue?.action === "failed") {
        throw new Error(`ensureAlarmIssue falhou: ${notifyResult.issue.error}`);
      }
      console.log(`${LOG_PREFIX} alarme registrado (issue #${notifyResult.issue?.issueNumber ?? "?"}).`);
      finalState = markNpmVersionDriftAlarmed(nextState, evaluation);
    }
  } else {
    console.log(`${LOG_PREFIX} nenhum alarme necessário (em sincronia, defasagem ainda fresca, ou par já alarmado antes).`);
  }

  // #15266 — fecha a issue de alarme de versão de disco que não é mais a
  // atual (ou todas, em sincronia). Antes, nada neste script fechava issue:
  // a #11288 (disco 2.1.310) ficou aberta ao lado da #15173 (2.1.332).
  const currentFingerprint = npmVersionDriftCurrentFingerprint(evaluation);
  if (isDryRun) {
    console.log(
      `${LOG_PREFIX} --dry-run: fecharia issue(s) abertas deste alarme com fingerprint != ${currentFingerprint ?? "(nenhum)"} — gh NÃO chamado.`,
    );
    console.log(`${LOG_PREFIX} --dry-run: cursor NÃO avançado.`);
    return;
  }
  const closeSuperseded = deps.closeSuperseded ?? ((c, f, d) => closeSupersededAlarmIssues(c, f, d));
  logSupersededClose(closeSuperseded(CHECK, currentFingerprint, cwd));

  (deps.saveState ?? ((s) => saveState(s)))(finalState);
}

/** Flags aceitas; o resto sai 1 antes de qualquer I/O, `--help` sai 0 (#12503). */
export const CLI_SPEC: CliSpec = {
  script: "scripts/npm-version-drift-alarm.ts",
  booleans: ["dry-run"],
  values: ["to", "threshold-days"],
  numeric: ["threshold-days"],
};

async function main(): Promise<void> {
  const cliExit = applyCliAction(process.argv.slice(2), CLI_SPEC);
  if (cliExit !== null) {
    process.exitCode = cliExit;
    return;
  }
  loadProjectEnv(ROOT);
  await runNpmVersionDriftAlarm(process.argv.slice(2));
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error(`${LOG_PREFIX} erro:`, e);
    process.exitCode = 1;
  });
}
