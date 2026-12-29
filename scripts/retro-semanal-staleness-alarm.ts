#!/usr/bin/env node
/**
 * scripts/retro-semanal-staleness-alarm.ts (#11069)
 *
 * Task semanal (sábado de manhã, ver `scripts/lib/scheduled-tasks.ts`): checa
 * se a `/diaria-retro-semanal` já agendou o carrossel `highlights` do sábado
 * — store local `data/weekly/{AAMMDD}/06-weekly-published.json` e, se ele
 * não provar, a fila do Worker (`GET /list`). Sem evidência, cria/reusa uma
 * issue e avisa o editor. Fecha o buraco da semana 261024: a skill só rodou
 * no sábado às 23:12 BRT, o slot de sábado foi perdido e nada avisou.
 *
 * Irmão de `scripts/linkedin-weekly-staleness-alarm.ts` (#5111) — mesmo molde
 * (issue via `alarm-issues.ts`, e-mail via `notifyEditorForOutcomes`,
 * severidade `"acao"`, `legacyResendIntent: "dedupe-new-occurrences-only"`).
 * Lógica pura em `scripts/lib/retro-semanal-staleness-alarm.ts`; este
 * arquivo é só I/O (leitura do store, GET no Worker, gh, e-mail).
 *
 * Uso:
 *   npx tsx scripts/retro-semanal-staleness-alarm.ts               # avalia + alarma se necessário
 *   npx tsx scripts/retro-semanal-staleness-alarm.ts --dry-run      # avalia + imprime; NÃO chama gh nem envia e-mail
 *   npx tsx scripts/retro-semanal-staleness-alarm.ts --saturday 261024   # sábado explícito (debug)
 *   npx tsx scripts/retro-semanal-staleness-alarm.ts --to email@x   # override do destinatário
 *
 * O `--dry-run` ainda faz o GET (só leitura) na fila do Worker quando o store
 * local não prova o agendamento — é o que decide o veredito.
 *
 * Requer (só pra consultar o Worker): `DIARIA_LINKEDIN_CRON_URL` (ou
 * `publishing.social.linkedin.cloudflare_worker_url`) + `DIARIA_LINKEDIN_CRON_TOKEN`.
 * Ausentes → o veredito usa só o store local e o achado registra isso.
 *
 * Estado: `data/weekly/retro-semanal-staleness-alarm-issues.json`.
 *
 * Segundo achado, no mesmo estado (#12421): entrada presa em `cancelling` em
 * QUALQUER semana de `data/weekly/` com o horário antigo já passado (um
 * `--reschedule` que parou no meio; o registro não diz se o post saiu). Issue
 * própria por entrada (`weekly-social-cancelling-stuck`, família `estado`) e
 * e-mail próprio. Lógica pura em `scripts/lib/weekly-cancelling-stuck-alarm.ts`.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { applyCliAction, type CliSpec, hasFlag, getArg, isMainModule } from "./lib/cli-args.ts";
import { runCli } from "./lib/cli-exit.ts";
import { resolveWeeklyPublishedPath } from "./lib/weekly-worker-dispatch.ts";
import { fetchWorkerList, resolveLinkedinWorkerUrl, type FetchJsonFn } from "./verify-social-worker-dispatch.ts";
import { resolveSocialWorkerToken } from "./lib/worker-queue-client.ts"; // #14062
import {
  mostRecentSaturday,
  toAAMMDD,
  needsWorkerLookup,
  storeHasModeEvidence,
  evaluateRetroSemanalStalenessAlarm,
  describeRetroSemanalEvaluation,
  buildRetroSemanalStalenessAlarmEmail,
  type RetroSemanalStalenessEvaluation,
  type RetroSemanalWorkerLookup,
} from "./lib/retro-semanal-staleness-alarm.ts";
import { notifyEditorForOutcomes } from "./lib/editor-notify.ts";
import {
  findStuckCancellingEntries,
  toStuckCancellingFinding,
  buildStuckCancellingEmail,
  WEEKLY_CANCELLING_STUCK_CHECK,
  type StuckCancellingEntry,
} from "./lib/weekly-cancelling-stuck-alarm.ts";
import type { PostEntry } from "./lib/social-published-store.ts";
import {
  planAlarmReconciliation,
  applyAlarmReconciliation,
  emptyAlarmIssuesState,
  saveAlarmIssuesState,
  defaultAlarmGhRun,
  type AlarmFinding,
  type AlarmIssuesState,
  type AlarmReconcileAction,
  type AlarmFindingOutcome,
  type GhRunFn,
  closeAlarmIssueWithComment,
} from "./lib/alarm-issues.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ALARM_ISSUES_STATE_PATH = resolve(ROOT, "data", "weekly", "retro-semanal-staleness-alarm-issues.json");
const PLATFORM_CONFIG_PATH = resolve(ROOT, "platform.config.json");
const LOG_PREFIX = "[retro-semanal-staleness-alarm]";
/** Task semanal — 2 execuções limpas consecutivas = 2 sábados sem o achado
 * (mesmo valor do irmão `linkedin-weekly-staleness-alarm.ts`). */
