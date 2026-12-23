#!/usr/bin/env node
/**
 * scripts/systemd-failed-units-alarm.ts (#5563 follow-up)
 *
 * Task periódica: varre `systemctl --user list-units 'diaria-*.service'
 * --state=failed` (mais as units de `SYSTEMD_ALARM_EXTRA_UNITS`, por nome,
 * #14475) e alarma se qualquer uma estiver em estado `failed`. Sweep GENÉRICO — cobre de graça as ~34 tasks do registro
 * (`scripts/lib/scheduled-tasks.ts`) em vez de um alarme artesanal por task.
 *
 * Lógica pura em `scripts/lib/systemd-failed-units-alarm.ts` — este arquivo
 * é só I/O: `systemctl --user list-units` + `systemctl --user show` por unit
 * falha (SÓ LEITURA — ver guard abaixo), envio de e-mail, dedup/criação de
 * issue via `scripts/lib/alarm-issues.ts`.
 *
 * **Campos diagnósticos no corpo da issue (#5963).** Pra cada unit falha,
 * `readUnitDiagnosticFields` roda `systemctl --user show <unit>
 * --property={allowlist fechada}` e captura só `Result`, `ExecMainStatus`,
 * `NRestarts`, `ActiveEnterTimestamp`, `InactiveEnterTimestamp`,
 * `InvocationID` — todos enum/inteiro/timestamp/UUID, nunca texto livre.
 * Este repo é PÚBLICO: colar `journalctl` bruto no corpo vazaria resposta
 * de API/e-mail de assinante/token. Validação de forma por propriedade
 * (`isValidUnitDiagnosticValue`) é a 2ª barreira — valor que não bate o
 * formato esperado é descartado, nunca repassado cego. Com `InvocationID`
 * disponível, a instrução de investigação vira
 * `journalctl --user _SYSTEMD_INVOCATION_ID=<id>` (journal da execução
 * específica, recuperável mesmo depois de outras rodadas).
 *
 * **GUARD (invariável):** este script NUNCA chama `systemctl` com
 * `start`/`stop`/`restart`/`enable`/`disable` — só `list-units`/`show`
 * (leitura). Religar um serviço falho fica fora do alarme: é comando de uma
 * sessão que alcança o `300` (#16208).
 *
 * **Guard de máquina sem systemd `--user`** (sessão cloud, clone fresco, ou
 * qualquer máquina sem `systemctl`): a chamada falha com ENOENT — tratado
 * como "nenhuma unit falha detectável nesta máquina", nunca como alarme
 * (fail-soft honesto, mesmo padrão de `gdrive-sync-alarm.ts`).
 *
 * Uso:
 *   npx tsx scripts/systemd-failed-units-alarm.ts               # avalia + alarma se necessário
 *   npx tsx scripts/systemd-failed-units-alarm.ts --dry-run      # avalia + imprime, NÃO envia nem persiste
 *   npx tsx scripts/systemd-failed-units-alarm.ts --to email@x   # override do destinatário
 *
 * Env: `~/.config/diaria/.credentials.json` com o scope `gmail.send` — só necessário pra
 * ENVIAR o alarme (mesmo requisito dos outros alarmes locais deste repo).
 *
 * Estado: `data/.systemd-failed-units-alarm-state.json` (dedup do e-mail) +
 * `data/.systemd-failed-units-alarm-issues.json` (tracking de issue por
 * achado, `alarm-issues.ts`).
 */
import { existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { applyCliAction, type CliSpec, hasFlag, getArg, isMainModule } from "./lib/cli-args.ts";
import { notifyEditorForOutcomes, shouldPersistAlarmedState } from "./lib/editor-notify.ts";
import { resolveEditorEmail } from "./lib/inbox-stats.ts";
import {
  parseSystemctlListUnitsFailedOutput,
  evaluateSystemdFailedUnits,
  shouldSendSystemdFailedUnitsAlarm,
  markSystemdFailedUnitsAlarmed,
  emptySystemdFailedUnitsAlarmState,
  buildSystemdFailedUnitsAlarmEmail,
  isAlarmingVerdict,
  parseUnitDiagnosticShowOutput,
  formatUnitDiagnosticFieldsTable,
  buildUnitInvestigationCommand,
  buildSimultaneousFailuresNote,
  buildCorrelationComment,
  indeterminateTrackedUnits,
  parseActiveStateShowOutput,
  UNIT_DIAGNOSTIC_PROPERTIES,
  SYSTEMD_ALARM_UNIT_PATTERNS,
  extraAlarmUnit,
  alarmPriorityForUnit,
  type SystemdFailedUnitsAlarmState,
  type SystemdFailedUnitsEvaluation,
  type UnitDiagnosticFields,
} from "./lib/systemd-failed-units-alarm.ts";
import {
  planAlarmReconciliation,
  applyAlarmReconciliation,
  emptyAlarmIssuesState,
  defaultAlarmGhRun,
  saveAlarmIssuesState,
  saveState,
  type AlarmAllowlistEntry,
  type AlarmFinding,
  type AlarmIssuesState,
  type AlarmIssueResult,
  type AlarmFindingOutcome,
  type GhRunFn,
} from "./lib/alarm-issues.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DATA_DIR = resolve(ROOT, "data");
const STATE_PATH = join(DATA_DIR, ".systemd-failed-units-alarm-state.json");
const ALARM_ISSUES_STATE_PATH = join(DATA_DIR, ".systemd-failed-units-alarm-issues.json");
const PLATFORM_CONFIG_PATH = resolve(ROOT, "platform.config.json");
const LOG_PREFIX = "[systemd-failed-units-alarm]";
/** Cadência recomendada é a cada 2h (ver scripts/lib/scheduled-tasks.ts) —
 * 2 execuções limpas consecutivas = ~4h sem o achado, ordem de grandeza
 * consistente com os outros alarmes de cadência curta do repo
 * (`clarice-guardrail-alarm.ts`, 4h, também usa 2). */
const CLOSE_ALARM_ISSUE_AFTER_RUNS = 2;

/** `null` = não foi possível consultar (systemctl ausente/erro qualquer) —
 * caller trata como "nenhuma unit falha detectável", nunca como alarme. */
export function readFailedUnitNames(execFn: typeof execFileSync = execFileSync): string[] | null {
  try {
    const out = execFn(
      "systemctl",
      ["--user", "list-units", ...SYSTEMD_ALARM_UNIT_PATTERNS, "--state=failed", "--plain", "--no-legend"],
      { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] },
    ) as unknown as string;
    return parseSystemctlListUnitsFailedOutput(String(out ?? ""));
  } catch (e: unknown) {
    const err = e as { status?: number | null; stdout?: string };
    // Lista vazia (nenhuma unit failed) faz `systemctl list-units` sair com
    // status != 0 em algumas versões, mas ainda escreve o (não-)resultado em
    // stdout — mesmo padrão de `gdrive-sync-alarm.ts` (is-active). Só
    // trata como "não foi possível consultar" quando nem stdout veio.
    if (typeof err.stdout === "string") {
      return parseSystemctlListUnitsFailedOutput(err.stdout);
    }
    return null;
  }
}

/** `null` = não foi possível consultar (systemctl ausente/erro qualquer) —
 * caller trata como "sem campos diagnósticos", nunca como alarme extra ou
 * falha do sweep (fail-soft honesto, mesmo padrão de `readFailedUnitNames`
 * acima). SÓ LEITURA — `systemctl show` nunca muta o serviço. */
export function readUnitDiagnosticFields(
  unitName: string,
  execFn: typeof execFileSync = execFileSync,
): UnitDiagnosticFields | null {
  try {
    const out = execFn(
      "systemctl",
      ["--user", "show", unitName, `--property=${UNIT_DIAGNOSTIC_PROPERTIES.join(",")}`],
      { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] },
    ) as unknown as string;
    return parseUnitDiagnosticShowOutput(String(out ?? ""));
  } catch {
    return null;
  }
}

