#!/usr/bin/env node
/**
 * scripts/clarice-postmaster-alarm.ts (#5399 achado 2)
 *
 * Task periódica: busca a entry mais recente de `postmaster:spam`
 * (`GET {dashboardUrl}/api/postmaster-spam`, mesma fonte que
 * `clarice-envio-risk.ts` consulta pra decidir o freio de ISP) e avança um
 * streak de checagens CONSECUTIVAS em que a leitura está STALE (`date` além
 * de `POSTMASTER_DATA_STALE_MS`, ou nenhuma leitura registrada). Ao atingir
 * `CONSECUTIVE_STALE_THRESHOLD`, alarma o editor por e-mail (Gmail) — o freio
 * de ISP (`decideBrake`) já é fail-safe quando o sinal degrada pra
 * `indeterminate` (assume 70% de utilização, nunca acelera), mas NENHUM dos 4
 * alarmes já wired do domínio Clarice (`clarice-envio-alarm.ts`,
 * `clarice-envio-guard-alarm.ts`, `clarice-guardrail-alarm.ts`,
 * `clarice-opens-catchup-alarm.ts`) cobria isso (grep limpo, achado ao vivo
 * 16/08/2026) — o risco real é o operador decidir volume manualmente sem
 * saber que o sinal primário de spam está cego.
 *
 * Lógica pura em `scripts/lib/clarice-postmaster-alarm.ts` — este arquivo é
 * só I/O (fetch do dashboard, ler/gravar estado, enviar e-mail), mesmo molde
 * de `clarice-opens-catchup-alarm.ts`.
 *
 * Uso:
 *   npx tsx scripts/clarice-postmaster-alarm.ts               # avalia + alarma se necessário
 *   npx tsx scripts/clarice-postmaster-alarm.ts --dry-run      # avalia + imprime, NÃO envia nem persiste
 *   npx tsx scripts/clarice-postmaster-alarm.ts --to email@x   # override do destinatário
 *   npx tsx scripts/clarice-postmaster-alarm.ts --dashboard-url URL
 *
 * Env: `~/.config/diaria/.credentials.json` com o scope `gmail.send` — só necessário pra
 * ENVIAR o alarme; a leitura do dashboard usa `CLARICE_DASHBOARD_AUTH_TOKEN` do
 * `.env` (#16360).
 *
 * Estado (idempotência): `data/clarice-subscribers/postmaster-alarm-state.json` —
 * 1 alarme por streak (zera e re-arma quando uma leitura fresca aparece).
 */
