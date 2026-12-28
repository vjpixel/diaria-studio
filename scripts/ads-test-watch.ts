#!/usr/bin/env node
/**
 * scripts/ads-test-watch.ts (#5845)
 *
 * Task diária `Diaria-Ads-Test-Watch` — cobra sozinha os marcos do ciclo de
 * vida do teste de 3 canais pagos (#5524) que hoje dependem só da memória
 * do editor. Lógica pura em `scripts/lib/ads-test-watch.ts`
 * (`planAdsTestWatchActions` + os builders de e-mail) — este arquivo é só
 * I/O: ler `run-state.json`/`clicks-2608.csv`, enviar e-mail, invocar
 * `build-origem-map.ts` + `cac-report.ts` (SEMPRE nessa ordem, imediatamente
 * um após o outro — §7.2), comentar em #5838.
 *
 * **Lê relatório de gasto das APIs pagas (Google/Meta/Microsoft Ads) —
 * NUNCA escreve nelas (#8240 item 3).** Até o #8240 este script só lia
 * `clicks-2608.csv` (reconciliado manualmente, §8.3), invisível pro gasto
 * pós-retomada enquanto ninguém digita a linha do dia. Ler relatório de
 * gasto não gera custo — mesmo caminho REST fail-soft de
 * `scripts/lib/ads-campaign-economics-fetch.ts` (usado pela tela `/ads`,
 * #7536) — e complementa o CSV, nunca o substitui: sem NENHUMA linha ainda
 * no CSV pra um braço, a fonte automática não tem baseline pra
 * complementar (`resolveArmSpend`, `scripts/lib/ads-test-watch.ts`).
 * Credencial ausente/erro de rede é fail-soft (o braço cai pro CSV com
 * rótulo `fonte manual, até DD/MM`), nunca aborta a task inteira.
 *
 * Uso:
 *   npx tsx scripts/ads-test-watch.ts               # avalia + age
 *   npx tsx scripts/ads-test-watch.ts --dry-run      # avalia + imprime, não envia e-mail nem grava estado
 *   npx tsx scripts/ads-test-watch.ts --to email@x   # override do destinatário
 *
 * Guard: se o junction `data/` (Google Drive) não estiver montado, aborta
 * graciosamente (exit 0, log informativo) — mesmo padrão de
 * `scripts/lib/exec-mode.ts` — em vez de tentar ler paths que não existem
 * numa sessão cloud/clone fresco.
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { hasFlag, getArg, getStringArg, getIntArg, isMainModule, applyCliAction, type CliSpec } from "./lib/cli-args.ts";
import { runCli } from "./lib/cli-exit.ts";
import { writeFileAtomic } from "./lib/atomic-write.ts";
import { notifyEditor, notifyEditorResultReachedEditor, type NotifyEditorFinding, type NotifyEditorResult } from "./lib/editor-notify.ts";
import { resolveEditorEmail } from "./lib/inbox-stats.ts";
import { detectExecMode } from "./lib/exec-mode.ts";
import { addDays } from "./lib/ads-test-schedule.ts";
import { assertValidRunState, type AdsTestRunState } from "./lib/ads-test-run-state.ts";
import {
  DEFAULT_DB_PATH as DEFAULT_STORE_DB_PATH,
  openDiariaSubscribersDbSafe,
  getSubscriptionAsOf,
} from "./lib/diaria-subscribers-db.ts";
import { buildCacCompatibleSubscribersFromStore } from "./lib/leitor-store.ts";
import { applyOrigemOverride, filterInternalAndTestSubscribers, type CacReport } from "./lib/cac.ts";
import { spawnGhSync, type GhSpawnResult } from "./lib/shared/gh-run.ts";
import { main as buildOrigemMapMain } from "./build-origem-map.ts";
import { main as cacReportMain, cacReportSnapshotId, cacReportRelPath, DEFAULT_ORIGEM_MAP_PATH, loadOrigemIndex } from "./cac-report.ts";
import { reportId } from "./lib/reports-registry.ts";
import {
  planAdsTestWatchActions,
  emptyAdsTestWatchState,
  markReligarBrevoTriggered,
  markApuracaoCompleted,
  parseClicksCsv,
  findMissingClicksBracosForDate,
  evaluateSpendOverageDeathCondition,
  evaluateSpendWarning,
  projectBudgetCrossing,
  resolveArmSpend,
  buildSpendWatchDigestSection,
  buildMissingD0OverdueEmail,
  buildMissingClicksCoverageEmail,
  buildDeathConditionEmail,
  buildReligarBrevoDueEmail,
  buildApuracaoStoreStaleEmail,
  buildApuracaoSuccessEmail,
  buildApuracaoZeroCadastrosEmail,
  buildApuracaoCohortGuardEmail,
  detectZeroCadastrosAcrossArmsFromReport,
  evaluateStoreFreshness,
  computeApuracaoArmStats,
  evaluateApuracaoCohortGuard,
  DEFAULT_PLANNED_DAILY_BUDGET_BRL,
  DEFAULT_NOMINAL_ARM_BUDGET_BRL,
  type AdsTestWatchState,
  type ClicksCsvRow,
} from "./lib/ads-test-watch.ts";
import { normalizePauseIntervals, dailyBudgetForDate, type AdsTestRunStateWithPause } from "./lib/ads-test-pause-window.ts";
import { fetchCampaignEconomicsSources } from "./lib/ads-campaign-economics-fetch.ts";
import { resolveKitConfig } from "./lib/kit-config.ts";
import { getScheduledTaskByName } from "./lib/scheduled-tasks.ts";
import { unitBaseName } from "./lib/systemd-units.ts";
import { queryUnitState, type QueryUnitStateResult } from "./lib/systemd-unit-state.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const AQUISICAO_DIR = resolve(ROOT, "data/aquisicao");
export const DEFAULT_RUN_STATE_PATH = resolve(AQUISICAO_DIR, "teste-2608/run-state.json");
export const DEFAULT_WATCH_STATE_PATH = resolve(AQUISICAO_DIR, "teste-2608/watch-state.json");
export const DEFAULT_CLICKS_CSV_PATH = resolve(AQUISICAO_DIR, "clicks-2608.csv");
const PLATFORM_CONFIG_PATH = resolve(ROOT, "platform.config.json");
const LOG_PREFIX = "[ads-test-watch]";

/** Data planejada de acendimento, sem `run-state.json` ainda — recomendação
 *  registrada em `data/aquisicao/campanhas-260816/00-PROTOCOLO.md`
 *  ("Data recomendada para o D0: 26/08/2026", revisto 21/08). Documento vive
 *  fora do git (`data/`), então este valor pode divergir se a decisão mudar
 *  sem o código acompanhar — por isso é sempre overridável via
 *  `--planned-d0`, e deixa de importar assim que `run-state.json` existir
 *  (o pré-registro real substitui a recomendação em prosa). */