/** #10062 item 2 — `ActiveState` atual da unit (`null` = não consultável).
 * SÓ LEITURA, mesmo guard de `readUnitDiagnosticFields`. */
export function readUnitActiveState(
  unitName: string,
  execFn: typeof execFileSync = execFileSync,
): string | null {
  try {
    const out = execFn("systemctl", ["--user", "show", unitName, "--property=ActiveState"], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    }) as unknown as string;
    return parseActiveStateShowOutput(String(out ?? ""));
  } catch {
    return null;
  }
}

const SYSTEMD_ALARM_CHECK = "systemd-failed-units";

/**
 * #10062 item 2 (ciclo da #9310) — units rastreadas com issue aberta que
 * sumiram da lista de failed mas estão EXECUTANDO agora viram entries de
 * "allowlist desta execução": `planAlarmReconciliation` congela a entry
 * (nem `comment_resolved`, nem avanço de streak, nem `close`) até uma
 * execução que veja o resultado final. Reusa o congelamento da allowlist
 * (#5364) em vez de um 2º mecanismo — a entry só vale nesta execução, nunca
 * é persistida.
 */
export function buildIndeterminateAllowlist(
  alarmState: AlarmIssuesState,
  failedUnits: readonly string[],
  readActiveState: (unit: string) => string | null,
  today: string,
): AlarmAllowlistEntry[] {
  const prefix = `${SYSTEMD_ALARM_CHECK}:`;
  const trackedOpen = Object.entries(alarmState)
    .filter(([key, entry]) => key.startsWith(prefix) && !entry.closedAt)
    .map(([key]) => key.slice(prefix.length));
  return indeterminateTrackedUnits(trackedOpen, failedUnits, readActiveState).map((unit) => ({
    check: SYSTEMD_ALARM_CHECK,
    fingerprint: unit,
    reason: "unit executando agora — ausência da lista de failed é indeterminada nesta execução (#10062)",
    accepted_at: today,
    ref_issue: "#10062",
  }));
}

export function toAlarmFinding(
  unitName: string,
  diagnosticFields: UnitDiagnosticFields | null = null,
  allFailedUnits: readonly string[] = [],
): AlarmFinding {
  const fields = diagnosticFields ?? {};
  const table = formatUnitDiagnosticFieldsTable(fields);
  const investigationCmd = buildUnitInvestigationCommand(unitName, fields);
  // #6788 — lista as OUTRAS units failed na mesma execução (nomes; os
  // números das issues ainda não existem neste ponto — ver
  // `postCorrelationComments` abaixo, que cross-linka por NÚMERO depois que
  // todas as issues desta execução foram criadas/reusadas).
  const simultaneousNote = buildSimultaneousFailuresNote(unitName, allFailedUnits);
  const extra = extraAlarmUnit(unitName);
  return {
    check: SYSTEMD_ALARM_CHECK,
    fingerprint: unitName,
    title: `[diar.ia.br] systemd unit falhou: ${unitName}`,
    body: [
      "Achado automático do alarme `Diaria-Systemd-Failed-Units-Alarm`",
      "(`scripts/systemd-failed-units-alarm.ts`, #5563 follow-up, campos diagnósticos #5963, correlação #6788).",
      "",
      `A unit systemd --user \`${unitName}\` está em estado \`failed\`.`,
      ...(extra ? ["", `Unit fora do prefixo \`diaria-\`, vigiada por nome: ${extra.reason}.`] : []),
      ...(table
        ? [
            "",
            "Campos capturados no momento do achado" +
              " (`systemctl --user show`, allowlist fechada — nunca texto livre):",
            "",
            table,
          ]
        : []),
      ...(simultaneousNote ? ["", simultaneousNote] : []),
      "",
      `Investigar: \`${investigationCmd}\` e ` +
        `\`systemctl --user status ${unitName}\`. Religar/reiniciar é comando que a sessão com acesso ao \`300\` roda, confere e comenta ` +
        "(#16208); este alarme nunca muta o serviço.",
      "",
      "Exceção: se a unit envia ou publica (ex.: `diaria-clarice-novos` dispara campanha), religar conta " +
        "como envio: perguntar ao editor antes.",
      "",
      "Esta issue é criada automaticamente pelo alarme e será",
      "comentada/fechada sozinha quando o achado deixar de reproduzir por",
      `${CLOSE_ALARM_ISSUE_AFTER_RUNS} execuções consecutivas (mesmo padrão de #5112).`,
    ].join("\n"),
    labels: ["bug"],
    priority: alarmPriorityForUnit(unitName),
    family: "estado",
  };
}