import { existsSync, readFileSync, mkdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { applyCliAction, type CliSpec, hasFlag, getArg, isMainModule } from "./lib/cli-args.ts";
import { writeFileAtomic } from "./lib/atomic-write.ts";
import { notifyEditorForOutcomes } from "./lib/editor-notify.ts";
import { DEFAULT_DASHBOARD_URL, fetchPostmasterSpamEntryDetailed } from "./clarice-schedule-ramp.ts";
import {
  emptyPostmasterStaleAlarmState,
  advanceState,
  markAlarmed,
  buildPostmasterStaleAlarmEmail,
  CONSECUTIVE_STALE_THRESHOLD,
  type PostmasterStaleAlarmState,
  // #5446 item 2 — ausência prolongada de campaignSpam, streak INDEPENDENTE
  // do de staleness geral acima (ver docstring do módulo).
  emptyCampaignSpamMissingAlarmState,
  advanceCampaignSpamMissingState,
  markCampaignSpamMissingAlarmed,
  buildCampaignSpamMissingAlarmEmail,
  CAMPAIGN_SPAM_MISSING_THRESHOLD_DAYS,
  type CampaignSpamMissingAlarmState,
} from "./lib/clarice-postmaster-alarm.ts";
import {
  planAlarmReconciliation,
  applyAlarmReconciliation,
  emptyAlarmIssuesState,
  loadAlarmIssuesState,
  saveAlarmIssuesState,
  saveState,
  type AlarmFinding,
  type AlarmFindingOutcome,
  type AlarmIssuesState,
} from "./lib/alarm-issues.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const STATE_PATH = resolve(ROOT, "data", "clarice-subscribers", "postmaster-alarm-state.json");
// #5446 item 2 — arquivo SEPARADO de STATE_PATH: streak independente (ver
// docstring do módulo lib), idempotência própria.
const CAMPAIGN_SPAM_MISSING_STATE_PATH = resolve(ROOT, "data", "clarice-subscribers", "postmaster-campaign-spam-missing-state.json");
const ALARM_ISSUES_STATE_PATH = resolve(ROOT, "data", "clarice-subscribers", "postmaster-alarm-issues.json");
const PLATFORM_CONFIG_PATH = resolve(ROOT, "platform.config.json");
const LOG_PREFIX = "[clarice-postmaster-alarm]";
/** 2 checagens limpas consecutivas (streak zerou — leitura fresca voltou)
 * fecham a issue automaticamente, mesmo valor de cadência usado pelos outros
 * alarmes já wired (#5339). */
const CLOSE_ALARM_ISSUE_AFTER_RUNS = 2;

/** Converte um streak acima do threshold no `AlarmFinding` genérico que
 * `scripts/lib/alarm-issues.ts` consome. `check`/`fingerprint` FIXOS
 * ("clarice-postmaster"/"signal-stale") — o achado é "o SINAL está cego",
 * não um evento datado: a MESMA issue é reusada enquanto o streak persistir.
 * Sem PII: só data da última leitura + contagem de streak. */
export function toAlarmFinding(state: PostmasterStaleAlarmState, entryDate: string | null): AlarmFinding {
  return {
    check: "clarice-postmaster",
    fingerprint: "signal-stale",
    // #5553 — "o SINAL está cego" (ver docstring acima), não um evento
    // datado: resolve sozinho quando uma leitura fresca voltar.
    family: "estado",
    title: `[diar.ia.br] sinal de spam do Postmaster cego (streak ${state.consecutiveStale})`,
    body: [
      "Achado automático do alarme `Diaria-Postmaster-Spam-Alarm`",
      "(`scripts/clarice-postmaster-alarm.ts`).",
      "",
      `Checagens stale consecutivas: ${state.consecutiveStale} (threshold: ${CONSECUTIVE_STALE_THRESHOLD}).`,
      `Última data de leitura conhecida: ${entryDate ?? "(nenhuma)"}.`,
      "",
      "O freio de ISP (clarice-envio-risk.ts) segue fail-safe (assume 70% de",
      "utilização), mas o operador pode decidir volume manualmente sem saber",
      "que o sinal primário está cego. Verifique a task",
      "'Diaria-Postmaster-Spam-Sync' (docs/postmaster-spam-sync-setup.md).",
      "",
      "Esta issue é criada automaticamente pelo alarme e será",
      "comentada/fechada sozinha quando o achado deixar de reproduzir por",
      `${CLOSE_ALARM_ISSUE_AFTER_RUNS} execuções consecutivas (mesmo padrão de #5339).`,
    ].join("\n"),
    labels: ["bug"],
    priority: "P2",
  };
}

/** #5446 item 2 — converte o streak de AUSÊNCIA de campaignSpam num
 * `AlarmFinding`. `check`/`fingerprint` FIXOS e DISTINTOS de `toAlarmFinding`
 * acima — sinal independente, reconciliado como issue própria (mesmo padrão
 * multi-finding de `geo-citation-staleness-alarm.ts`, que reconcilia
 * staleness e provider-ausente como 2 achados separados na mesma execução). */
export function toCampaignSpamMissingFinding(state: CampaignSpamMissingAlarmState): AlarmFinding {
  return {
    check: "clarice-postmaster-campaign-spam",
    fingerprint: "campaign-spam-missing",
    // #5553 — mesma família da entry acima: condição de ausência re-checada
    // a cada execução, não um evento datado.
    family: "estado",
    title: `[diar.ia.br] sinal de spam POR CAMPANHA do Postmaster ausente há ${state.consecutiveMissing} dias`,
    body: [
      "Achado automático do alarme `Diaria-Postmaster-Spam-Alarm`",
      "(`scripts/clarice-postmaster-alarm.ts`, checagem de ausência prolongada #5446 item 2).",
      "",
      `Checagens diárias consecutivas sem worstCampaignSpamRatePct: ${state.consecutiveMissing} ` +
        `(threshold: ${CAMPAIGN_SPAM_MISSING_THRESHOLD_DAYS}).`,
      "",
      "O breaker está rodando só na média de domínio — sem nenhum sinal por",
      "campanha. Verifique `npx tsx scripts/postmaster-campaign-spam-report.ts",
      "--window-days 30` e a docstring de `CAMPAIGN_DISCOVERY_WINDOW_DAYS`",
      "(scripts/postmaster-spam-sync.ts, #5449) pro histórico da causa raiz",
      "conhecida (janela de descoberta curta demais).",
      "",
      "Esta issue é criada automaticamente pelo alarme e será",
      "comentada/fechada sozinha quando o achado deixar de reproduzir por",
      `${CLOSE_ALARM_ISSUE_AFTER_RUNS} execuções consecutivas (mesmo padrão de #5339).`,
    ].join("\n"),
    labels: ["bug"],
    priority: "P2",
  };
}

export function loadState(statePath: string = STATE_PATH): PostmasterStaleAlarmState {
  if (!existsSync(statePath)) return emptyPostmasterStaleAlarmState();
  try {
    const raw = JSON.parse(readFileSync(statePath, "utf8")) as Partial<PostmasterStaleAlarmState>;
    const consecutiveStale = typeof raw.consecutiveStale === "number" ? raw.consecutiveStale : 0;
    const lastAlarmedAt = typeof raw.lastAlarmedAt === "string" || raw.lastAlarmedAt === null ? raw.lastAlarmedAt ?? null : null;
    const lastCheckedAt = typeof raw.lastCheckedAt === "string" || raw.lastCheckedAt === null ? raw.lastCheckedAt ?? null : null;
    // #5412 — campo novo; ausente em estado persistido por uma versão
    // anterior desta task (schema evolution) → `null` (mesmo fail-soft do
    // resto desta função, nunca lança por campo desconhecido/faltando).
    const lastStaleReason = typeof raw.lastStaleReason === "string" ? raw.lastStaleReason : null;
    return { consecutiveStale, lastAlarmedAt, lastCheckedAt, lastStaleReason };
  } catch {
    return emptyPostmasterStaleAlarmState();
  }
}

// saveState: consolidado em scripts/lib/alarm-issues.ts (#7124) — importado
// acima.
export { saveState };

// #5446 item 2 — load/save do streak de ausência de campaignSpam, mesmo
// fail-soft/formato de loadState/saveState acima (arquivo separado).
export function loadCampaignSpamMissingState(
  statePath: string = CAMPAIGN_SPAM_MISSING_STATE_PATH,
): CampaignSpamMissingAlarmState {
  if (!existsSync(statePath)) return emptyCampaignSpamMissingAlarmState();
  try {
    const raw = JSON.parse(readFileSync(statePath, "utf8")) as Partial<CampaignSpamMissingAlarmState>;
    const consecutiveMissing = typeof raw.consecutiveMissing === "number" ? raw.consecutiveMissing : 0;
    const lastAlarmedAt = typeof raw.lastAlarmedAt === "string" || raw.lastAlarmedAt === null ? raw.lastAlarmedAt ?? null : null;
    const lastCheckedAt = typeof raw.lastCheckedAt === "string" || raw.lastCheckedAt === null ? raw.lastCheckedAt ?? null : null;
    return { consecutiveMissing, lastAlarmedAt, lastCheckedAt };
  } catch {
    return emptyCampaignSpamMissingAlarmState();
  }
}

export function saveCampaignSpamMissingState(
  state: CampaignSpamMissingAlarmState,
  statePath: string = CAMPAIGN_SPAM_MISSING_STATE_PATH,
): void {
  mkdirSync(dirname(statePath), { recursive: true });
  writeFileAtomic(statePath, JSON.stringify(state, null, 2) + "\n");
}

// ─── Estado (dedup/reconciliação de ISSUE por achado) — arquivo separado de
// STATE_PATH de propósito, mesmo racional dos alarmes já wired: idempotência
// do E-MAIL e tracking de ISSUE são preocupações independentes.

// loadAlarmIssuesState/saveAlarmIssuesState: consolidados em
// scripts/lib/alarm-issues.ts (#7124) — importados acima.

/** Flags aceitas; o resto sai 1 antes de qualquer I/O, `--help` sai 0 (#12503). */
export const CLI_SPEC: CliSpec = {
  script: "scripts/clarice-postmaster-alarm.ts",
  booleans: ["dry-run"],
  values: ["to", "dashboard-url"],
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
  const dashboardUrl = getArg(argv, "dashboard-url") || DEFAULT_DASHBOARD_URL;

  // #5412 — versão "detailed" distingue fetch-falhou de fetch-ok-sem-leitura;
  // passada pra `advanceState` pra o e-mail/issue apontarem o operador pro
  // lugar certo (dashboard vs. task de sync) — ver docstring do módulo lib.
  const { entry, fetchFailed } = await fetchPostmasterSpamEntryDetailed(dashboardUrl);
  const oldState = loadState();
  const now = new Date();
  let newState = advanceState(oldState, entry, now, { fetchFailed });

  console.log(
    `${LOG_PREFIX} entry.date=${entry?.date ?? "(nenhuma)"} fetchFailed=${fetchFailed} streak=${newState.consecutiveStale} ` +
      `(último check: ${oldState.lastCheckedAt ?? "nunca"}).`,
  );

  // #5446 item 2 — streak de ausência de campaignSpam, INDEPENDENTE do
  // streak de staleness geral acima (ver docstring de
  // lib/clarice-postmaster-alarm.ts). Avançado na MESMA execução, sobre a
  // MESMA `entry` já buscada — sem 2º fetch ao dashboard.
  const oldCampaignSpamMissingState = loadCampaignSpamMissingState();
  let newCampaignSpamMissingState = advanceCampaignSpamMissingState(oldCampaignSpamMissingState, entry, now);
  console.log(
    `${LOG_PREFIX} campaignSpam ausente: streak=${newCampaignSpamMissingState.consecutiveMissing} ` +
      `(threshold: ${CAMPAIGN_SPAM_MISSING_THRESHOLD_DAYS}).`,
  );

  // Reconcilia issue por ACHADO (streak acima do threshold) ANTES de montar
  // os e-mails, mesmo padrão dos alarmes já wired (multi-finding: mesmo
  // molde de geo-citation-staleness-alarm.ts, que reconcilia 2 achados
  // independentes na mesma execução). Roda toda execução não-dry-run,
  // independente do gate `shouldAlarm*` (que é sobre o E-MAIL, já idempotente
  // por streak via `lastAlarmedAt`).
  const alarmFindings: AlarmFinding[] = [
    ...(newState.consecutiveStale >= CONSECUTIVE_STALE_THRESHOLD ? [toAlarmFinding(newState, entry?.date ?? null)] : []),
    ...(newCampaignSpamMissingState.consecutiveMissing >= CAMPAIGN_SPAM_MISSING_THRESHOLD_DAYS
      ? [toCampaignSpamMissingFinding(newCampaignSpamMissingState)]
      : []),
  ];
  const alarmState = loadAlarmIssuesState(ALARM_ISSUES_STATE_PATH);
  type IssueRef = { issueNumber: number | null; url: string | null; action: string; error?: string };
  let issueRefs: Map<string, IssueRef> | undefined;
  let allFindingOutcomes: AlarmFindingOutcome[] = [];

  if (isDryRun) {
    const actions = planAlarmReconciliation(alarmFindings, alarmState, CLOSE_ALARM_ISSUE_AFTER_RUNS);
    console.log(
      `${LOG_PREFIX} --dry-run: ${actions.length} ação(ões) de issue seriam tomadas ` +
        `(${actions.map((a) => a.kind).join(", ") || "nenhuma"}) — gh NÃO foi chamado.`,
    );
  } else {
    const { nextState: nextAlarmIssuesState, findingOutcomes } = applyAlarmReconciliation(alarmFindings, alarmState, {
      cwd: ROOT,
      closeAfterRuns: CLOSE_ALARM_ISSUE_AFTER_RUNS,
    });
    saveAlarmIssuesState(nextAlarmIssuesState, ALARM_ISSUES_STATE_PATH);
    allFindingOutcomes = findingOutcomes;
    issueRefs = new Map(
      findingOutcomes.map((o) => [o.check, { issueNumber: o.issueNumber, url: o.url, action: o.action, error: o.error }]),
    );
    for (const o of findingOutcomes) {
      if (o.action === "failed") {
        console.error(`${LOG_PREFIX} [${o.check}] issue não criada/reusada: ${o.error}`);
      } else {
        console.log(`${LOG_PREFIX} [${o.check}] issue #${o.issueNumber} (${o.action}): ${o.url}`);
      }
    }
  }

  // #7960: `shouldAlarm(newState)`/`shouldAlarmCampaignSpamMissing(...)`
  // gateavam o e-mail por streak PRÓPRIO (`lastAlarmedAt === null` — só a
  // 1ª execução de cada streak alarma; reset externo ao zerar o streak). O
  // fingerprint de CADA achado é CONSTANTE ("signal-stale"/
  // "campaign-spam-missing") — a issue fica "reused" enquanto o streak
  // persistir e só vira "created"/"reopened" no INÍCIO de um streak novo
  // (issue fechada depois de `CLOSE_ALARM_ISSUE_AFTER_RUNS` limpos) —
  // `"dedupe-new-occurrences-only"` reproduz a MESMA idempotência via o
  // outcome da issue, em vez do `lastAlarmedAt` próprio.
  if (newState.consecutiveStale >= CONSECUTIVE_STALE_THRESHOLD) {
    const outcome = allFindingOutcomes.find((o) => o.check === "clarice-postmaster");
    if (isDryRun) {
      const { subject, body } = buildPostmasterStaleAlarmEmail(newState, entry ? { date: entry.date } : null, issueRefs?.get("clarice-postmaster"));
      console.log(`${LOG_PREFIX} --dry-run: enviaria e-mail:\n--- subject ---\n${subject}\n--- body ---\n${body}`);
    } else {
      const result = await notifyEditorForOutcomes(
        outcome ? [outcome] : [],
        "acao",
        () => buildPostmasterStaleAlarmEmail(newState, entry ? { date: entry.date } : null, issueRefs?.get("clarice-postmaster")),
        { cwd: ROOT, platformConfigPath: PLATFORM_CONFIG_PATH, emailTo: toOverride, legacyResendIntent: "dedupe-new-occurrences-only" },
      );
      if (result.qualifying.length === 0) {
        console.log(`${LOG_PREFIX} política '${result.emailPolicy}': nenhum e-mail necessário (staleness geral).`);
      } else if (result.emailSent) {
        // Marca alarmado só em envio CONFIRMADO — se o push falhar, não
        // avança (mesmo racional do `sem try/catch` pré-#7960: um envio
        // falho não pode ser tratado como "editor já avisado").
        newState = markAlarmed(newState, now);
        console.log(`${LOG_PREFIX} e-mail de alarme enviado (streak=${newState.consecutiveStale}).`);
      } else {
        console.error(`${LOG_PREFIX} falha ao enviar e-mail (staleness geral): ${result.emailError}`);
      }
    }
  } else {
    console.log(`${LOG_PREFIX} nenhum e-mail (staleness geral) necessário.`);
  }

  if (newCampaignSpamMissingState.consecutiveMissing >= CAMPAIGN_SPAM_MISSING_THRESHOLD_DAYS) {
    const outcome = allFindingOutcomes.find((o) => o.check === "clarice-postmaster-campaign-spam");
    if (isDryRun) {
      const { subject, body } = buildCampaignSpamMissingAlarmEmail(newCampaignSpamMissingState, issueRefs?.get("clarice-postmaster-campaign-spam"));
      console.log(`${LOG_PREFIX} --dry-run: enviaria e-mail (campaignSpam ausente):\n--- subject ---\n${subject}\n--- body ---\n${body}`);
    } else {
      const result = await notifyEditorForOutcomes(
        outcome ? [outcome] : [],
        "acao",
        () => buildCampaignSpamMissingAlarmEmail(newCampaignSpamMissingState, issueRefs?.get("clarice-postmaster-campaign-spam")),
        { cwd: ROOT, platformConfigPath: PLATFORM_CONFIG_PATH, emailTo: toOverride, legacyResendIntent: "dedupe-new-occurrences-only" },
      );
      if (result.qualifying.length === 0) {
        console.log(`${LOG_PREFIX} política '${result.emailPolicy}': nenhum e-mail necessário (campaignSpam ausente).`);
      } else if (result.emailSent) {
        newCampaignSpamMissingState = markCampaignSpamMissingAlarmed(newCampaignSpamMissingState, now);
        console.log(`${LOG_PREFIX} e-mail de alarme (campaignSpam ausente) enviado (streak=${newCampaignSpamMissingState.consecutiveMissing}).`);
      } else {
        console.error(`${LOG_PREFIX} falha ao enviar e-mail (campaignSpam ausente): ${result.emailError}`);
      }
    }
  } else {
    console.log(`${LOG_PREFIX} nenhum e-mail (campaignSpam ausente) necessário.`);
  }

  if (isDryRun) {
    console.log(`${LOG_PREFIX} --dry-run: estado NÃO avançado.`);
    return;
  }
  saveState(newState, STATE_PATH);
  saveCampaignSpamMissingState(newCampaignSpamMissingState);
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error(`${LOG_PREFIX} erro:`, e);
    process.exit(1);
  });
}