export const DEFAULT_PLANNED_D0 = "2026-08-26";

/** Issue que rastreia o religamento de `Diaria-Brevo-Diaria-Evaluate`
 *  (#5838) — comentar nela em vez de reimplementar o mecanismo. */
export const RELIGAR_BREVO_ISSUE_NUMBER = 5838;

export interface CacReportRunResult {
  ok: boolean;
  zeroCadastrosArms: readonly string[];
  cohortProblems?: readonly string[];
  coverageLines?: readonly string[];
}

export interface AdsTestWatchDeps {
  runStatePath: string;
  watchStatePath: string;
  clicksCsvPath: string;
  plannedD0: string | null;
  plannedDailyBudgetBRL: number;
  now: () => Date;
  /** #7960 — portão único de notificação (`scripts/lib/editor-notify.ts`),
   *  não mais `sendGmailMessage` direto. Todos os 6 achados desta task são
   *  severidade `"urgente"` (mesma classificação do #7957 pra esta task —
   *  dinheiro/CAC/religamento de canal em risco); a decisão de mandar
   *  e-mail (vs. só abrir/atualizar a issue) fica com o portão
   *  (`email_policy`), nunca com este script. Injetável só pra teste —
   *  produção sempre `notifyEditor` real. */
  notify: (finding: NotifyEditorFinding) => Promise<NotifyEditorResult>;
  /** Roda `build-origem-map.ts` (sempre ANTES de `runCacReport`, #7.2) —
   *  retorna `ok:false` se o script sinalizar falha via `process.exitCode`. */
  runBuildOrigemMap: () => boolean;
  /** Roda `cac-report.ts --snapshot {date} --fonte store` (#8238 — a coorte
   *  do teste 2608 nasce no Kit, nunca no snapshot Beehiiv) e AGUARDA o
   *  resultado (`cacReportMain` é async — bug corrigido no #8238: antes
   *  disto o `await` faltava e o sucesso era decidido antes do relatório
   *  existir de fato). `zeroCadastrosArms` vem de
   *  `detectZeroCadastrosAcrossArmsFromReport` sobre o `CacReport` que
   *  `cac-report.ts::main()` agora retorna — `[]` quando `ok:false` (não dá
   *  pra avaliar cadastros de um relatório que não rodou).
   *
   *  `cohortProblems`/`coverageLines` (#8238, resíduo do #8481) vêm de
   *  `evaluateApuracaoCohortGuard`: braço zerado no relatório com cadastro
   *  no store, ou cobertura de entrega da coorte abaixo do piso. Qualquer
   *  `cohortProblems` não-vazio impede marcar a apuração como concluída.
   *  Opcionais só pra teste — `realCacReport` sempre preenche.
   *
   *  `runStatePath` (#8238, Emenda 17/09): repassado como `--apuracao-2608`,
   *  anexa ao relatório congelado a seção da Emenda (coorte por fase, custo
   *  por leitor-v1, sem-sinal, razão detectável) e grava o extrato da coorte. */
  runCacReport: (snapshotDate: string, bracos: readonly string[], runStatePath?: string) => Promise<CacReportRunResult>;
  /** #8238 — gate de usabilidade da apuração: frescor do STORE (de onde a
   *  coorte é lida), não mais o snapshot Beehiiv. Produção:
   *  `realIsStoreFresh` (última ingestão Kit em `subscription.updated_at`). */
  isStoreFresh: (now: Date) => { usable: boolean; reason: string | null };
  commentOnReligarBrevoIssue: (body: string) => GhSpawnResult;
  /** Injetável só pra teste (evita depender do junction `data/` real do
   *  worktree que roda a suíte) — em produção sempre `detectExecMode`. */
  execMode: () => "local" | "cloud";
  /** #8240 item 3 — busca o gasto diário AO VIVO dos 3 canais pra
   *  complementar `clicks-2608.csv` nos dias depois da última linha
   *  reconciliada. `braco -> Map<data YYYY-MM-DD, gastoBrl do dia>`.
   *  Fail-soft por natureza (nunca lança) — credencial ausente/erro de
   *  rede em QUALQUER fonte não impede as demais nem aborta a task;
   *  `resolveArmSpend` (`scripts/lib/ads-test-watch.ts`) trata a ausência
   *  de dado pra um braço como fallback pro CSV, rotulado. */
  fetchAutoSpend: () => Promise<Map<string, Map<string, number>>>;
  /** #8853/#8855 — estado ATUAL de `Diaria-Brevo-Diaria-Evaluate`: `true` só
   *  quando o registro declara `enabled` (ausente ou `true`) **E** o timer
   *  systemd real (`diaria-brevo-diaria-evaluate.timer`, consultado no
   *  `300` via `systemctl --user show`) confirma `LoadState`/`ActiveState`
   *  ativos — `enabled: true` no registro sozinho NUNCA basta
   *  (comentário da entrada `Diaria-Brevo-Diaria-Evaluate` em
   *  `scheduled-tasks-table.ts`: "enabled:true não é a mesma coisa que
   *  armada no 300"). `false` = desarmada de propósito no registro OU
   *  confirmado inativo no timer real. `null` = indeterminado (task não
   *  encontrada no registro, ou a consulta ao timer real falhou/não pôde
   *  confirmar) — fail-safe: `null`/`false` fazem o alarme disparar igual,
   *  melhor ruído a mais do que perder um religamento (#8851/#8855).
   *  Injetável só pra teste — produção sempre `realResolveBrevoTaskEnabled`. */
  resolveBrevoTaskEnabled: () => boolean | null;
}

