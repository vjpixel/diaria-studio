#!/usr/bin/env node
/**
 * scripts/kit-subscriber-limit-alarm.ts (#7362)
 *
 * Alarme agendado: lê o teto de assinantes do plano Kit (`subscriber_limit`,
 * `GET /v4/account` via `getKitAccount`) × a contagem de assinantes ATIVOS
 * (`listAllKitSubscribers(config, {status: "active"})`), e alarma quando a
 * OCUPAÇÃO (`ativos / subscriber_limit`) cruza
 * `DEFAULT_KIT_SUBSCRIBER_ALARM_THRESHOLD_PCT` (85%, decisão do editor #7362,
 * comentário de 03/09/2026 18:55Z — ver docstring de
 * `scripts/lib/kit-subscriber-limit-alarm.ts`). Limiar PERCENTUAL, não
 * contagem absoluta — atravessa qualquer virada de plano (o gatilho original
 * desta issue) sem precisar recalibrar código.
 *
 * Antes desta unidade, NENHUM script do repo lia `subscriber_limit` — o teto
 * do plano era invisível pra toda a maquinaria de guard/alarme, achado na
 * auditoria de pré-voo de mídia paga do #7362.
 *
 * Mesmo molde de `scripts/kit-doi-orphan-guard.ts`: este arquivo faz só I/O
 * (2 chamadas REST Kit + e-mail + issue via `scripts/lib/alarm-issues.ts`);
 * toda a decisão (threshold, latch de idempotência, corpo do e-mail) é pura
 * e testada em `scripts/lib/kit-subscriber-limit-alarm.ts`.
 *
 * ## Uso
 *
 *   npx tsx scripts/kit-subscriber-limit-alarm.ts               # avalia + persiste + alarma se NOVO cruzamento
 *   npx tsx scripts/kit-subscriber-limit-alarm.ts --dry-run      # avalia + imprime, NÃO persiste nem alarma
 *   npx tsx scripts/kit-subscriber-limit-alarm.ts --to email@x   # override do destinatário
 *
 * ## Config/env
 *
 * `KIT_API_KEY` (leitura, `scripts/lib/kit-config.ts`) — mesma key dos
 * demais scripts REST Kit deste repo, nunca escrita: este script só chama
 * `GET /v4/account` e `GET /v4/subscribers` (ambos LEITURA).
 *
 * `~/.config/diaria/.credentials.json` com o scope `gmail.send` — só necessário quando
 * há um cruzamento NOVO pra de fato enviar o e-mail (mesmo requisito dos
 * outros alarmes locais deste repo).
 *
 * ## Guard de publicação
 *
 * Só LEITURA contra o Kit. Nenhuma escrita, nenhuma mudança de plano — nada
 * aqui decide sozinho subir de degrau ou capar o teste pago (decisão
 * EXPLICITAMENTE recusada pelo editor na issue #7362, "decidir na hora").
 * Não executado ao vivo nesta unidade (worktree isolado, sem `KIT_API_KEY`
 * real garantida) — validado via testes com `kitFetch`/`fetch` mockado.
 *
 * Como os outros alarmes locais deste repo, o registro na task
 * (`scripts/lib/scheduled-tasks.ts` → `Diaria-Kit-Subscriber-Limit-Alarm`)
 * nasce DECLARADO — armar via `scripts/setup-systemd-timers.ts` na checkout
 * compartilhada (`300`) é ação POSTERIOR do editor.
 */
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { applyCliAction, type CliSpec, hasFlag, getArg, isMainModule } from "./lib/cli-args.ts";
import { listAllKitSubscribers } from "./lib/kit-subscribers.ts";
import { getKitAccount } from "./lib/kit-client.ts";
import { resolveKitConfig } from "./lib/kit-config.ts";
import {
  evaluateKitSubscriberLimitAlarm,
  buildKitSubscriberLimitAlarmEmail,
  KIT_SUBSCRIBER_LIMIT_FINDING_KEY,
  kitSubscriberLimitSeverity,
  type KitSubscriberLimitEvaluation,
} from "./lib/kit-subscriber-limit-alarm.ts";
import { notifyEditorForOutcomes } from "./lib/editor-notify.ts";
import {
  planAlarmReconciliation,
  applyAlarmReconciliation,
  loadAlarmIssuesState,
  saveAlarmIssuesState,
  type AlarmFinding,
} from "./lib/alarm-issues.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ALARM_ISSUES_STATE_PATH = resolve(ROOT, "data", "kit-subscriber-limit-alarm", "alarm-issues.json");
const PLATFORM_CONFIG_PATH = resolve(ROOT, "platform.config.json");
const LOG_PREFIX = "[kit-subscriber-limit-alarm]";
/** Task roda de 4 em 4h (mesma cadência de `Diaria-Clarice-Guardrail-Alarm`/
 *  `Diaria-Brevo-Diaria-Guardrail`) — 2 execuções limpas consecutivas = ~8h
 *  sem o threshold cruzado antes de fechar a issue automaticamente, mesmo
 *  valor default do resto do repo (`CLOSE_ALARM_ISSUE_AFTER_RUNS`). */
