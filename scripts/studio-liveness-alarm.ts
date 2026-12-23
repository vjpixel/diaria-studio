#!/usr/bin/env node
/**
 * scripts/studio-liveness-alarm.ts (#5759)
 *
 * Task periódica: `GET http://127.0.0.1:4174/` (o Studio server, ver
 * `scripts/studio-ui/server.ts`) com timeout curto — alarma quando a porta
 * fica inacessível por 2 checks CONSECUTIVOS (não no 1º, que cobre um
 * restart normal do serviço, ~7s: `RestartSec=5` + boot do `tsx`). Fecha o
 * ponto cego confirmado no incidente 260820 (#5759): a unit
 * `diaria-studio-server.service` ficou ~15min `active/running` sem escutar
 * a porta (zumbi de restart travado) e o único sweep genérico de serviço
 * (`Diaria-Systemd-Failed-Units-Alarm`, `--state=failed`) é cego a esse
 * modo — uma unit zumbi nunca entra em `failed`.
 *
 * Lógica pura em `scripts/lib/studio-liveness-alarm.ts` — este arquivo é só
 * I/O: `fetch()` com `AbortController` (timeout), `systemctl --user
 * is-active diaria-studio-server.service` (SÓ LEITURA — ver guard abaixo),
 * envio de e-mail, dedup/criação de issue via `scripts/lib/alarm-issues.ts`.
 *
 * **GUARD (invariável, mesmo padrão dos vizinhos):** este script NUNCA
 * chama `systemctl` com `start`/`stop`/`restart`/`enable`/`disable`, e
 * NUNCA reinicia o processo do Studio server sozinho — só reporta. Religar
 * é comando de uma sessão que alcança o `300` (#16208), de propósito: reiniciar automaticamente
 * mascararia o defeito em vez de expô-lo (a issue #5759 propõe
 * explicitamente NÃO fazer isso por default).
 *
 * **Guard de máquina sem o serviço** (sessão cloud, clone fresco, ou
 * qualquer máquina onde `diaria-studio-server.service` nunca foi
 * registrado): `systemctl --user is-active` retorna "unknown" — tratado
 * como "não detectável aqui", o check HTTP nem chega a rodar, nunca vira
 * alarme falso (mesmo padrão de `gdrive-sync-alarm.ts`). Quando a unit É
 * reconhecida (`active`/`inactive`/`failed` — os 3 provam que esta máquina
 * roda o serviço), o check HTTP roda de verdade mesmo que o systemd relate
 * `active` — é justamente o caso zumbi que esta unidade existe pra pegar.
 *
 * Uso:
 *   npx tsx scripts/studio-liveness-alarm.ts                 # avalia + alarma se necessário
 *   npx tsx scripts/studio-liveness-alarm.ts --dry-run        # avalia + imprime, NÃO envia nem persiste
 *   npx tsx scripts/studio-liveness-alarm.ts --to email@x     # override do destinatário
 *   npx tsx scripts/studio-liveness-alarm.ts --port 4174      # override da porta (default STUDIO_PORT || 4174)
 *   npx tsx scripts/studio-liveness-alarm.ts --timeout-ms 5000 # override do timeout do GET (default 5000)
 *
 * Env: `~/.config/diaria/.credentials.json` com o scope `gmail.send` — só necessário pra
 * ENVIAR o alarme (mesmo requisito dos outros alarmes locais deste repo).
 *
 * Estado: `data/.studio-liveness-alarm-state.json` (streak de falhas +
 * dedup do e-mail) + `data/.studio-liveness-alarm-issues.json` (tracking de
 * issue por achado, `alarm-issues.ts`).
 */
import { existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { applyCliAction, type CliSpec, hasFlag, getArg, getIntArg, isMainModule } from "./lib/cli-args.ts";
import { runCli } from "./lib/cli-exit.ts";
import { notifyEditorForOutcomes } from "./lib/editor-notify.ts";
import { resolveEditorEmail } from "./lib/inbox-stats.ts";
import { ALARM_ACTION_LABEL } from "./lib/alarm-issues.ts";
import {
  recordStudioHttpCheck,
  markStudioLivenessAlarmed,
  emptyStudioLivenessAlarmState,
  parseSystemctlIsActiveOutput,
  type SystemdServiceState,
  buildStudioLivenessAlarmEmail,
  isAlarmingVerdict,
  type StudioHttpCheckResult,
  type StudioLivenessAlarmState,
  type StudioLivenessEvaluation,
} from "./lib/studio-liveness-alarm.ts";
import {
  planAlarmReconciliation,
  applyAlarmReconciliation,
  emptyAlarmIssuesState,
  saveAlarmIssuesState,
  saveState,
  type AlarmFinding,
  type AlarmFindingOutcome,
  type AlarmIssuesState,
  type AlarmIssueResult,
} from "./lib/alarm-issues.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DATA_DIR = resolve(ROOT, "data");
const STATE_PATH = join(DATA_DIR, ".studio-liveness-alarm-state.json");
const ALARM_ISSUES_STATE_PATH = join(DATA_DIR, ".studio-liveness-alarm-issues.json");
const PLATFORM_CONFIG_PATH = resolve(ROOT, "platform.config.json");
const LOG_PREFIX = "[studio-liveness-alarm]";
const SERVICE_UNIT = "diaria-studio-server.service";
const DEFAULT_PORT = process.env.STUDIO_PORT ?? "4174";
const DEFAULT_TIMEOUT_MS = 5000;
/** Cadência recomendada é a cada 10min (ver `scripts/lib/scheduled-tasks.ts`)
 * — 2 execuções limpas consecutivas = ~20min sem o achado, ordem de
 * grandeza compatível com a janela real do incidente de referência (~15min). */
const CLOSE_ALARM_ISSUE_AFTER_RUNS = 2;

// ─── Sinal 1: estado da unit (SÓ LEITURA) — decide se esta máquina roda o serviço ──

/** `"unknown"` = não foi possível determinar (systemctl ausente, unit não
 * encontrada) — caller trata como "não detectável aqui", nunca chega a
 * rodar o check HTTP. */
export function readStudioServiceState(execFn: typeof execFileSync = execFileSync): SystemdServiceState {
  try {
    const out = execFn("systemctl", ["--user", "is-active", SERVICE_UNIT], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    }) as unknown as string;
    return parseSystemctlIsActiveOutput(String(out ?? ""), 0);
  } catch (e: unknown) {
    const err = e as { stdout?: string };
    if (typeof err.stdout === "string") {
      return parseSystemctlIsActiveOutput(err.stdout, null);
    }
    return "unknown";
  }
}

// ─── Sinal 2: liveness HTTP ──────────────────────────────────────────────────

/** I/O — `GET http://127.0.0.1:{port}/` com timeout via `AbortController`.
 * Qualquer resposta HTTP (mesmo 4xx/5xx de APLICAÇÃO) já prova que o
 * processo está escutando a porta — é esse o único sinal que este alarme
 * mede; não distingue status de aplicação (escopo de outro alarme). */
export async function checkStudioLiveness(
  port: string,
  timeoutMs: number,
  fetchFn: typeof fetch = fetch,
): Promise<StudioHttpCheckResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    await fetchFn(`http://127.0.0.1:${port}/`, { signal: controller.signal });
    return "ok";
  } catch (e: unknown) {
    const err = e as { name?: string };
    return err?.name === "AbortError" ? "timeout" : "failure";
  } finally {
    clearTimeout(timer);
  }
}

export function toAlarmFinding(evaluation: StudioLivenessEvaluation): AlarmFinding {
  return {
    check: "studio-liveness",
    // Fingerprint estável (não inclui o número de falhas) — o mesmo achado
    // "streak de indisponibilidade em curso" continua sendo o MESMO
    // fingerprint enquanto o streak não zerar, mesmo que o e-mail já não
    // reenvie (ver `shouldSendStudioLivenessAlarm`).
    fingerprint: "unreachable",
    title: `[diar.ia.br] Studio server inacessível (${evaluation.consecutiveFailures} falhas consecutivas)`,
    body: [
      "Achado automático do alarme `Diaria-Studio-Liveness-Alarm`",
      "(`scripts/studio-liveness-alarm.ts`, #5759).",
      "",
      `\`GET http://127.0.0.1:${DEFAULT_PORT}/\` falhou ${evaluation.consecutiveFailures}x seguidas ` +
        `(última: "${evaluation.latestResult}").`,
      "",
      `A unit \`${SERVICE_UNIT}\` pode estar reportando \`active\` no systemd (zumbi de restart ` +
        "travado, ver incidente 260820 na issue) mesmo sem escutar a porta.",
      "",
      `Investigar: \`systemctl --user status ${SERVICE_UNIT}\` e ` +
        `\`journalctl --user -u ${SERVICE_UNIT} -n 80\`. Religar/reiniciar é comando que a sessão com acesso ao \`300\` roda, confere e comenta ` +
        "(#16208); este alarme nunca muta o serviço.",
      "",
      "Esta issue é criada automaticamente pelo alarme e será",
      "comentada/fechada sozinha quando o achado deixar de reproduzir por",
      `${CLOSE_ALARM_ISSUE_AFTER_RUNS} execuções consecutivas (mesmo padrão de #5112).`,
    ].join("\n"),
    // #7701 (review da PR #7726, P2): mesma classe do alarm-service-down do
    // antigo alarme do OneDrive — a condição só normaliza quando alguém religa o serviço
    // (comando de sessão, acima; #16208), então sem `alarm-acao` a issue nasce
    // `family:estado` e roteia fora-de-rodada: nenhuma overnight/develop a
    // pega, e o Studio fica no chão até alguém ler o alarme (foi o padrão do
    // #7503, 10h de baixa). Com o label, roteia pra overnight como ação.
    labels: ["bug", ALARM_ACTION_LABEL],
    priority: "P1",
    family: "estado",
  };
}