/** Nome exato da task em `scripts/lib/scheduled-tasks.ts` (#8853). */
export const BREVO_DIARIA_TASK_NAME = "Diaria-Brevo-Diaria-Evaluate";

/**
 * #8855 — corrige o achado do #8854: o atalho de "já religada" confiava só
 * no flag DECLARADO `enabled` do registro, nunca no timer systemd REAL do
 * `300`. Um teste que desarme a task no servidor (`systemctl --user disable
 * diaria-brevo-diaria-evaluate.timer`) sem tocar no registro fazia o alarme
 * nunca disparar de novo — a falha silenciosa oposta à do #8851.
 *
 * `queryLiveTimerState` injetável só pra teste (default = `queryUnitState`
 * real, que roda `systemctl --user show` — este script já assume que roda
 * NO `300`, mesma máquina que arma o timer, ver
 * `docs/scheduled-tasks-registry.md` — "Diaria-Ads-Test-Watch" — nenhum SSH
 * necessário).
 */
export function realResolveBrevoTaskEnabled(
  queryLiveTimerState: (unit: string) => QueryUnitStateResult = queryUnitState,
): boolean | null {
  const task = getScheduledTaskByName(BREVO_DIARIA_TASK_NAME);
  if (!task) return null;
  if (task.enabled === false) return false;
  const timerUnit = `${unitBaseName(BREVO_DIARIA_TASK_NAME)}.timer`;
  const live = queryLiveTimerState(timerUnit);
  if (!live.state) {
    console.warn(
      `${LOG_PREFIX} não foi possível confirmar o estado real de ${timerUnit} (${live.error ?? "motivo desconhecido"}) — tratando como indeterminado.`,
    );
    return null;
  }
  const isArmedForReal = live.state.loadState !== "not-found" && live.state.activeState === "active";
  return isArmedForReal;
}

function realBuildOrigemMap(): boolean {
  const priorExitCode = process.exitCode;
  process.exitCode = undefined;
  buildOrigemMapMain([]);
  const failed = process.exitCode !== undefined && process.exitCode !== 0;
  process.exitCode = priorExitCode;
  return !failed;
}

/** argv do `cac-report` da apuração (#8238). Com o run-state, a leitura do
 *  store é cortada no próprio `apuracao_snapshot` (`--corte`). @pure */
export function buildApuracaoCacReportArgv(snapshotDate: string, runStatePath?: string): string[] {
  return [
    "--snapshot", snapshotDate, "--fonte", "store",
    ...(runStatePath ? ["--apuracao-2608", runStatePath, "--corte", snapshotDate] : []),
  ];
}

/**
 * #8238: `cacReportMain` é `async` — este wrapper agora `await`a a Promise
 * ANTES de decidir sucesso (o bug original: `cacReportMain([...])` era
 * chamado sem `await`, então `failed` era lido antes do relatório existir
 * de fato, e uma rejeição pós-`await` interno virava rejeição não tratada).
 * `--fonte store` (#8238): a coorte do teste 2608 nasce no Kit, nunca no
 * snapshot Beehiiv — ver docstring de `AdsTestWatchDeps.runCacReport`.
 */