const CLOSE_ALARM_ISSUE_AFTER_RUNS = 2;
const WORKER_FETCH_TIMEOUT_MS = 20_000;

export function loadAlarmIssuesState(statePath: string = ALARM_ISSUES_STATE_PATH): AlarmIssuesState {
  if (!existsSync(statePath)) return emptyAlarmIssuesState();
  try {
    const raw = JSON.parse(readFileSync(statePath, "utf8"));
    if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as AlarmIssuesState;
    return emptyAlarmIssuesState();
  } catch (e) {
    console.error(`${LOG_PREFIX} estado de alarm-issues corrompido/ilegível em ${statePath} — resetando pra vazio: ${(e as Error).message}`);
    return emptyAlarmIssuesState();
  }
}

/** Lê `06-weekly-published.json` do sábado. Ausente → `null`; ilegível → `null` + log (o veredito trata como sem evidência). */
export function readWeeklyStore(saturday: string, rootDir: string = ROOT): unknown {
  const path = resolveWeeklyPublishedPath(rootDir, saturday);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    console.error(`${LOG_PREFIX} ${path} ilegível — tratado como sem evidência: ${(e as Error).message}`);
    return null;
  }
}

/**
 * #12421: entradas `cancelling` com horário antigo passado em todas as semanas
 * de `data/weekly/` (pastas `AAMMDD`; as `-clicked`/`-highlights` são de
 * imagem e não têm registro). Varre todas, não só o sábado da execução: a
 * entrada presa costuma ser de uma semana anterior, e a issue (família
 * `estado`) só pode fechar quando a entrada deixar de estar presa, nunca por
 * sair de uma janela. Registro ilegível é pulado com log; `data/weekly/`
 * ausente devolve `[]`.
 */
export function scanStuckCancellingEntries(rootDir: string = ROOT, now: Date = new Date()): StuckCancellingEntry[] {
  const weeklyDir = resolve(rootDir, "data", "weekly");
  if (!existsSync(weeklyDir)) return [];
  const out: StuckCancellingEntry[] = [];
  for (const week of readdirSync(weeklyDir).filter((d) => /^\d{6}$/.test(d)).sort()) {
    const store = readWeeklyStore(week, rootDir) as { posts?: unknown } | null;
    if (!store || !Array.isArray(store.posts)) continue;
    out.push(...findStuckCancellingEntries(week, store.posts as PostEntry[], now));
  }
  return out;
}

/** Converte a avaliação num `AlarmFinding` (#5339). `fingerprint` = sábado
 * `AAMMDD` — cada semana perdida é um achado distinto, mesma granularidade
 * do irmão (ciclo). Sem PII. */
export function toAlarmFinding(evaluation: RetroSemanalStalenessEvaluation): AlarmFinding {
  const { saturday } = evaluation;
  return {
    check: "retro-semanal-staleness",
    fingerprint: saturday,
    // Condição re-checada a cada execução ("o carrossel deste sábado está
    // agendado?") — mesma família `estado` do irmão (#5553).
    family: "estado",
    title: `[diar.ia.br] Retro semanal: carrossel de sábado ${saturday} não foi agendado`,
    body: [
      "Achado automático do alarme `Diaria-Retro-Semanal-Staleness-Alarm`",
      "(`scripts/retro-semanal-staleness-alarm.ts`, #11069).",
      "",
      `A retrospectiva semanal (/diaria-retro-semanal) não agendou o carrossel "highlights"`,
      `do sábado ${saturday}: nada em data/weekly/${saturday}/06-weekly-published.json`,
      "nem na fila do Worker.",
      "",
      ...describeRetroSemanalEvaluation(evaluation),
      "",
      `Rode: /diaria-retro-semanal ${saturday}`,
      "",
      "Esta issue é criada automaticamente pelo alarme e será comentada/fechada",
      `sozinha quando o achado deixar de reproduzir por ${CLOSE_ALARM_ISSUE_AFTER_RUNS} execuções consecutivas.`,
    ].join("\n"),
    labels: ["bug"],
    priority: "P2",
  };
}

