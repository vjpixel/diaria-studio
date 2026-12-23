#!/usr/bin/env node
/**
 * scripts/meta-capi-staleness-alarm.ts (#7776, follow-up do #5504)
 *
 * Task diária (ver `scripts/lib/scheduled-tasks.ts`,
 * `Diaria-Meta-Capi-Staleness-Alarm`): lê o último evento de SERVIDOR do
 * dataset (pixel) `1285191740325112` da Meta (borda `/stats`, #16625) e alarma
 * quando passar de `DEFAULT_CAPI_STALENESS_THRESHOLD_DAYS` dias —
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
 * Sem token ou com a Meta indisponível: sai 0, NUNCA alarme de envio parado.
 * `verdict === "cannot-verify"` é distinto de `"stale"` de propósito. Mas a
 * cegueira também é avisada (#16625): `CANNOT_VERIFY_ALARM_THRESHOLD`
 * execuções seguidas sem verificar abrem uma issue própria, e uma leitura boa
 * zera a contagem. Só conta onde a task roda de verdade: com `--dry-run`, em
 * CI ou sem `data/`, nada é aberto nem gravado.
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
 * Env: `META_CAPI_READ_TOKEN` (opcional), `META_ADS_ACCESS_TOKEN` ou
 * `META_CAPI_ACCESS_TOKEN`, o primeiro preenchido (leitura do dataset) +
 * `~/.config/diaria/.credentials.json` com o scope `gmail.send` (só necessário
 * pra ENVIAR o alarme).
 *
 * Estado em `data/aquisicao/`: `.meta-capi-staleness-alarm-issues.json` (issue
 * de envio parado), `.meta-capi-cannot-verify.json` (contagem) e
 * `.meta-capi-cannot-verify-alarm-issues.json` (issue da cegueira).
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
  resolveCapiReadToken,
  advanceCannotVerifyStreak,
  emptyCannotVerifyStreak,
  describeCannotVerify,
  CANNOT_VERIFY_ALARM_THRESHOLD,
  type CannotVerifyStreak,
  type MetaCapiStalenessEvaluation,
} from "./lib/meta-capi-staleness.ts";
import { metaGraphVersionFindings, type MetaGraphVersionRecord } from "./lib/meta-graph-version-expiry.ts";
import { notifyEditorForOutcomes } from "./lib/editor-notify.ts";
import {
  planAlarmReconciliation,
  applyAlarmReconciliation,
  emptyAlarmIssuesState,
  saveAlarmIssuesState,
  saveState,
  type AlarmFinding,
  type AlarmIssuesState,
  type AlarmFindingOutcome,
  type GhRunFn,
} from "./lib/alarm-issues.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DATA_DIR = join(ROOT, "data");
const AQUISICAO_DIR = join(DATA_DIR, "aquisicao");
const ALARM_ISSUES_STATE_FILE = ".meta-capi-staleness-alarm-issues.json";
const CANNOT_VERIFY_STREAK_FILE = ".meta-capi-cannot-verify.json";
const CANNOT_VERIFY_ISSUES_STATE_FILE = ".meta-capi-cannot-verify-alarm-issues.json";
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
  const detail = `o último evento server-side foi há ${evaluation.check?.daysSinceLastFired} dia(s)`;
  return {
    check: "meta-capi-staleness",
    fingerprint: "stale",
    // #5553 — condição RE-CHECÁVEL (volta a firing assim que o envio voltar):
    // resolve sozinha.
    family: "estado",
    title: "[diar.ia.br] Meta Conversions API parada — CompleteRegistration server-side não dispara",
    body: [
      "Achado automático do alarme `Diaria-Meta-Capi-Staleness-Alarm`",
      "(`scripts/meta-capi-staleness-alarm.ts`, follow-up do #5504, #7776).",
      "",
      `Sinal: ${detail}.`,
      "",
      "Conferir se META_CAPI_ACCESS_TOKEN segue setado e válido nos 3 workers (poll, cursos, reativar).",
      "Ação de credencial do editor, procedimento no corpo da #7776",
      "(`wrangler secret put META_CAPI_ACCESS_TOKEN` em cada worker).",
      "",
      "Esta issue é criada automaticamente pelo alarme e será",
      "comentada/fechada sozinha quando o achado deixar de reproduzir por",
      `${CLOSE_ALARM_ISSUE_AFTER_RUNS} execuções consecutivas (mesmo padrão de #5112).`,
    ].join("\n"),
    labels: ["bug"],
    priority: "P2",
  };
}

/** #16625: a issue da cegueira (o alarme não consegue ler o dataset). */
export function toCannotVerifyFinding(state: CannotVerifyStreak): AlarmFinding {
  const diagnosis = state.diagnosis!;
  return {
    check: "meta-capi-cannot-verify",
    // Uma issue só; mudança de diagnóstico vira comentário nela.
    fingerprint: "cannot-verify",
    contentSignature: diagnosis.signature,
    family: "estado",
    title: "[diar.ia.br] Alarme da CAPI sem conseguir verificar o envio de eventos",
    body: [
      "Achado automático do `Diaria-Meta-Capi-Staleness-Alarm` (#16625).",
      "",
      `${state.streak} execuções seguidas sem conseguir ler os eventos de servidor do dataset.`,
      diagnosis.reason === "no_data"
        ? "Enquanto isso, um envio parado não é avisado."
        : "Enquanto isso, um envio parado não é avisado. Isso não quer dizer que o envio esteja parado.",
      "",
      `Motivo: \`${diagnosis.description}\``,
      "",
      diagnosis.guidance,
      "",
      "Fecha sozinha depois de leituras boas",
      `(${CLOSE_ALARM_ISSUE_AFTER_RUNS} execuções sem o achado).`,
    ].join("\n"),
    labels: ["bug"],
    priority: "P2",
  };
}

