#!/usr/bin/env node
/**
 * scripts/meta-capi-staleness-alarm.ts (#7776, follow-up do #5504)
 *
 * Task diária (DECLARADA, NÃO ARMADA — ver `scripts/lib/scheduled-tasks.ts`,
 * `Diaria-Meta-Capi-Staleness-Alarm`): compara `server_last_fired_time` do
 * dataset (pixel) `1285191740325112` da Meta contra `now` e alarma quando
 * passar de `DEFAULT_CAPI_STALENESS_THRESHOLD_DAYS` dias sem disparar —
 * fecha o gap descrito na issue: a CAPI é fail-soft por design
 * (`scripts/lib/shared/meta-capi.ts`), então token ausente/inválido nunca
 * quebra um cadastro, mas também nunca deixou rastro nenhum até este
 * alarme existir.
 *
 * Lógica pura + leitura de rede injetável em `scripts/lib/meta-capi-staleness.ts`
 * — este arquivo é só I/O: ler env, chamar a Meta, enviar e-mail,
 * dedup/criação de issue via `scripts/lib/alarm-issues.ts` (mesmo padrão de
 * `scripts/ads-spend-ingest-alarm.ts`).
 *
 * ## Fail-soft do PRÓPRIO alarme
 *
 * Sem `META_CAPI_ACCESS_TOKEN` no `.env` local (situação ATUAL — o secret
 * nunca foi setado em nenhum worker, e a leitura via Graph API usa o mesmo
 * token localmente) ou com a Meta indisponível: sai limpo com aviso
 * honesto, NUNCA um alarme falso. `verdict === "cannot-verify"` é
 * distinto de `"stale"` de propósito — ver docstring do lib.
 *
 * Uso:
 *   npx tsx scripts/meta-capi-staleness-alarm.ts               # avalia + alarma se necessário
 *   npx tsx scripts/meta-capi-staleness-alarm.ts --dry-run      # avalia + imprime, NÃO envia/persiste
 *   npx tsx scripts/meta-capi-staleness-alarm.ts --to email@x   # override do destinatário
 *
 * ## Expiração das versões da Graph API (#16620)
 *
 * A mesma task avisa quando uma versão registrada em `lib/shared/meta-graph.ts`
 * está a 60 dias ou menos de sair do ar (`checkMetaGraphVersionExpiry`). Roda
 * ANTES da leitura do dataset e não depende de token. Estado próprio:
 * `data/aquisicao/.meta-graph-version-alarm-issues.json`.
 *
 * Env: `META_CAPI_ACCESS_TOKEN` (leitura do dataset) + `~/.config/diaria/.credentials.json`
 * com o scope `gmail.send` (só necessário pra ENVIAR o alarme).
 *
 * Estado: `data/aquisicao/.meta-capi-staleness-alarm-issues.json` (tracking
 * de issue por achado, `alarm-issues.ts`).
 *
 * **E-mail (#7960, migrado do estado próprio `lastAlarmedDay` pro portão
 * `notifyEditor`):** severidade `"acao"` (staleness — não é dos 5 canais
 * `"urgente"` do #7957) — só cria/reusa a issue, nunca manda e-mail sob
 * `notifications.email_policy: "urgent_only"`. `shouldSendMetaCapiStalenessAlarm`/
 * `markMetaCapiStalenessAlarmed`/`data/aquisicao/.meta-capi-staleness-alarm-state.json`
 * continuam definidos em `lib/meta-capi-staleness.ts` (e testados lá) mas
 * não são mais chamados por este script — a idempotência do e-mail agora
 * vem de `AlarmIssueResult.action === "created"` (`notifyEditorForOutcomes`,
 * `scripts/lib/editor-notify.ts`), não de um estado por dia separado.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { applyCliAction, type CliSpec, hasFlag, getArg, isMainModule } from "./lib/cli-args.ts";
import {
  evaluateMetaCapiStaleness,
  buildMetaCapiStalenessAlarmEmail,
  type MetaCapiStalenessEvaluation,
} from "./lib/meta-capi-staleness.ts";
import { metaGraphVersionFindings, type MetaGraphVersionRecord } from "./lib/meta-graph-version-expiry.ts";
import { notifyEditorForOutcomes } from "./lib/editor-notify.ts";
import {
  planAlarmReconciliation,
  applyAlarmReconciliation,
  emptyAlarmIssuesState,
  saveAlarmIssuesState,
  type AlarmFinding,
  type AlarmIssuesState,
  type AlarmFindingOutcome,
  type GhRunFn,
} from "./lib/alarm-issues.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const AQUISICAO_DIR = join(ROOT, "data", "aquisicao");
const ALARM_ISSUES_STATE_PATH = join(AQUISICAO_DIR, ".meta-capi-staleness-alarm-issues.json");
const VERSION_ALARM_STATE_PATH = join(AQUISICAO_DIR, ".meta-graph-version-alarm-issues.json");
const PLATFORM_CONFIG_PATH = resolve(ROOT, "platform.config.json");
const LOG_PREFIX = "[meta-capi-staleness-alarm]";
const CLOSE_ALARM_ISSUE_AFTER_RUNS = 2;

// loadAlarmIssuesState continua LOCAL (mesmo padrão de
// `ads-spend-ingest-alarm.ts`/`geo-citation-staleness-alarm.ts`) — diverge
// do padrão comum ao logar o parse error, não só um catch silencioso.
function loadAlarmIssuesState(statePath: string): AlarmIssuesState {
  if (!existsSync(statePath)) return emptyAlarmIssuesState();
  try {
    const raw = JSON.parse(readFileSync(statePath, "utf8"));
    if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as AlarmIssuesState;
    return emptyAlarmIssuesState();
  } catch (e) {
    console.error(
      `${LOG_PREFIX} estado de alarm-issues corrompido/ilegível em ${statePath} — resetando pra vazio: ${(e as Error).message}`,
    );
    return emptyAlarmIssuesState();
  }
}

export function toAlarmFinding(evaluation: MetaCapiStalenessEvaluation): AlarmFinding {
  const fingerprint = evaluation.check?.neverFired ? "never-fired" : "stale";
  const detail = evaluation.check?.neverFired
    ? "o dataset nunca registrou um evento server-side (server_last_fired_time em epoch 0)"
    : `o último evento server-side foi há ${evaluation.check?.daysSinceLastFired} dia(s)`;
  return {
    check: "meta-capi-staleness",
    fingerprint,
    // #5553 — condição RE-CHECÁVEL (volta a firing assim que o secret for
    // setado e um cadastro real acontecer): resolve sozinha.
    family: "estado",
    title: "[diar.ia.br] Meta Conversions API parada — CompleteRegistration server-side não dispara",
    body: [
      "Achado automático do alarme `Diaria-Meta-Capi-Staleness-Alarm`",
      "(`scripts/meta-capi-staleness-alarm.ts`, follow-up do #5504, #7776).",
      "",
      `Sinal: ${detail}.`,
      "",
      "Causa mais provável (confirmada na origem, #7776): META_CAPI_ACCESS_TOKEN não está setado em um ou",
      "mais dos 3 workers (poll, cursos, reativar). Ação de credencial ao vivo do editor — ver corpo da #7776",
      "pro procedimento (`wrangler secret put META_CAPI_ACCESS_TOKEN` em cada worker).",
      "",
      "Esta issue é criada automaticamente pelo alarme e será",
      "comentada/fechada sozinha quando o achado deixar de reproduzir por",
      `${CLOSE_ALARM_ISSUE_AFTER_RUNS} execuções consecutivas (mesmo padrão de #5112).`,
    ].join("\n"),
    labels: ["bug"],
    priority: "P2",
  };
}

export interface VersionExpiryCheckOptions {
  now: Date;
  dryRun: boolean;
  emailTo?: string;
  statePath?: string;
  /** Injetáveis só para teste. */
  records?: readonly MetaGraphVersionRecord[];
  run?: GhRunFn;
  notify?: typeof notifyEditorForOutcomes;
}