const CLOSE_ALARM_ISSUE_AFTER_RUNS = 2;

// ─── Estado (#7960) ─────────────────────────────────────────────────────────
//
// `data/kit-subscriber-limit-alarm/state.json` (latch `alarmed`/
// `loadState`/`saveState`, #7368) removido — o latch existia SÓ pra
// idempotência do e-mail (`shouldAlarmKitSubscriberLimit`/
// `advanceKitSubscriberLimitAlarmState`, `scripts/lib/kit-subscriber-limit-alarm.ts`,
// mantidos lá e testados lá, mas não mais chamados por este script). Migrado
// pro portão `notifyEditorForOutcomes`: severidade `"acao"` — só cria/reusa
// a issue, nunca manda e-mail sob `notifications.email_policy:
// "urgent_only"`. Sob `"legacy"`, `legacyResendIntent:
// "dedupe-new-occurrences-only"` preserva o comportamento histórico: o
// fingerprint é a chave FIXA `KIT_SUBSCRIBER_LIMIT_FINDING_KEY` enquanto o
// threshold seguir cruzado — reexecução consecutiva reusa a issue (`action:
// "reused"`) e não deve re-emitir e-mail, era esse o dedup que `alarmed`
// fazia antes.

/** Converte a avaliação no `AlarmFinding` que `scripts/lib/alarm-issues.ts`
 *  consome — array de 0 ou 1 (não `triggered` → nenhum finding, mesma
 *  convenção de "achado" do resto do repo: ausência = resolvido, o próprio
 *  `alarm-issues.ts` fecha a issue depois de `CLOSE_ALARM_ISSUE_AFTER_RUNS`
 *  execuções limpas consecutivas). */
export function toAlarmFindings(evaluation: KitSubscriberLimitEvaluation): AlarmFinding[] {
  if (!evaluation.triggered) return [];
  const thresholdDisplay = `${Math.round(evaluation.thresholdPct * 100)}%`;
  const occupancyDisplay = `${Math.round(evaluation.occupancyPct * 100)}%`;
  return [
    {
      check: KIT_SUBSCRIBER_LIMIT_FINDING_KEY,
      fingerprint: KIT_SUBSCRIBER_LIMIT_FINDING_KEY,
      family: "estado",
      title: `[diar.ia.br] Kit: ${evaluation.activeCount} assinantes ativos (${occupancyDisplay}) cruzou o alarme de ${thresholdDisplay} do teto do plano (${evaluation.subscriberLimit})`,
      body: [
        "Achado automático do alarme `Diaria-Kit-Subscriber-Limit-Alarm`",
        "(`scripts/kit-subscriber-limit-alarm.ts`).",
        "",
        `Assinantes ativos: ${evaluation.activeCount} | ocupação: ${occupancyDisplay} | ` +
          `threshold de alarme: ${thresholdDisplay} | teto do plano (subscriber_limit): ` +
          `${evaluation.subscriberLimit} | margem restante: ${evaluation.remainingToLimit}.`,
        "",
        "Decisão do editor (#7362, comentário de 03/09/2026 18:55Z): limiar",
        "PERCENTUAL sobre o subscriber_limit lido da API — não subir de degrau",
        "preventivamente nem capar o teste.",
        "",
        "Esta issue é criada automaticamente pelo alarme e será",
        "comentada/fechada sozinha quando a ocupação cair de volta abaixo do",
        `threshold por ${CLOSE_ALARM_ISSUE_AFTER_RUNS} execuções consecutivas (mesmo padrão de #5112).`,
      ].join("\n"),
      labels: ["bug"],
      priority: "P1",
    },
  ];
}

// ─── main ───────────────────────────────────────────────────────────────────