// Contagem ilegível recomeça do zero, com o motivo no log.
function loadCannotVerifyStreak(path: string): CannotVerifyStreak {
  if (!existsSync(path)) return emptyCannotVerifyStreak();
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as CannotVerifyStreak;
    if (Number.isInteger(raw?.streak)) return raw;
    throw new Error("formato inesperado");
  } catch (e) {
    console.error(`${LOG_PREFIX} contagem ilegível em ${path} — recomeçando do zero: ${(e as Error).message}`);
    return emptyCannotVerifyStreak();
  }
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
  /** Injetáveis só para teste. */
  now?: Date;
  dataDir?: string;
  fetchImpl?: typeof fetch;
  run?: GhRunFn;
  notify?: typeof notifyEditorForOutcomes;
}

interface ReconcileOptions {
  findings: AlarmFinding[];
  statePath: string;
  now: Date;
  emailTo?: string;
  run?: GhRunFn;
  notify?: typeof notifyEditorForOutcomes;
  buildEmail: (issueLines: string) => { subject: string; body: string };
}

/** Abre/reusa/fecha as issues de um estado e avisa o editor das novas. */
async function reconcileAndNotify(options: ReconcileOptions): Promise<void> {
  const state = loadAlarmIssuesState(options.statePath);
  if (options.findings.length === 0 && Object.keys(state).length === 0) return;
  const { nextState, findingOutcomes } = applyAlarmReconciliation(options.findings, state, {
    cwd: ROOT,
    closeAfterRuns: CLOSE_ALARM_ISSUE_AFTER_RUNS,
    now: options.now,
    run: options.run,
  });
  saveAlarmIssuesState(nextState, options.statePath);
  for (const outcome of findingOutcomes) {
    if (outcome.action === "failed") {
      // Sem issue não há aviso: sair 1 faz a unit falhar.
      console.error(`${LOG_PREFIX} issue não criada/reusada: ${outcome.error}`);
      process.exitCode = 1;
    } else {
      console.log(`${LOG_PREFIX} issue #${outcome.issueNumber} (${outcome.action}): ${outcome.url}`);
    }
  }
  if (findingOutcomes.length === 0) return;

  const result = await (options.notify ?? notifyEditorForOutcomes)(
    findingOutcomes,
    "acao",
    (qualifying) => {
      const issueLines =
        "\n\nIssues:\n" +
        qualifying
          .map((r) => (r.action === "failed" ? `  - falha ao criar/reusar (${r.error})` : `  - #${r.issueNumber} (${r.url})`))
          .join("\n");
      return options.buildEmail(issueLines);
    },
    {
      cwd: ROOT,
      platformConfigPath: PLATFORM_CONFIG_PATH,
      emailTo: options.emailTo,
      // #8271: um achado por ocorrência, não um conjunto persistente que
      // precisa cutucar toda execução — reexecução reusa a issue e não
      // re-emite e-mail sob `email_policy: "legacy"`.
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

  const now = deps.now ?? new Date();
  // #16620 — antes da leitura do dataset. Falha aqui marca a execução e não
  // impede a checagem da CAPI.
  try {
    await (deps.checkVersion ?? checkMetaGraphVersionExpiry)({ now, dryRun: isDryRun, emailTo: toOverride });
  } catch (e) {
    console.error(`${LOG_PREFIX} checagem de versão da Graph falhou:`, e);
    process.exitCode = 1;
  }
  const evaluation = await evaluateMetaCapiStaleness(
    { accessToken: resolveCapiReadToken(env), fetchImpl: deps.fetchImpl },
    now,
  );
  if (evaluation.verdict === "cannot-verify") {
    console.log(
      `${LOG_PREFIX} não foi possível verificar: ` +
        describeCannotVerify(evaluation.cannotVerifyReason!, evaluation.cannotVerifyDetail),
    );
  } else {
    console.log(
      `${LOG_PREFIX} verdict=${evaluation.verdict} ultimo_evento_servidor=${evaluation.serverLastFiredTime} ` +
        `daysSinceLastFired=${evaluation.check?.daysSinceLastFired}`,
    );
  }

  // #16625 — só conta, abre ou grava onde a task roda de verdade.
  const dataDir = deps.dataDir ?? DATA_DIR;
  if (isDryRun || env.CI || !existsSync(dataDir)) {
    const why = isDryRun ? "--dry-run" : env.CI ? "CI" : "sem data/";
    console.log(`${LOG_PREFIX} ${why}: gh NÃO foi chamado, estado NÃO gravado, e-mail NÃO avaliado.`);
    return;
  }

  const stateDir = join(dataDir, "aquisicao");
  const streakPath = join(stateDir, CANNOT_VERIFY_STREAK_FILE);
  const common = { now, emailTo: toOverride, run: deps.run, notify: deps.notify };
  const cannotVerifyIssuesPath = join(stateDir, CANNOT_VERIFY_ISSUES_STATE_FILE);

  if (evaluation.verdict === "cannot-verify") {
    // Não toca a issue de envio parado: leitura que não aconteceu não prova
    // que ele voltou.
    const streak = advanceCannotVerifyStreak(
      loadCannotVerifyStreak(streakPath),
      evaluation.cannotVerifyReason!,
      evaluation.cannotVerifyDetail,
    );
    saveState(streak, streakPath);
    console.log(`${LOG_PREFIX} ${streak.streak} execução(ões) seguida(s) sem verificar.`);
    // Abaixo do limite a reconciliação não roda: ela fecharia uma issue aberta.
    if (streak.streak < CANNOT_VERIFY_ALARM_THRESHOLD) return;
    await reconcileAndNotify({
      ...common,
      findings: [toCannotVerifyFinding(streak)],
      statePath: cannotVerifyIssuesPath,
      buildEmail: (issueLines) => ({
        subject: "⚠️ Diaria-Meta-Capi-Staleness-Alarm: sem conseguir verificar o envio",
        body: toCannotVerifyFinding(streak).body + issueLines,
      }),
    });
    return;
  }

  saveState(emptyCannotVerifyStreak(), streakPath);
  await reconcileAndNotify({
    ...common,
    findings: [],
    statePath: cannotVerifyIssuesPath,
    buildEmail: () => ({ subject: "", body: "" }),
  });
  await reconcileAndNotify({
    ...common,
    findings: evaluation.verdict === "stale" ? [toAlarmFinding(evaluation)] : [],
    statePath: join(stateDir, ALARM_ISSUES_STATE_FILE),
    buildEmail: (issueLines) => buildMetaCapiStalenessAlarmEmail(evaluation, issueLines),
  });
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error(`${LOG_PREFIX} erro:`, e);
    process.exitCode = 1;
  });
}