async function realCacReport(snapshotDate: string, bracos: readonly string[], runStatePath?: string): Promise<CacReportRunResult> {
  const priorExitCode = process.exitCode;
  process.exitCode = undefined;
  // #8238 (Emenda 17/09): com o run-state, o relatório congelado ganha a seção
  // da apuração (coorte por fase, custo por leitor-v1, razão detectável) e
  // o corte por `event.ts` no mesmo dia (#8238: rodar de novo dá o mesmo número).
  const report = await cacReportMain(buildApuracaoCacReportArgv(snapshotDate, runStatePath));
  const failed = process.exitCode !== undefined && process.exitCode !== 0;
  process.exitCode = priorExitCode;
  // `!report` sem exitCode != 0 não deveria acontecer (todo `return null` de
  // `cacReportMain` seta exitCode=1), mas se acontecer é falha, nunca
  // sucesso — um relatório que não existe não pode virar "apuração concluída".
  if (failed || !report) return { ok: false, zeroCadastrosArms: [] };
  const guard = loadApuracaoCohortGuard(report, bracos);
  return {
    ok: true,
    zeroCadastrosArms: detectZeroCadastrosAcrossArmsFromReport(report, bracos),
    cohortProblems: guard.problems,
    coverageLines: guard.coverageLines,
  };
}

/**
 * #8238 (itens 5a/5b) — relê a coorte do store (mesma montagem que
 * `cac-report.ts --fonte store` usa, menos contas internas/teste) e avalia
 * o guard de coorte contra o relatório recém-gerado. Store ilegível aqui
 * (ele acabou de ser lido pelo `cac-report`) vira PROBLEMA, nunca "passa":
 * sem o guard avaliado não há como afirmar que a coorte é confiável.
 *
 * #10595: a coorte do store passa pelo MESMO mapa de origem que o
 * `cac-report --fonte store` aplica (`applyOrigemOverride` antes do filtro
 * de internos, cac-report.ts) — sem isso, um e-mail que o
 * `build-origem-map` reatribuiu a outro canal contava 0 no relatório e 1 no
 * store, e o guard bloqueava a apuração todo dia com alarme falso.
 * `origemMapPath` default = o mesmo default do `cac-report` (que
 * `realCacReport` chama sem `--origem`); mapa ausente/ilegível cai no
 * `utm_source` cru, igual ao relatório.
 */
export function loadApuracaoCohortGuard(
  report: CacReport,
  bracos: readonly string[],
  storeDbPath: string = DEFAULT_STORE_DB_PATH,
  origemMapPath: string = DEFAULT_ORIGEM_MAP_PATH,
): { problems: string[]; coverageLines: string[] } {
  // `existsSync` antes: `openDiariaSubscribersDb` CRIA um store vazio num
  // path ausente — e um store vazio "passaria" no guard (0 ativos).
  const db = existsSync(storeDbPath) ? openDiariaSubscribersDbSafe(storeDbPath) : null;
  if (!db) {
    return { problems: [`store ilegível em ${storeDbPath} — guard de coorte não pôde ser avaliado.`], coverageLines: [] };
  }
  try {
    const { index: origemIndex } = loadOrigemIndex(origemMapPath);
    const overridden = applyOrigemOverride(buildCacCompatibleSubscribersFromStore(db), origemIndex);
    const subs = filterInternalAndTestSubscribers(overridden).kept;
    return evaluateApuracaoCohortGuard(computeApuracaoArmStats(subs, report.rows, bracos));
  } catch (e) {
    return { problems: [`falha ao avaliar o guard de coorte no store: ${(e as Error).message}`], coverageLines: [] };
  } finally {
    db.close();
  }
}

/** #8238 — frescor do store (última ingestão do Kit), ver
 *  `evaluateStoreFreshness`. Store ausente/ilegível = inutilizável. */
export function realIsStoreFresh(now: Date, storeDbPath: string = DEFAULT_STORE_DB_PATH): { usable: boolean; reason: string | null } {
  const db = existsSync(storeDbPath) ? openDiariaSubscribersDbSafe(storeDbPath) : null;
  if (!db) return { usable: false, reason: `store não encontrado/ilegível em ${storeDbPath}` };
  try {
    return evaluateStoreFreshness(getSubscriptionAsOf(db, ["kit"]), now.toISOString());
  } catch (e) {
    return { usable: false, reason: `falha ao ler o frescor do store: ${(e as Error).message}` };
  } finally {
    db.close();
  }
}

/**
 * Implementação real de `fetchAutoSpend` — `fetchCampaignEconomicsSources`
 * já é fail-soft POR FONTE (uma credencial ausente vira `{error}` daquela
 * fonte só); aqui só reagrupamos `ChannelDailyMetric[]` (1 linha por
 * canal+dia) em `braco -> Map<data, gastoBrl>`, e envolvemos a chamada
 * inteira num try/catch extra — uma falha de rede não capturada por
 * `fetchCampaignEconomicsSources` (ex: `fetch` global ausente/polyfill
 * quebrado) não pode derrubar `Diaria-Ads-Test-Watch`, que tem outras 4
 * checagens a fazer no mesmo dia.
 */
async function realFetchAutoSpend(): Promise<Map<string, Map<string, number>>> {
  const out = new Map<string, Map<string, number>>();
  try {
    const kitResult = resolveKitConfig();
    const result = await fetchCampaignEconomicsSources(fetch as typeof fetch, kitResult.ok ? kitResult.config : null, {
      lookbackDays: 30,
    });
    for (const m of result.metrics) {
      if (!out.has(m.canal)) out.set(m.canal, new Map());
      out.get(m.canal)!.set(m.date, m.gastoBrl);
    }
    const errs = Object.entries(result.sources)
      .filter(([, s]) => s.error)
      .map(([k, s]) => `${k}: ${s.error}`);
    if (errs.length > 0) console.warn(`${LOG_PREFIX} fonte automática de gasto com falha parcial — ${errs.join(" | ")}`);
  } catch (e) {
    console.warn(`${LOG_PREFIX} fonte automática de gasto indisponível (${e instanceof Error ? e.message : e}) — braços caem pro CSV manual.`);
  }
  return out;
}