/**
 * #6788 — depois que TODAS as issues desta execução foram
 * criadas/reusadas (`findingOutcomes` já tem `issueNumber` resolvido pra
 * cada unit), cross-linka por NÚMERO cada issue com as demais units failed
 * na mesma execução: um comentário em cada issue listando `#NNNN
 * (unit-nome)` das outras. Só roda quando ≥2 units falharam nesta execução
 * (nada a correlacionar com 1 só) — I/O, não pura (por isso vive aqui, não
 * em `lib/systemd-failed-units-alarm.ts`, que só monta o TEXTO via
 * `buildCorrelationComment`).
 *
 * Best-effort/fail-soft: uma falha em `gh issue comment` pra uma issue não
 * impede a tentativa nas demais — cada uma é logada, nenhuma lança.
 */
export function postCorrelationComments(
  findingOutcomes: readonly AlarmFindingOutcome[],
  cwd: string,
  run: GhRunFn = defaultAlarmGhRun,
): void {
  const resolved = findingOutcomes.filter(
    (o): o is AlarmFindingOutcome & { issueNumber: number } =>
      typeof o.issueNumber === "number" && o.action !== "failed",
  );
  if (resolved.length < 2) return;

  for (const outcome of resolved) {
    const siblings = resolved
      .filter((o) => o.issueNumber !== outcome.issueNumber)
      .map((o) => ({ unit: o.fingerprint, issueNumber: o.issueNumber }));
    const comment = buildCorrelationComment(siblings);
    if (!comment) continue;
    const res = run(["issue", "comment", String(outcome.issueNumber), "--body", comment], cwd);
    if (res.status !== 0) {
      console.error(
        `${LOG_PREFIX} falha ao postar comentário de correlação (#6788) em #${outcome.issueNumber}: ${res.stderr.trim() || `status ${res.status}`}`,
      );
    }
  }
}