function loadState(): StudioLivenessAlarmState {
  if (!existsSync(STATE_PATH)) return emptyStudioLivenessAlarmState();
  try {
    const raw = JSON.parse(readFileSync(STATE_PATH, "utf8")) as Partial<StudioLivenessAlarmState>;
    return {
      consecutiveFailures: typeof raw.consecutiveFailures === "number" ? raw.consecutiveFailures : 0,
      alarmedThisStreak: raw.alarmedThisStreak === true,
    };
  } catch {
    return emptyStudioLivenessAlarmState();
  }
}

// saveState/saveAlarmIssuesState: consolidados em scripts/lib/alarm-issues.ts
// (#7124) — importados acima (DATA_DIR === dirname(STATE_PATH) ===
// dirname(ALARM_ISSUES_STATE_PATH), então o helper genérico é equivalente).

// loadAlarmIssuesState continua LOCAL (#7124) — diverge do padrão comum ao
// logar o parse error via console.error, não só um catch silencioso; não
// forçado para o helper genérico pra não perder o diagnóstico.
function loadAlarmIssuesState(): AlarmIssuesState {
  if (!existsSync(ALARM_ISSUES_STATE_PATH)) return emptyAlarmIssuesState();
  try {
    const raw = JSON.parse(readFileSync(ALARM_ISSUES_STATE_PATH, "utf8"));
    if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as AlarmIssuesState;
    return emptyAlarmIssuesState();
  } catch (e) {
    console.error(
      `${LOG_PREFIX} estado de alarm-issues corrompido/ilegível em ${ALARM_ISSUES_STATE_PATH} — resetando pra vazio: ${(e as Error).message}`,
    );
    return emptyAlarmIssuesState();
  }
}

/** Flags aceitas; o resto sai 1 antes de qualquer I/O, `--help` sai 0 (#12503). */
export const CLI_SPEC: CliSpec = {
  script: "scripts/studio-liveness-alarm.ts",
  booleans: ["dry-run"],
  values: ["to", "port", "timeout-ms"],
};