function defaultDeps(argv: string[]): AdsTestWatchDeps {
  const toOverride = getArg(argv, "to");
  return {
    runStatePath: getArg(argv, "run-state-path") || DEFAULT_RUN_STATE_PATH,
    watchStatePath: getArg(argv, "watch-state-path") || DEFAULT_WATCH_STATE_PATH,
    clicksCsvPath: getArg(argv, "clicks-csv-path") || DEFAULT_CLICKS_CSV_PATH,
    plannedD0: getStringArg(argv, "planned-d0") ?? DEFAULT_PLANNED_D0,
    // getIntArg (não Number(getArg(...) || default)) — distingue flag AUSENTE
    // (undefined -> default) de flag PRESENTE mas vazia/inválida (lança, em
    // vez de colapsar em 0/NaN silencioso; ver docstring de getArg em
    // scripts/lib/cli-args.ts, guard #4573).
    plannedDailyBudgetBRL: getIntArg(argv, "planned-daily-budget", { min: 1 }) ?? DEFAULT_PLANNED_DAILY_BUDGET_BRL,
    now: () => new Date(),
    notify: (finding) => notifyEditor(finding, { cwd: ROOT, emailTo: toOverride || undefined, platformConfigPath: PLATFORM_CONFIG_PATH }),
    runBuildOrigemMap: realBuildOrigemMap,
    runCacReport: realCacReport,
    isStoreFresh: (now) => realIsStoreFresh(now),
    commentOnReligarBrevoIssue: (body) =>
      spawnGhSync(["issue", "comment", String(RELIGAR_BREVO_ISSUE_NUMBER), "--body", body], ROOT),
    execMode: () => detectExecMode({ projectRoot: ROOT }),
    fetchAutoSpend: realFetchAutoSpend,
    resolveBrevoTaskEnabled: realResolveBrevoTaskEnabled,
  };
}

function loadRunState(path: string): AdsTestRunState | null {
  if (!existsSync(path)) return null;
  const raw = JSON.parse(readFileSync(path, "utf8"));
  assertValidRunState(raw);
  return raw;
}

function loadWatchState(path: string): AdsTestWatchState {
  if (!existsSync(path)) return emptyAdsTestWatchState();
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<AdsTestWatchState>;
    return {
      religarBrevoTriggeredAt: typeof raw.religarBrevoTriggeredAt === "string" ? raw.religarBrevoTriggeredAt : null,
      apuracaoCompletedAt: typeof raw.apuracaoCompletedAt === "string" ? raw.apuracaoCompletedAt : null,
      apuracaoReportPath: typeof raw.apuracaoReportPath === "string" ? raw.apuracaoReportPath : null,
    };
  } catch {
    return emptyAdsTestWatchState();
  }
}

function saveWatchState(state: AdsTestWatchState, path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileAtomic(path, JSON.stringify(state, null, 2) + "\n");
}

const CLI_SPEC: CliSpec = {
  script: "scripts/ads-test-watch.ts",
  booleans: ["dry-run"],
  values: ["to", "run-state-path", "watch-state-path", "clicks-csv-path", "planned-d0", "planned-daily-budget"],
  usage: [
    "uso: npx tsx scripts/ads-test-watch.ts [--dry-run] [--to <valor>] [--run-state-path <valor>] [--watch-state-path <valor>] [--clicks-csv-path <valor>] [--planned-d0 <valor>] [--planned-daily-budget <valor>] [--help | -h]",
    "Sem --dry-run envia e-mail, comenta em issue e grava estado.",
  ].join("\n"),
};