const RETRO_SEMANAL_STALENESS_CHECK = "retro-semanal-staleness";

export interface ProvenScheduledClose {
  key: string;
  issueNumber: number;
  saturday: string;
}

/**
 * #15333 — issues abertas deste check cujo sábado o store local JÁ prova
 * agendado (`highlights` em `06-weekly-published.json`). Pura (o store vem
 * de `readStore`).
 *
 * Por que existe: o alarme só avalia o sábado corrente. O sábado da issue
 * aberta sai do escopo na semana seguinte e nunca mais é relido, e a issue só
 * fechava pela ausência (`CLOSE_ALARM_ISSUE_AFTER_RUNS` = 2 sábados): toda
 * issue ficava ~14 dias aberta, mesmo com a retro agendada horas depois do
 * alarme (#14412 e #14832, ambas agendadas no próprio sábado). Com prova
 * positiva no store, o achado deixou de reproduzir de fato e fecha na
 * próxima execução, sem esperar a histerese da ausência.
 *
 * Fora daqui (segue o streak de ausência, inalterado): entry fechada, de
 * família `evento`, de outro check (`weekly-cancelling-stuck`), e sábado sem
 * prova no store (inclusive o sábado perdido de verdade, que segue fechando
 * por ausência depois que sai da janela).
 */
export function planProvenScheduledCloses(
  state: AlarmIssuesState,
  readStore: (saturday: string) => unknown,
): ProvenScheduledClose[] {
  const prefix = `${RETRO_SEMANAL_STALENESS_CHECK}:`;
  const out: ProvenScheduledClose[] = [];
  for (const [key, entry] of Object.entries(state)) {
    if (!key.startsWith(prefix) || entry.closedAt) continue;
    if ((entry.family ?? "estado") === "evento") continue;
    const saturday = key.slice(prefix.length);
    if (!/^\d{6}$/.test(saturday)) continue;
    if (!storeHasModeEvidence(readStore(saturday), "highlights")) continue;
    out.push({ key, issueNumber: entry.issueNumber, saturday });
  }
  return out;
}

/**
 * Fecha (via `gh`) cada issue de `planProvenScheduledCloses` e devolve o
 * estado com `closedAt` gravado. Fail-soft: `gh` falhou → a entry fica como
 * estava e o streak de ausência segue valendo nesta mesma execução.
 */
export function applyProvenScheduledCloses(
  plan: readonly ProvenScheduledClose[],
  state: AlarmIssuesState,
  opts: { cwd: string; run?: GhRunFn; now?: Date },
): { nextState: AlarmIssuesState; closed: number[]; failed: number[] } {
  const run = opts.run ?? defaultAlarmGhRun;
  const now = opts.now ?? new Date();
  const nextState: AlarmIssuesState = { ...state };
  const closed: number[] = [];
  const failed: number[] = [];
  for (const p of plan) {
    const comment =
      `Fechada automaticamente: o carrossel "highlights" do sábado ${p.saturday} consta agendado em ` +
      `data/weekly/${p.saturday}/06-weekly-published.json (#15333).`;
    const res = closeAlarmIssueWithComment(p.issueNumber, comment, "not planned", opts.cwd, run);
    if (res.status !== 0) {
      failed.push(p.issueNumber);
      continue;
    }
    closed.push(p.issueNumber);
    const entry = nextState[p.key]!;
    nextState[p.key] = { ...entry, closedAt: now.toISOString() };
  }
  return { nextState, closed, failed };
}

export interface RetroSemanalReconcileResult {
  nextState: AlarmIssuesState;
  findingOutcomes: AlarmFindingOutcome[];
  provenClosed: number[];
  provenFailed: number[];
  /** Só no dry-run: o plano da reconciliação genérica e os fechamentos por prova. */
  dryRunActions?: AlarmReconcileAction[];
  dryRunProven?: ProvenScheduledClose[];
}

/**
 * Reconciliação completa das issues do alarme, chamada pelo `main()` (#15333):
 * primeiro fecha os sábados provados agendados, depois roda o
 * `applyAlarmReconciliation` genérico sobre o estado já atualizado. Com
 * `dryRun`, só planeja (nem `gh` nem estado).
 */