/** #16620 — abre (uma vez por versão) a issue de versão da Graph perto de
 * expirar. Devolve os outcomes desta execução. */
export async function checkMetaGraphVersionExpiry(options: VersionExpiryCheckOptions): Promise<AlarmFindingOutcome[]> {
  const findings = metaGraphVersionFindings(options.now, options.records);
  const statePath = options.statePath ?? VERSION_ALARM_STATE_PATH;
  const state = loadAlarmIssuesState(statePath);
  if (options.dryRun) {
    const actions = planAlarmReconciliation(findings, state, CLOSE_ALARM_ISSUE_AFTER_RUNS);
    console.log(
      `${LOG_PREFIX} --dry-run (versão da Graph): ${actions.map((a) => a.kind).join(", ") || "nenhuma ação"}.`,
    );
    return [];
  }
  if (findings.length === 0 && Object.keys(state).length === 0) return [];
  const { nextState, findingOutcomes } = applyAlarmReconciliation(findings, state, {
    cwd: ROOT,
    closeAfterRuns: CLOSE_ALARM_ISSUE_AFTER_RUNS,
    now: options.now,
    run: options.run,
  });
  saveAlarmIssuesState(nextState, statePath);
  for (const o of findingOutcomes) {
    if (o.action === "failed") {
      // Sem issue não há aviso: sair 1 faz a unit falhar.
      console.error(`${LOG_PREFIX} issue de versão da Graph não criada/reusada: ${o.error}`);
      process.exitCode = 1;
    } else console.log(`${LOG_PREFIX} versão da Graph: issue #${o.issueNumber} (${o.action}).`);
  }
  if (findingOutcomes.length === 0) return findingOutcomes;
  const result = await (options.notify ?? notifyEditorForOutcomes)(
    findingOutcomes,
    "acao",
    (qualifying) => ({
      subject: "⚠️ Versão da Graph API da Meta perto de expirar",
      body: [
        ...findings.map((f) => f.title),
        "",
        ...qualifying.map((r) => `#${r.issueNumber} (${r.url})`),
      ].join("\n"),
    }),
    {
      cwd: ROOT,
      platformConfigPath: PLATFORM_CONFIG_PATH,
      emailTo: options.emailTo,
      legacyResendIntent: "dedupe-new-occurrences-only",
    },
  );
  if (result.qualifying.length > 0 && !result.emailSent) {
    console.error(`${LOG_PREFIX} falha ao enviar e-mail de versão da Graph: ${result.emailError}`);
  }
  return findingOutcomes;
}