export async function main(argv: string[] = process.argv.slice(2), depsOverride: Partial<AdsTestWatchDeps> = {}): Promise<void> {
  const exit = applyCliAction(argv, CLI_SPEC);
  if (exit !== null) {
    process.exitCode = exit;
    return;
  }
  loadProjectEnv(ROOT);

  const isDryRun = hasFlag(argv, "dry-run");
  const toOverride = getArg(argv, "to");
  const deps: AdsTestWatchDeps = { ...defaultDeps(argv), ...depsOverride };

  if (deps.execMode() === "cloud") {
    console.log(`${LOG_PREFIX} data/ ausente (modo cloud) — abortando graciosamente, nada a fazer.`);
    return;
  }

  let runState: AdsTestRunState | null;
  try {
    runState = loadRunState(deps.runStatePath);
  } catch (e) {
    console.error(`${LOG_PREFIX} run-state.json corrompido/ilegível: ${(e as Error).message}`);
    process.exitCode = 1;
    return;
  }

  let watchState = loadWatchState(deps.watchStatePath);
  const now = deps.now();
  const nowDateStr = now.toISOString().slice(0, 10);

  const brevoTaskEnabled = deps.resolveBrevoTaskEnabled();
  const plan = planAdsTestWatchActions(nowDateStr, runState, deps.plannedD0, watchState, brevoTaskEnabled);
  console.log(
    `${LOG_PREFIX} ${nowDateStr} runState=${runState ? runState.d0 : "ausente"} brevoTaskEnabled=${brevoTaskEnabled} plan=${JSON.stringify(plan)}`,
  );

  // #8853 — a task já está religada de verdade (`enabled !== false`), então
  // o alarme não tem o que fazer: marca o cursor de idempotência como
  // disparado (sem alarme, sem comentário na issue) pra não reavaliar isto
  // todo dia até o próximo teste reusar o mecanismo. `brevoTaskEnabled ===
  // null` (indeterminado) NUNCA cai aqui — o `!== true` em
  // `planAdsTestWatchActions` já garante que só disparamos este atalho
  // quando temos certeza (`true`), fail-safe pro resto.
  if (runState && nowDateStr >= runState.religar_brevo && watchState.religarBrevoTriggeredAt == null && brevoTaskEnabled === true) {
    console.log(`${LOG_PREFIX} religar-brevo: já religada, nada a fazer.`);
    if (!isDryRun) {
      watchState = markReligarBrevoTriggered(watchState, now.toISOString());
      saveWatchState(watchState, deps.watchStatePath);
    }
  }

  const findings: NotifyEditorFinding[] = [];
  // #8432 — os 2 cursores de idempotência (religarBrevoTriggeredAt/
  // apuracaoCompletedAt) só podem avançar quando a notificação do achado
  // CORRESPONDENTE de fato chegar ao editor (`notifyEditorResultReachedEditor`,
  // scripts/lib/editor-notify.ts) — nunca incondicionalmente. Por isso a
  // mutação fica pendente aqui (candidata, baseada no `watchState` original,
  // nunca em cima de si mesma) e só é aplicada depois do laço de
  // notificação no fim de `main`, quando o resultado de `deps.notify` pro
  // `check` respectivo já é conhecido. Os side effects que a acompanham
  // (comentário no #5838, build-origem-map+cac-report) continuam rodando
  // incondicionalmente — só o CURSOR fica condicionado; se ele não avançar,
  // a próxima execução re-tenta tudo, inclusive o alarme.
  let pendingReligarBrevoState: AdsTestWatchState | null = null;
  let pendingApuracaoState: AdsTestWatchState | null = null;

  if (plan.alarmMissingD0Overdue && deps.plannedD0) {
    const { subject, body } = buildMissingD0OverdueEmail(deps.plannedD0, nowDateStr);
    findings.push({
      check: "ads-test-watch-d0-overdue",
      fingerprint: `d0-overdue:${deps.plannedD0}`,
      severity: "urgente",
      subject,
      body,
    });
  }

  if ((plan.checkClicksCoverage || plan.checkDeathConditions) && runState) {
    const csvContent = existsSync(deps.clicksCsvPath) ? readFileSync(deps.clicksCsvPath, "utf8") : "";
    if (!csvContent.trim()) {
      if (plan.checkClicksCoverage) {
        const yesterday = addDays(nowDateStr, -1);
        const { subject, body } = buildMissingClicksCoverageEmail(runState.bracos, yesterday);
        findings.push({
          check: "ads-test-watch-missing-clicks",
          fingerprint: `missing-clicks:${yesterday}:${[...runState.bracos].sort().join(",")}`,
          severity: "urgente",
          subject,
          body,
        });
      }
    } else {
      try {
        const { rows, errors } = parseClicksCsv(csvContent);
        for (const err of errors) console.error(`${LOG_PREFIX} clicks-2608.csv linha ${err.line}: ${err.reason}`);

        if (plan.checkClicksCoverage) {
          const yesterday = addDays(nowDateStr, -1);
          const missing = findMissingClicksBracosForDate(rows, runState.bracos, yesterday);
          if (missing.length > 0) {
            const { subject, body } = buildMissingClicksCoverageEmail(missing, yesterday);
            findings.push({
              check: "ads-test-watch-missing-clicks",
              fingerprint: `missing-clicks:${yesterday}:${[...missing].sort().join(",")}`,
              severity: "urgente",
              subject,
              body,
            });
          }
        }
        if (plan.checkDeathConditions) {
          const runStateExt = runState as unknown as AdsTestRunStateWithPause;
          const pauseIntervals = normalizePauseIntervals(runStateExt.revisao?.pausa);
          const budgetScheduleByBraco = runStateExt.orcamento_diario_brl ?? {};

          // #8240 item 3 — complementa o CSV com a fonte automática ANTES de
          // avaliar morte/aviso/projeção: os 3 avaliadores operam sobre
          // `rows`, então basta injetar 1 linha "resolvida" por braço (data +
          // acumulado mais recente conhecidos, CSV+automática combinados) —
          // ela vira automaticamente a linha mais recente pros 3 (datas
          // maiores vencem no `reduce` de cada avaliador).
          const autoSpendByCanal = await deps.fetchAutoSpend();
          const resolvedRows: ClicksCsvRow[] = [];
          for (const braco of runState.bracos) {
            const resolved = resolveArmSpend(braco, rows, nowDateStr, autoSpendByCanal.get(braco) ?? null);
            if (resolved.label) console.log(`${LOG_PREFIX} ${braco}: ${resolved.label}`);
            resolvedRows.push({ canal: braco, data_apuracao: resolved.lastKnownDate, gasto_acumulado: resolved.gastoAcumulado });
          }
          const evalRows = [...rows, ...resolvedRows];

          const deathFindings = evaluateSpendOverageDeathCondition(
            evalRows,
            runState.bracos,
            runState.d0,
            nowDateStr,
            deps.plannedDailyBudgetBRL,
            { pauseIntervals, budgetScheduleByBraco },
          );
          if (deathFindings.length > 0) {
            const { subject, body } = buildDeathConditionEmail(deathFindings);
            findings.push({
              check: "ads-test-watch-death-condition",
              fingerprint: `death-condition:${deathFindings.map((f) => f.braco).sort().join(",")}`,
              severity: "urgente",
              subject,
              body,
            });
          }

          // Aviso + projeção (#8240 item 4) — NUNCA e-mail próprio, só
          // console/`--dry-run` aqui; `ads-daily-digest.ts` é quem os
          // consome como seção do e-mail diário que já sai todo dia.
          const warnings = evaluateSpendWarning(evalRows, runState.bracos, runState.d0, nowDateStr, deps.plannedDailyBudgetBRL, {
            pauseIntervals,
            budgetScheduleByBraco,
          });
          const projections = runState.bracos
            .map((braco) => {
              const ritmoFallback = dailyBudgetForDate(nowDateStr, budgetScheduleByBraco[braco], deps.plannedDailyBudgetBRL);
              return projectBudgetCrossing(evalRows, braco, nowDateStr, runState!.fim_janela, DEFAULT_NOMINAL_ARM_BUDGET_BRL, ritmoFallback);
            })
            .filter((p): p is NonNullable<typeof p> => p !== null);
          for (const line of buildSpendWatchDigestSection(warnings, projections)) console.log(`${LOG_PREFIX} ${line}`);
        }
      } catch (e) {
        console.error(`${LOG_PREFIX} falha ao ler/parsear clicks-2608.csv: ${(e as Error).message}`);
      }
    }
  }

  if (plan.triggerReligarBrevo && runState) {
    const { subject, body } = buildReligarBrevoDueEmail(runState.religar_brevo);
    if (!isDryRun) {
      const result = deps.commentOnReligarBrevoIssue(
        `A task \`Diaria-Ads-Test-Watch\` confirma: D+21 (${runState.religar_brevo}) chegou — religar ` +
          `\`Diaria-Brevo-Diaria-Evaluate\` agora (reverter \`enabled: false\` em scripts/lib/scheduled-tasks-table.ts).`,
      );
      if (result.status !== 0) {
        console.error(`${LOG_PREFIX} falha ao comentar em #${RELIGAR_BREVO_ISSUE_NUMBER}: ${result.stderr}`);
      } else {
        console.log(`${LOG_PREFIX} comentário postado em #${RELIGAR_BREVO_ISSUE_NUMBER}.`);
        pendingReligarBrevoState = markReligarBrevoTriggered(watchState, now.toISOString());
      }
    }
    findings.push({
      check: "ads-test-watch-religar-brevo",
      fingerprint: `religar-brevo:${runState.religar_brevo}`,
      severity: "urgente",
      subject,
      body,
    });
  }

  if (plan.runApuracao && runState) {
    // #8238: a coorte vem do store (`--fonte store`), então o gate é o
    // frescor do STORE — não mais o snapshot Beehiiv, que nunca viu a coorte.
    const usability = deps.isStoreFresh(now);
    if (!usability.usable) {
      const { subject, body } = buildApuracaoStoreStaleEmail(runState.apuracao_snapshot, usability.reason ?? "motivo desconhecido");
      findings.push({
        check: "ads-test-watch-apuracao-unusable",
        fingerprint: `apuracao-unusable:${runState.apuracao_snapshot}`,
        severity: "urgente",
        subject,
        body,
      });
      console.error(`${LOG_PREFIX} apuração NÃO rodou — store desatualizado para ${runState.apuracao_snapshot}: ${usability.reason}`);
    } else if (!isDryRun) {
      // SEMPRE build-origem-map.ts imediatamente antes de cac-report.ts (§7.2) —
      // nunca separados, nunca fora de ordem.
      const origemOk = deps.runBuildOrigemMap();
      if (!origemOk) {
        console.error(`${LOG_PREFIX} build-origem-map.ts falhou — apuração abortada, cac-report.ts NÃO rodou.`);
      } else {
        const cacResult = await deps.runCacReport(runState.apuracao_snapshot, runState.bracos, deps.runStatePath);
        if (!cacResult.ok) {
          console.error(`${LOG_PREFIX} cac-report.ts falhou para snapshot ${runState.apuracao_snapshot}.`);
        } else if (cacResult.zeroCadastrosArms.length === runState.bracos.length) {
          // #8238: TODOS os braços zeraram — sinal forte de fonte de dados
          // errada (ex: cac-report.ts ainda lendo o snapshot Beehiiv em vez
          // do store). NUNCA marcar como concluída silenciosamente — alarme
          // que se repete todo dia, mesma disciplina do store desatualizado
          // acima, até o dado aparecer ou o editor investigar.
          const { subject, body } = buildApuracaoZeroCadastrosEmail(runState.apuracao_snapshot, cacResult.zeroCadastrosArms);
          findings.push({
            check: "ads-test-watch-apuracao-zero-cadastros",
            fingerprint: `apuracao-zero-cadastros:${runState.apuracao_snapshot}`,
            severity: "urgente",
            subject,
            body,
          });
          console.error(
            `${LOG_PREFIX} apuração gerou 0 cadastros nos ${runState.bracos.length} braços (${cacResult.zeroCadastrosArms.join(", ")}) — ` +
              `fonte de dados provavelmente errada; NÃO marcando como concluída (#8238).`,
          );
        } else if ((cacResult.cohortProblems ?? []).length > 0) {
          // #8238 itens 5a/5b: 1 braço zerado com cadastro no store, ou
          // cobertura de entrega abaixo do piso — mesmo tratamento do guard
          // de 0 cadastros acima: alarme diário, nunca "concluída".
          const problems = cacResult.cohortProblems ?? [];
          const { subject, body } = buildApuracaoCohortGuardEmail(runState.apuracao_snapshot, problems, cacResult.coverageLines ?? []);
          findings.push({
            check: "ads-test-watch-apuracao-cohort-guard",
            fingerprint: `apuracao-cohort-guard:${runState.apuracao_snapshot}`,
            severity: "urgente",
            subject,
            body,
          });
          for (const p of problems) console.error(`${LOG_PREFIX} guard de coorte: ${p}`);
          console.error(`${LOG_PREFIX} apuração NÃO marcada como concluída — coorte não passou no guard (#8238).`);
        } else {
          // #8238: `realCacReport` sempre roda com `--fonte store` — o id
          // (e portanto o path) leva o sufixo `--store` (`cacReportSnapshotId`,
          // fonte única compartilhada com `cac-report.ts::main()`).
          const snapshotId = cacReportSnapshotId(runState.apuracao_snapshot, "store");
          // #10730: path do arquivo vem de `cacReportRelPath` (o mesmo que
          // `cac-report.ts::main()` escreve, sem prefixo); `reportId` é só o
          // id do registry, usado na URL abaixo.
          const reportPath = cacReportRelPath(snapshotId);
          const reportUrl = `/relatorios/${reportId("cac", snapshotId)}`;
          pendingApuracaoState = markApuracaoCompleted(watchState, now.toISOString(), reportPath);
          const { subject, body } = buildApuracaoSuccessEmail(runState.apuracao_snapshot, reportUrl, cacResult.coverageLines ?? []);
          findings.push({
            check: "ads-test-watch-apuracao-success",
            fingerprint: `apuracao-success:${runState.apuracao_snapshot}`,
            severity: "urgente",
            subject,
            body,
          });
          console.log(`${LOG_PREFIX} apuração congelada gerada: ${reportPath}`);
        }
      }
    }
  }

  if (findings.length === 0) {
    console.log(`${LOG_PREFIX} nada a alarmar/agir hoje.`);
    return;
  }

  const to = toOverride || resolveEditorEmail(PLATFORM_CONFIG_PATH);
  const notifyResultsByCheck = new Map<string, NotifyEditorResult>();
  for (const finding of findings) {
    if (isDryRun) {
      console.log(
        `${LOG_PREFIX} --dry-run: notificaria o editor (severidade ${finding.severity}) pra ${to}:\n--- subject ---\n${finding.subject}\n--- body ---\n${finding.body}`,
      );
      continue;
    }
    const result = await deps.notify(finding);
    notifyResultsByCheck.set(finding.check, result);
    if (result.emailSent) {
      console.log(`${LOG_PREFIX} e-mail enviado pra ${to}: "${finding.subject}"`);
    } else {
      console.log(
        `${LOG_PREFIX} achado registrado (issue #${result.issue?.issueNumber ?? "?"}, action=${result.issue?.action ?? "n/a"}) — ` +
          `e-mail não enviado nesta execução (política ${result.emailPolicy}).`,
      );
    }
  }

  // #8432 — só aplica cada mutação PENDENTE se a notificação do achado
  // correspondente de fato alcançou o editor (issue criada/atualizada com
  // sucesso pelo `gh` — `notifyEditorResultReachedEditor`). Sem isso o
  // cursor avançaria mesmo quando `notifyEditor` falhou por completo
  // (`ensureAlarmIssue` com `action === "failed"`), perdendo o alarme pra
  // sempre — o gate nunca dispararia de novo na próxima execução.
  let nextWatchState = watchState;
  if (pendingReligarBrevoState) {
    const result = notifyResultsByCheck.get("ads-test-watch-religar-brevo");
    if (result && notifyEditorResultReachedEditor(result)) {
      nextWatchState = { ...nextWatchState, religarBrevoTriggeredAt: pendingReligarBrevoState.religarBrevoTriggeredAt };
    } else {
      console.error(
        `${LOG_PREFIX} religar-brevo: notificação NÃO chegou ao editor — cursor não persistido, próxima execução re-tenta.`,
      );
    }
  }
  if (pendingApuracaoState) {
    const result = notifyResultsByCheck.get("ads-test-watch-apuracao-success");
    if (result && notifyEditorResultReachedEditor(result)) {
      nextWatchState = {
        ...nextWatchState,
        apuracaoCompletedAt: pendingApuracaoState.apuracaoCompletedAt,
        apuracaoReportPath: pendingApuracaoState.apuracaoReportPath,
      };
    } else {
      console.error(
        `${LOG_PREFIX} apuração: notificação NÃO chegou ao editor — cursor não persistido, próxima execução re-tenta.`,
      );
    }
  }

  if (!isDryRun && nextWatchState !== watchState) {
    saveWatchState(nextWatchState, deps.watchStatePath);
  }
}

if (isMainModule(import.meta.url)) {
  // #9911: grava process.exitCode em vez de process.exit — no Windows (Node 24) o exit logo após um fetch sai 127.
  runCli(() => main(), { onError: (e) => console.error(`${LOG_PREFIX} erro:`, e) });
}