export function reconcileRetroSemanalAlarmIssues(
  alarmFindings: readonly AlarmFinding[],
  alarmState: AlarmIssuesState,
  opts: { cwd: string; readStore: (saturday: string) => unknown; run?: GhRunFn; now?: Date; dryRun?: boolean },
): RetroSemanalReconcileResult {
  const proven = planProvenScheduledCloses(alarmState, opts.readStore);
  if (opts.dryRun) {
    const simulated: AlarmIssuesState = { ...alarmState };
    for (const p of proven) simulated[p.key] = { ...simulated[p.key]!, closedAt: "dry-run" };
    return {
      nextState: alarmState,
      findingOutcomes: [],
      provenClosed: [],
      provenFailed: [],
      dryRunActions: planAlarmReconciliation(alarmFindings, simulated, CLOSE_ALARM_ISSUE_AFTER_RUNS),
      dryRunProven: proven,
    };
  }
  const { nextState: afterProven, closed, failed } = applyProvenScheduledCloses(proven, alarmState, {
    cwd: opts.cwd,
    run: opts.run,
    now: opts.now,
  });
  const { nextState, findingOutcomes } = applyAlarmReconciliation(alarmFindings, afterProven, {
    cwd: opts.cwd,
    closeAfterRuns: CLOSE_ALARM_ISSUE_AFTER_RUNS,
    run: opts.run,
    now: opts.now,
  });
  return { nextState, findingOutcomes, provenClosed: closed, provenFailed: failed };
}