/** Flags aceitas; o resto sai 1 antes de qualquer I/O, `--help` sai 0 (#12503). */
export const CLI_SPEC: CliSpec = {
  script: "scripts/meta-capi-staleness-alarm.ts",
  booleans: ["dry-run"],
  values: ["to"],
};

export interface MainDeps {
  argv?: string[];
  /** Injetado no teste; sem ele, carrega o `.env` e usa `process.env`. */
  env?: Record<string, string | undefined>;
  checkVersion?: typeof checkMetaGraphVersionExpiry;
}

export async function main(deps: MainDeps = {}): Promise<void> {
  const argv = deps.argv ?? process.argv.slice(2);
  const cliExit = applyCliAction(argv, CLI_SPEC);
  if (cliExit !== null) {
    process.exitCode = cliExit;
    return;
  }
  if (!deps.env) loadProjectEnv(ROOT);
  const env = deps.env ?? process.env;
  const isDryRun = hasFlag(argv, "dry-run");
  const toOverride = getArg(argv, "to");

  const now = new Date();
  // #16620 — antes da leitura do dataset, que sai cedo sem token. Falha aqui
  // marca a execução e não impede a checagem da CAPI.
  try {
    await (deps.checkVersion ?? checkMetaGraphVersionExpiry)({ now, dryRun: isDryRun, emailTo: toOverride });
  } catch (e) {
    console.error(`${LOG_PREFIX} checagem de versão da Graph falhou:`, e);
    process.exitCode = 1;
  }
  const accessToken = env.META_CAPI_ACCESS_TOKEN;
  const evaluation = await evaluateMetaCapiStaleness({ accessToken }, now);

  if (evaluation.verdict === "cannot-verify") {
    // Fail-soft honesto: não dá pra concluir nada — nunca alarma a partir
    // de uma leitura que não aconteceu. Mesmo racional dos demais alarmes
    // do repo (`context/overnight-dispatch-rules.md`).
    console.log(
      `${LOG_PREFIX} não foi possível verificar (${evaluation.cannotVerifyReason}) — nenhum alarme, nada gravado.`,
    );
    if (evaluation.cannotVerifyReason === "not_configured") {
      console.log(
        `${LOG_PREFIX} META_CAPI_ACCESS_TOKEN ausente do .env local — mesmo token que ` +
          `scripts/meta-capi-batch-send.ts já lê via process.env.`,
      );
    }
    return;
  }

  console.log(
    `${LOG_PREFIX} verdict=${evaluation.verdict} server_last_fired_time=${evaluation.serverLastFiredTime ?? "null"} ` +
      `neverFired=${evaluation.check?.neverFired} daysSinceLastFired=${evaluation.check?.daysSinceLastFired ?? "null"}`,
  );

  const alarmFindings: AlarmFinding[] = evaluation.verdict === "stale" ? [toAlarmFinding(evaluation)] : [];
  const alarmState = loadAlarmIssuesState(ALARM_ISSUES_STATE_PATH);

  if (isDryRun) {
    const actions = planAlarmReconciliation(alarmFindings, alarmState, CLOSE_ALARM_ISSUE_AFTER_RUNS);
    console.log(
      `${LOG_PREFIX} --dry-run: ${actions.length} ação(ões) de issue seriam tomadas ` +
        `(${actions.map((a) => a.kind).join(", ") || "nenhuma"}) — gh NÃO foi chamado, estado NÃO gravado, e-mail NÃO avaliado.`,
    );
    return;
  }

  const { nextState, findingOutcomes } = applyAlarmReconciliation(alarmFindings, alarmState, {
    cwd: ROOT,
    closeAfterRuns: CLOSE_ALARM_ISSUE_AFTER_RUNS,
  });
  saveAlarmIssuesState(nextState, ALARM_ISSUES_STATE_PATH);
  for (const outcome of findingOutcomes) {
    if (outcome.action === "failed") {
      console.error(`${LOG_PREFIX} issue não criada/reusada: ${outcome.error}`);
    } else {
      console.log(`${LOG_PREFIX} issue #${outcome.issueNumber} (${outcome.action}): ${outcome.url}`);
    }
  }

  if (findingOutcomes.length === 0) {
    console.log(`${LOG_PREFIX} sem staleness — nenhum alarme necessário.`);
    return;
  }

  const result = await notifyEditorForOutcomes(
    findingOutcomes,
    "acao",
    (qualifying) => {
      const issueLines =
        "\n\nIssues:\n" +
        qualifying
          .map((r) => (r.action === "failed" ? `  - falha ao criar/reusar (${r.error})` : `  - #${r.issueNumber} (${r.url})`))
          .join("\n");
      return buildMetaCapiStalenessAlarmEmail(evaluation, issueLines);
    },
    {
      cwd: ROOT,
      platformConfigPath: PLATFORM_CONFIG_PATH,
      emailTo: toOverride,
      // #8271: fingerprint é "never-fired"/"stale" (`toAlarmFinding`) — uma
      // ocorrência por dia de staleness, não um conjunto persistente que
      // precisa cutucar toda execução enquanto não resolvido (diferente de
      // on-hold-vencimento-alarm.ts/route-marker-staleness-alarm.ts, que
      // mantêm o default). Reexecução no MESMO dia reusa a issue (`action:
      // "reused"`) e não deve re-emitir e-mail sob `email_policy: "legacy"`
      // — era esse o dedup que o estado próprio `lastAlarmedDay` fazia
      // antes da migração #8251.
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