/** Flags aceitas; o resto sai 1 antes de qualquer I/O, `--help` sai 0 (#12503). */
export const CLI_SPEC: CliSpec = {
  script: "scripts/kit-subscriber-limit-alarm.ts",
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

  const kitConfigResult = resolveKitConfig();
  if (!kitConfigResult.ok) {
    console.log(`${LOG_PREFIX} ${kitConfigResult.reason} — nada a checar.`);
    return;
  }
  const kitConfig = kitConfigResult.config;

  const [account, activeSubscribers] = await Promise.all([
    getKitAccount(kitConfig),
    listAllKitSubscribers(kitConfig, { status: "active" }),
  ]);

  const evaluation = evaluateKitSubscriberLimitAlarm(activeSubscribers.length, account.subscriber_limit);
  console.log(
    `${LOG_PREFIX} ativos=${evaluation.activeCount} ocupacao=${Math.round(evaluation.occupancyPct * 100)}% ` +
      `threshold=${Math.round(evaluation.thresholdPct * 100)}% ` +
      `subscriber_limit=${evaluation.subscriberLimit} (plano ${account.plan_type || "?"}) ` +
      `triggered=${evaluation.triggered} margem=${evaluation.remainingToLimit}`,
  );

  // Reconcilia issue ANTES de montar o e-mail (o e-mail cita a issue), mesmo
  // padrão de kit-doi-orphan-guard.ts. Roda toda execução não-dry-run.
  // #7960: o e-mail (abaixo) é decidido a partir do OUTCOME desta
  // reconciliação (`notifyEditorForOutcomes`), não mais do latch `alarmed`.
  const alarmFindings = toAlarmFindings(evaluation);
  const alarmState = loadAlarmIssuesState(ALARM_ISSUES_STATE_PATH);

  if (isDryRun) {
    const actions = planAlarmReconciliation(alarmFindings, alarmState, CLOSE_ALARM_ISSUE_AFTER_RUNS);
    console.log(
      `${LOG_PREFIX} --dry-run: ${actions.length} ação(ões) de issue seriam tomadas ` +
        `(${actions.map((a) => a.kind).join(", ") || "nenhuma"}) — gh NÃO foi chamado, e-mail NÃO avaliado.`,
    );
    return;
  }

  const { nextState, findingOutcomes } = applyAlarmReconciliation(alarmFindings, alarmState, {
    cwd: ROOT,
    closeAfterRuns: CLOSE_ALARM_ISSUE_AFTER_RUNS,
  });
  saveAlarmIssuesState(nextState, ALARM_ISSUES_STATE_PATH);
  for (const o of findingOutcomes) {
    if (o.action === "failed") {
      console.error(`${LOG_PREFIX} issue não criada/reusada: ${o.error}`);
    } else {
      console.log(`${LOG_PREFIX} issue #${o.issueNumber} (${o.action}): ${o.url}`);
    }
  }

  if (findingOutcomes.length === 0) {
    console.log(`${LOG_PREFIX} nenhum e-mail necessário (abaixo do threshold).`);
    return;
  }

  const result = await notifyEditorForOutcomes(
    findingOutcomes,
    kitSubscriberLimitSeverity(evaluation),
    (qualifying) => buildKitSubscriberLimitAlarmEmail(evaluation, new Date(), qualifying[0]),
    {
      cwd: ROOT,
      platformConfigPath: PLATFORM_CONFIG_PATH,
      emailTo: toOverride,
      // #8271: fingerprint FIXO (KIT_SUBSCRIBER_LIMIT_FINDING_KEY) enquanto
      // o threshold seguir cruzado — 1 e-mail por episódio de cruzamento,
      // não reenvio periódico deliberado. Reexecução consecutiva reusa a
      // issue (`action: "reused"`) e não deve re-emitir e-mail sob
      // `email_policy: "legacy"` — era esse o dedup que o latch `alarmed`
      // fazia antes.
      legacyResendIntent: "dedupe-new-occurrences-only",
    },
  );
  if (result.qualifying.length === 0) {
    console.log(`${LOG_PREFIX} política '${result.emailPolicy}': nenhum e-mail necessário pra este outcome.`);
  } else if (result.emailSent) {
    console.log(`${LOG_PREFIX} e-mail de alarme enviado.`);
  } else {
    console.error(`${LOG_PREFIX} falha ao enviar e-mail: ${result.emailError}`);
  }
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error(`${LOG_PREFIX} erro:`, e);
    process.exitCode = 1;
  });
}