const fetchJsonWithTimeout: FetchJsonFn = async (url, token) => {
  const res = await fetch(url, {
    headers: { "X-Diaria-Token": token },
    signal: AbortSignal.timeout(WORKER_FETCH_TIMEOUT_MS),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Worker HTTP ${res.status} em ${url}: ${body.slice(0, 200)}`);
  }
  return res.json();
};

/** GET `/list` no Worker. Nunca lança — falha vira `{ok: false, error}`. */
export async function lookupWorkerQueue(
  rootDir: string = ROOT,
  fetchJson: FetchJsonFn = fetchJsonWithTimeout,
): Promise<RetroSemanalWorkerLookup> {
  const workerUrl = resolveLinkedinWorkerUrl(rootDir);
  const token = resolveSocialWorkerToken();
  if (!workerUrl || !token) {
    return { ok: false, error: "DIARIA_LINKEDIN_CRON_URL/DIARIA_LINKEDIN_CRON_TOKEN ausente" };
  }
  try {
    const list = await fetchWorkerList(workerUrl, token, fetchJson);
    if (!list || !Array.isArray(list.items)) return { ok: false, error: "resposta de /list sem `items`" };
    return { ok: true, items: list.items };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

/** Flags aceitas; o resto sai 1 antes de qualquer I/O, `--help` sai 0 (#12503). */
export const CLI_SPEC: CliSpec = {
  script: "scripts/retro-semanal-staleness-alarm.ts",
  booleans: ["dry-run"],
  values: ["to", "saturday"],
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
  const saturdayArg = getArg(argv, "saturday");
  // Ternário truthy (#6149): `--saturday ""` cai no default, não no erro.
  const saturday = saturdayArg ? saturdayArg : toAAMMDD(mostRecentSaturday(new Date()));
  if (!/^\d{6}$/.test(saturday)) {
    throw new Error(`--saturday precisa ser AAMMDD (recebido: ${saturday})`);
  }

  const store = readWeeklyStore(saturday);
  const worker = needsWorkerLookup(store) ? await lookupWorkerQueue(ROOT) : null;
  const evaluation = evaluateRetroSemanalStalenessAlarm(saturday, store, worker);
  console.log(
    `${LOG_PREFIX} saturday=${saturday} store=${store === null ? "ausente" : "presente"} ` +
      `highlights=${evaluation.highlightsSource} clicked=${evaluation.clickedSource} ` +
      `worker=${evaluation.workerConsulted ? "consultado" : evaluation.workerError ? `falhou (${evaluation.workerError})` : "não consultado"} ` +
      `verdict=${evaluation.verdict}`,
  );

  // #12421: entrada presa em `cancelling` (qualquer semana) entra no mesmo
  // estado de alarm-issues, com check e fingerprint próprios.
  const stuck = scanStuckCancellingEntries(ROOT, new Date());
  const stuckFindings = stuck.map(toStuckCancellingFinding);
  console.log(`${LOG_PREFIX} entradas presas em "cancelling" com horário antigo passado: ${stuck.length}`);

  const alarmFindings: AlarmFinding[] = [
    ...(evaluation.verdict === "alarm-missing" ? [toAlarmFinding(evaluation)] : []),
    ...stuckFindings,
  ];
  const alarmState = loadAlarmIssuesState(ALARM_ISSUES_STATE_PATH);

  const readStoreFromRoot = (sat: string) => readWeeklyStore(sat, ROOT);

  if (isDryRun) {
    const dry = reconcileRetroSemanalAlarmIssues(alarmFindings, alarmState, {
      cwd: ROOT,
      readStore: readStoreFromRoot,
      dryRun: true,
    });
    const actions = dry.dryRunActions ?? [];
    const proven = dry.dryRunProven ?? [];
    console.log(
      `${LOG_PREFIX} --dry-run: ${proven.length} issue(s) fechariam por agendamento provado no store ` +
        `(${proven.map((p) => `#${p.issueNumber}/${p.saturday}`).join(", ") || "nenhuma"}); ` +
        `${actions.length} ação(ões) de issue seriam tomadas ` +
        `(${actions.map((a) => a.kind).join(", ") || "nenhuma"}) — gh NÃO foi chamado, e-mail NÃO avaliado.`,
    );
    return;
  }

  const { nextState, findingOutcomes, provenClosed, provenFailed } = reconcileRetroSemanalAlarmIssues(alarmFindings, alarmState, {
    cwd: ROOT,
    readStore: readStoreFromRoot,
  });
  saveAlarmIssuesState(nextState, ALARM_ISSUES_STATE_PATH);
  for (const n of provenClosed) console.log(`${LOG_PREFIX} issue #${n} fechada: sábado agendado provado no store (#15333).`);
  for (const n of provenFailed) console.error(`${LOG_PREFIX} issue #${n}: falha ao fechar (gh) — segue no streak de ausência.`);
  for (const outcome of findingOutcomes) {
    if (outcome.action === "failed") {
      console.error(`${LOG_PREFIX} issue não criada/reusada: ${outcome.error}`);
    } else {
      console.log(`${LOG_PREFIX} issue #${outcome.issueNumber} (${outcome.action}): ${outcome.url}`);
    }
  }

  if (findingOutcomes.length === 0) {
    console.log(`${LOG_PREFIX} sábado ${saturday} OK — nenhum alarme necessário.`);
    return;
  }

  // Um e-mail por tipo de achado: cada um tem o próprio texto e a própria ação.
  const stalenessOutcomes = findingOutcomes.filter((o) => o.check !== WEEKLY_CANCELLING_STUCK_CHECK);
  const stuckOutcomes = findingOutcomes.filter((o) => o.check === WEEKLY_CANCELLING_STUCK_CHECK);
  if (stalenessOutcomes.length > 0) {
    await emailOutcomes(stalenessOutcomes, (qualifying) => buildRetroSemanalStalenessAlarmEmail(evaluation, qualifying[0]), toOverride, `saturday=${saturday}`);
  }
  if (stuckOutcomes.length > 0) {
    const byFingerprint = new Map(stuck.map((e, i) => [stuckFindings[i].fingerprint, e]));
    await emailOutcomes(
      stuckOutcomes,
      (qualifying) =>
        buildStuckCancellingEmail(
          qualifying.flatMap((o) => byFingerprint.get(o.fingerprint) ?? []),
          qualifying,
        ),
      toOverride,
      `${stuckOutcomes.length} entrada(s) "cancelling"`,
    );
  }
}

async function emailOutcomes(
  outcomes: Parameters<typeof notifyEditorForOutcomes>[0],
  build: Parameters<typeof notifyEditorForOutcomes>[2],
  toOverride: string,
  label: string,
): Promise<void> {
  const result = await notifyEditorForOutcomes(outcomes, "acao", build, {
    cwd: ROOT,
    platformConfigPath: PLATFORM_CONFIG_PATH,
    emailTo: toOverride,
    // Mesmo racional do irmão (#8271): 1 ocorrência por achado; retry reusa
    // a issue e não re-emite e-mail sob `legacy`.
    legacyResendIntent: "dedupe-new-occurrences-only",
  });
  if (result.qualifying.length === 0) {
    console.log(`${LOG_PREFIX} política '${result.emailPolicy}': nenhum e-mail necessário pra este outcome (${label}).`);
  } else if (result.emailSent) {
    console.log(`${LOG_PREFIX} e-mail de alarme enviado (${label}).`);
  } else {
    console.error(`${LOG_PREFIX} falha ao enviar e-mail (${label}): ${result.emailError}`);
  }
}

if (isMainModule(import.meta.url)) {
  // #9911: process.exitCode (via runCli), nunca process.exit() depois de fetch.
  void runCli(main, { onError: (e) => console.error(`${LOG_PREFIX} erro:`, e) });
}