function loadState(): SystemdFailedUnitsAlarmState {
  if (!existsSync(STATE_PATH)) return emptySystemdFailedUnitsAlarmState();
  try {
    const raw = JSON.parse(readFileSync(STATE_PATH, "utf8")) as Partial<SystemdFailedUnitsAlarmState>;
    const lastAlarmedUnits = Array.isArray(raw.lastAlarmedUnits)
      ? raw.lastAlarmedUnits.filter((u): u is string => typeof u === "string")
      : null;
    // #5978 — `lastAlarmedAt` ausente (state persistido antes desta unidade)
    // vira `null`; `shouldSendSystemdFailedUnitsAlarm` trata isso como
    // "dedup expirado" (reenvia), não como bloqueio silencioso.
    const lastAlarmedAt = typeof raw.lastAlarmedAt === "string" ? raw.lastAlarmedAt : null;
    return { lastAlarmedUnits, lastAlarmedAt };
  } catch {
    return emptySystemdFailedUnitsAlarmState();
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

// `shouldPersistAlarmedState` (#7960, achado do review da PR #8363) foi
// PROMOVIDA pra `scripts/lib/editor-notify.ts` na fatia 6 da mesma issue,
// quando `worker-drift-check.ts` precisou da mesma decisão — a armadilha
// ("`notifyEditorForOutcomes` nunca lança, então gravar o cursor
// incondicionalmente congela o TTL mesmo sem nada ter chegado ao editor")
// é da MIGRAÇÃO inteira, não deste script. Re-exportada aqui porque
// `test/systemd-failed-units-alarm.test.ts` a importa deste módulo.
export { shouldPersistAlarmedState };

/** Flags aceitas; o resto sai 1 antes de qualquer I/O, `--help` sai 0 (#12503). */
export const CLI_SPEC: CliSpec = {
  script: "scripts/systemd-failed-units-alarm.ts",
  booleans: ["dry-run"],
  values: ["to"],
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

  const failedUnits = readFailedUnitNames();
  if (failedUnits === null) {
    console.log(`${LOG_PREFIX} systemctl indisponível nesta máquina (sessão cloud/sem systemd --user) — nada a checar.`);
    return;
  }

  const evaluation: SystemdFailedUnitsEvaluation = evaluateSystemdFailedUnits(failedUnits);
  console.log(
    `${LOG_PREFIX} verdict=${evaluation.verdict} failedUnits=[${evaluation.failedUnits.join(", ")}]`,
  );

  const state = loadState();
  const alarmFindings: AlarmFinding[] = isAlarmingVerdict(evaluation.verdict)
    ? evaluation.failedUnits.map((unit) => toAlarmFinding(unit, readUnitDiagnosticFields(unit), evaluation.failedUnits))
    : [];
  const alarmState = loadAlarmIssuesState();
  const indeterminate = buildIndeterminateAllowlist(
    alarmState,
    evaluation.failedUnits,
    (unit) => {
      const activeState = readUnitActiveState(unit);
      // #10066 review — leitura que falhou congela a entry (fail-soft na
      // direção de não fechar); sem este log, uma falha persistente deixaria
      // a issue aberta para sempre sem nenhum sinal do porquê.
      if (activeState === null) {
        console.warn(
          `${LOG_PREFIX} \`systemctl --user show ${unit} --property=ActiveState\` falhou ou veio sem ActiveState — entry congelada nesta execução.`,
        );
      }
      return activeState;
    },
    new Date().toISOString().slice(0, 10),
  );
  if (indeterminate.length > 0) {
    console.log(
      `${LOG_PREFIX} executando agora (ausência indeterminada, streak congelado): ${indeterminate.map((e) => e.fingerprint).join(", ")}`,
    );
  }
  const issueRefs: AlarmIssueResult[] = [];
  let findingOutcomes: AlarmFindingOutcome[] = [];
  // #6788/#7960 — mesmo gate do e-mail (dedup por CONJUNTO + expiração
  // #5978): só cross-linka issues por comentário quando este É um alarme
  // NOVO (conjunto mudou ou dedup expirou) — nunca a cada execução enquanto
  // o mesmo conjunto de units segue failed, senão o comentário de
  // correlação reapareceria em loop a cada 2h sem nada de novo pra dizer.
  //
  // Este gate NÃO migra para `legacyResendIntent: "dedupe-new-occurrences-only"`
  // (o default dos outros ~13 remetentes já migrados, #7960 fatia 4): ele
  // tem um componente de reenvio PERIÓDICO (`ALARM_DEDUP_EXPIRY_MS`, 6h)
  // independente do conjunto de units mudar — a mesma classe de alarme
  // "resend enquanto não resolvido" que a docstring de `LegacyResendIntent`
  // (editor-notify.ts) nomeia para `on-hold-vencimento-alarm.ts`/
  // `route-marker-staleness-alarm.ts`. Trocar para dedupe-only silenciaria
  // este alarme P1 depois do 1º e-mail enquanto a unit continuasse failed —
  // pior que o duplicado que a #7957 corrige. Por isso o gate CUSTOM
  // (`shouldSendSystemdFailedUnitsAlarm`) permanece intocado, decidindo
  // SE emails; quando decide que sim, `notifyEditorForOutcomes` abaixo usa
  // `"resend-every-run"` (todo outcome não-`failed` qualifica) porque o
  // gate externo já fez a dedup de verdade.
  const shouldAlarmNow = shouldSendSystemdFailedUnitsAlarm(evaluation, state);

  if (isDryRun) {
    const actions = planAlarmReconciliation(alarmFindings, alarmState, CLOSE_ALARM_ISSUE_AFTER_RUNS, indeterminate);
    console.log(
      `${LOG_PREFIX} --dry-run: ${actions.length} ação(ões) de issue seriam tomadas ` +
        `(${actions.map((a) => a.kind).join(", ") || "nenhuma"}) — gh NÃO foi chamado, estado NÃO gravado.`,
    );
  } else {
    const { nextState, findingOutcomes: outcomes } = applyAlarmReconciliation(alarmFindings, alarmState, {
      cwd: ROOT,
      closeAfterRuns: CLOSE_ALARM_ISSUE_AFTER_RUNS,
      allowlist: indeterminate,
    });
    findingOutcomes = outcomes;
    saveAlarmIssuesState(nextState, ALARM_ISSUES_STATE_PATH);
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

    if (shouldAlarmNow) {
      postCorrelationComments(findingOutcomes, ROOT);
    }
  }

  if (!shouldAlarmNow) {
    console.log(
      isAlarmingVerdict(evaluation.verdict)
        ? `${LOG_PREFIX} já alarmado pro mesmo conjunto de units nesta invocação anterior — não reenvia.`
        : `${LOG_PREFIX} nenhuma unit failed — nenhum alarme necessário.`,
    );
    return;
  }

  const issueLines = issueRefs.length
    ? "\n\nIssues:\n" +
      issueRefs
        .map((r) => (r.action === "failed" ? `  - falha ao criar/reusar (${r.error})` : `  - #${r.issueNumber} (${r.url})`))
        .join("\n")
    : "";
  const { subject, body } = buildSystemdFailedUnitsAlarmEmail(evaluation, issueLines);
  if (isDryRun) {
    const to = toOverride || resolveEditorEmail(PLATFORM_CONFIG_PATH);
    console.log(`${LOG_PREFIX} --dry-run: enviaria e-mail pra ${to}:\n--- subject ---\n${subject}\n--- body ---\n${body}`);
    console.log(`${LOG_PREFIX} --dry-run: estado NÃO gravado.`);
    return;
  }
  const result = await notifyEditorForOutcomes(findingOutcomes, "acao", () => ({ subject, body }), {
    cwd: ROOT,
    platformConfigPath: PLATFORM_CONFIG_PATH,
    emailTo: toOverride,
    legacyResendIntent: "resend-every-run",
  });

  const anyIssueSucceeded = findingOutcomes.some((o) => o.action !== "failed");
  if (shouldPersistAlarmedState({ anyIssueSucceeded, qualifyingCount: result.qualifying.length, emailSent: result.emailSent })) {
    saveState(markSystemdFailedUnitsAlarmed(evaluation.failedUnits), STATE_PATH);
  } else {
    console.error(`${LOG_PREFIX} estado NÃO gravado (retry na próxima execução) — ${anyIssueSucceeded ? "push falhou" : "gh falhou pra todos os achados desta execução"}.`);
  }

  if (result.emailSent) {
    console.log(`${LOG_PREFIX} e-mail de alarme enviado.`);
  } else if (!anyIssueSucceeded) {
    console.error(`${LOG_PREFIX} gh falhou pra todos os achados — nenhuma issue criada/atualizada, nenhum e-mail tentado.`);
  } else if (result.qualifying.length > 0) {
    console.error(`${LOG_PREFIX} falha ao enviar e-mail: ${result.emailError}`);
  } else {
    console.log(`${LOG_PREFIX} política '${result.emailPolicy}': nenhum e-mail necessário sob a política vigente.`);
  }
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error(`${LOG_PREFIX} erro:`, e);
    process.exit(1);
  });
}