async function main(): Promise<void> {
  const cliExit = applyCliAction(process.argv.slice(2), CLI_SPEC);
  if (cliExit !== null) {
    process.exitCode = cliExit;
    return;
  }
  loadProjectEnv(ROOT);
  const argv = process.argv.slice(2);
  const isDryRun = hasFlag(argv, "dry-run");
  const toOverride = getArg(argv, "to");
  const portOverride = getArg(argv, "port");
  const timeoutOverride = getIntArg(argv, "timeout-ms", { min: 1 });
  const port = portOverride || DEFAULT_PORT;
  const timeoutMs = timeoutOverride ?? DEFAULT_TIMEOUT_MS;

  const serviceState = readStudioServiceState();
  if (serviceState === "unknown") {
    console.log(
      `${LOG_PREFIX} unit ${SERVICE_UNIT} não detectável nesta máquina (sessão cloud/clone fresco) — nada a checar.`,
    );
    return;
  }

  const state = loadState();
  const checkResult = await checkStudioLiveness(port, timeoutMs);
  const { nextState, evaluation } = recordStudioHttpCheck(state, checkResult);
  console.log(
    `${LOG_PREFIX} serviceState=${serviceState} check=${checkResult} verdict=${evaluation.verdict} ` +
      `consecutiveFailures=${evaluation.consecutiveFailures}`,
  );

  const alarmFindings: AlarmFinding[] = isAlarmingVerdict(evaluation.verdict) ? [toAlarmFinding(evaluation)] : [];
  const alarmState = loadAlarmIssuesState();
  const issueRefs: AlarmIssueResult[] = [];
  let allFindingOutcomes: AlarmFindingOutcome[] = [];

  if (isDryRun) {
    const actions = planAlarmReconciliation(alarmFindings, alarmState, CLOSE_ALARM_ISSUE_AFTER_RUNS);
    console.log(
      `${LOG_PREFIX} --dry-run: ${actions.length} ação(ões) de issue seriam tomadas ` +
        `(${actions.map((a) => a.kind).join(", ") || "nenhuma"}) — gh NÃO foi chamado, estado NÃO gravado.`,
    );
  } else {
    const { nextState: nextAlarmState, findingOutcomes } = applyAlarmReconciliation(alarmFindings, alarmState, {
      cwd: ROOT,
      closeAfterRuns: CLOSE_ALARM_ISSUE_AFTER_RUNS,
    });
    saveAlarmIssuesState(nextAlarmState, ALARM_ISSUES_STATE_PATH);
    allFindingOutcomes = findingOutcomes;
    for (const outcome of findingOutcomes) {
      const ref: AlarmIssueResult = {
        issueNumber: outcome.issueNumber,
        url: outcome.url,
        action: outcome.action,
        error: outcome.error,
      };
      issueRefs.push(ref);
      if (outcome.action === "failed") {
        console.error(`${LOG_PREFIX} issue não criada/reusada: ${outcome.error}`);
      } else {
        console.log(`${LOG_PREFIX} issue #${outcome.issueNumber} (${outcome.action}): ${outcome.url}`);
      }
    }
  }

  // #7960: `shouldSendStudioLivenessAlarm(evaluation, state)` gateava por
  // streak PRÓPRIO (`alarmedThisStreak`/`lastAlarmedAt`, reset quando o
  // streak zera) — o fingerprint do finding É CONSTANTE ("unreachable"),
  // então a issue fica "reused" enquanto o streak persistir e só vira
  // "created"/"reopened" no INÍCIO de um streak novo (issue fechada após
  // `CLOSE_ALARM_ISSUE_AFTER_RUNS` checks limpos) — `"dedupe-new-occurrences-only"`
  // reproduz a MESMA idempotência via o outcome da issue.
  if (isDryRun) {
    const issueLines = issueRefs.length
      ? "\n\nIssues:\n" + issueRefs.map((r) => (r.action === "failed" ? `  - falha ao criar/reusar (${r.error})` : `  - #${r.issueNumber} (${r.url})`)).join("\n")
      : "";
    const { subject, body } = buildStudioLivenessAlarmEmail(evaluation, issueLines);
    console.log(`${LOG_PREFIX} --dry-run: enviaria e-mail pra ${toOverride || resolveEditorEmail(PLATFORM_CONFIG_PATH)}:\n--- subject ---\n${subject}\n--- body ---\n${body}`);
    console.log(`${LOG_PREFIX} --dry-run: estado NÃO gravado.`);
    return;
  }
  const notifyResult = await notifyEditorForOutcomes(
    allFindingOutcomes,
    "acao",
    (qualifying) => {
      const issueLines = qualifying.length
        ? "\n\nIssues:\n" + qualifying.map((r) => (r.action === "failed" ? `  - falha ao criar/reusar (${r.error})` : `  - #${r.issueNumber} (${r.url})`)).join("\n")
        : "";
      return buildStudioLivenessAlarmEmail(evaluation, issueLines);
    },
    { cwd: ROOT, platformConfigPath: PLATFORM_CONFIG_PATH, emailTo: toOverride, legacyResendIntent: "dedupe-new-occurrences-only" },
  );
  if (notifyResult.qualifying.length === 0) {
    console.log(
      isAlarmingVerdict(evaluation.verdict)
        ? `${LOG_PREFIX} já alarmado pro mesmo streak de falhas — não reenvia.`
        : `${LOG_PREFIX} check ${checkResult === "ok" ? "ok" : "degradado mas abaixo do limiar"} — nenhum alarme necessário.`,
    );
    saveState(nextState, STATE_PATH);
    return;
  }
  if (notifyResult.emailSent) {
    // Marca alarmado só em envio CONFIRMADO — se o push falhar, não avança
    // (mesmo racional do `sem try/catch` pré-#7960: envio falho não é
    // "editor já avisado").
    console.log(`${LOG_PREFIX} e-mail de alarme enviado.`);
    saveState(markStudioLivenessAlarmed(nextState), STATE_PATH);
  } else {
    console.error(`${LOG_PREFIX} falha ao enviar e-mail: ${notifyResult.emailError}`);
    saveState(nextState, STATE_PATH);
  }
}

if (isMainModule(import.meta.url)) {
  // #9911: grava process.exitCode em vez de process.exit — no Windows (Node 24) o exit logo após um fetch sai 127.
  runCli(main, { onError: (e) => console.error(`${LOG_PREFIX} erro:`, e) });
}
