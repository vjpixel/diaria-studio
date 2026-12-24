#!/usr/bin/env node
/**
 * scripts/check-metrics-health.ts (#7172, fatia 8 — #7180)
 *
 * UM alarme, N sinais (ver `scripts/lib/metrics/health.ts` — a lógica pura,
 * incluindo a prestação de contas completa ao #6798) — NUNCA um alarme por
 * métrica. Este arquivo é só I/O: wireia os `MetricDef` do registry (F3,
 * `scripts/lib/metrics/registry.ts`) e as `Meta`s (F5,
 * `scripts/lib/metrics/metas-store.ts`) contra as fontes reais disponíveis
 * nesta máquina, chama `health.ts` pra derivar os achados, e fecha o loop
 * achado → e-mail + issue via `scripts/lib/alarm-issues.ts` (mesmo par
 * puro/IO de `task-never-armed-alarm.ts`).
 *
 * ## O que é wireado nesta v1 (7 das 8 métricas do registry)
 *
 *   - As 4 métricas de AQUISIÇÃO (`cadastros-dia` e derivadas) — via
 *     `scripts/lib/metrics/acquisition-store-deps.ts` (o mesmo par usado por
 *     `scripts/metrics-cli.ts`, #7295), 1 chamada de `computar()` por dia da
 *     janela.
 *   - `doi-confirmacao-dia` desde 23/12/2026 (#16571) mede a primeira abertura em 7
 *     dias; o descrito no item seguinte vale para as safras anteriores.
 *   - `doi-confirmacao-dia` (#8552) — calcula uma taxa real quando houver ≥2
 *     snapshots diários do Kit sob `data/subscriber-state-snapshots/kit/`
 *     (`scripts/subscriber-state-snapshot.ts` grava; nenhuma task agendada
 *     dispara isso automaticamente ainda — ver limitação no PR #8552) que
 *     cubram a safra do dia + a maturação de 48h (`buildDoiConfirmationCohort`,
 *     `scripts/lib/subscriber-state-snapshot.ts`). Sem snapshots (ou dia
 *     ainda imaturo), continua `indeterminado` — `computar()` é chamado
 *     mesmo assim (mesma disciplina de sempre gerar a série pra completude).
 *     `avaliadasComInsumoReal` só ganha esta métrica quando ao menos 1 dia
 *     da janela resolveu uma cohort real (achado do review da fatia
 *     original, #7378 — contá-la incondicionalmente desarmaria
 *     `registry-mudo` pra sempre; ver `main()`).
 *   - `base-ativa`/`leitor-v1` — Beehiiv via snapshots locais de
 *     `data/beehiiv-backup/` (`scripts/lib/beehiiv-backup-snapshots.ts`,
 *     leitura pura de arquivo, NUNCA API Beehiiv ao vivo — guard de
 *     publicação do overnight/develop). `kitActive` (base-ativa) e o
 *     cálculo cross-plataforma de `leitor-v1` (#7515/#7516, 10/09/2026)
 *     vêm do store `diaria-subscribers.db` (#6464) — leitura do store JÁ
 *     INGERIDO (por `diaria-subscribers-ingest-kit.ts`/`-beehiiv.ts`/
 *     `-brevo.ts`, rodados fora deste alarme), NUNCA
 *     chamada de API Kit/Brevo/Beehiiv ao vivo daqui — mesmo guard de
 *     publicação, só que via ingestão prévia em vez de snapshot semanal.
 *     Sem histórico diário (o store guarda estado atual, não snapshots por
 *     dia) — o mesmo valor do store se aplica a todo dia da janela; ver
 *     comentário no bloco de `main()` que monta essas duas séries.
 *
 * **`doi-orfaos` fica de fora desta v1, por decisão explícita, não
 * esquecimento**: o valor dela depende só do INSTANTE em que roda (idade dos
 * `inactive` Kit contra `now`) — não existe um "dia D" gravado em disco pra
 * formar uma série histórica sem chamar a API do Kit ao vivo todo dia (o
 * contrato pede `listAllKitSubscribers`/`listAllFormSubscribers`, chamadas
 * de rede). Sinal de frescor não se aplica a ela por natureza (o "insumo" É
 * a leitura ao vivo — nunca fica velho por definição) e sinal de queda
 * exigiria uma série que este alarme não tem como montar sem custo de rede
 * novo, fora do escopo desta fatia (#7180 é sobre reusar F3/F5/F2, nunca
 * inventar coleta nova). Documentado aqui pra não ser lido como bug — segue
 * fora do escopo até uma fatia futura decidir gravar snapshot próprio.
 *
 * Uso:
 *   npx tsx scripts/check-metrics-health.ts [--dry-run] [--to editor@exemplo]
 *     [--db path] [--root data/beehiiv-backup] [--metas data/metas.json]
 *     [--queda-min-pct N] [--frescor-max-dias N] [--min-dias-serie N]
 *     [--indeterminado-max-fracao N] [--help | -h]
 *
 *   --help/-h  imprime o uso e sai 0. Flag desconhecida, argumento solto ou
 *              flag sem o valor esperado sai 1 — tudo isso ANTES de qualquer
 *              I/O (#12476; antes caía em silêncio no modo real).
 *
 *   --dry-run  avalia + imprime os achados e fingerprints — NÃO envia
 *              e-mail, NÃO abre/comenta/fecha issue, NÃO persiste estado.
 *              Mesmo contrato de todo alarme local deste repo.
 *
 * Env: `~/.config/diaria/.credentials.json` com o scope `gmail.send` só pra ENVIAR
 * (avaliação em si não precisa de credencial nenhuma). Requer o junction
 * `data/` (Google Drive) — sem ele, `registry-mudo` dispara honestamente (nenhum
 * insumo local disponível é bem diferente de "0 findings, tudo ok").
 *
 * Estado: `data/metrics-health/.alarm-issues-state.json` (tracking de issue,
 * `alarm-issues.ts`) + `data/metrics-health/.meta-atingida-state.json`
 * (sticky de `atingida_em` por meta — `evaluateMeta` nunca reverte uma meta
 * TERMINAL, ver `metas.ts`).
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { getArg, hasFlag, isMainModule, resolveCliAction } from "./lib/cli-args.ts";
import { notifyEditorForOutcomes } from "./lib/editor-notify.ts";
import { DEFAULT_DB_PATH, openDiariaSubscribersDb, getKitActiveSummary, getSubscriptionAsOf } from "./lib/diaria-subscribers-db.ts";
import { summarizeStoreLeitoresCanonicalDedup, LEITOR_DIARIA_PLATFORMS, type StoreLeitorSummary } from "./lib/leitor-store.ts";
import { CROSS_PLATFORM_FLOOR_NOTE, detectSamePlatformDuplicateIdentities } from "./lib/diaria-subscribers-identity-resolve.ts";
import { buildAcquisitionDepsFromStore, brtDayKey } from "./lib/metrics/acquisition-store-deps.ts";
import { hasCaptureOnDay, type CapturaLogEntry } from "./lib/metrics/captura-log.ts";
import {
  type DoiConfirmacaoDiaDeps,
  getMetric,
  METRICAS,
  enumerarDiasInclusive,
  type Janela,
  type MetricDef,
  type MetricResult,
  type BaseAtivaDeps,
  type LeitorV1Deps,
} from "./lib/metrics/registry.ts";
import { evaluateMeta, type Meta, type MedicaoDia as MetaMedicaoDia } from "./lib/metrics/metas.ts";
import { loadMetas, validateMetas, DEFAULT_METAS_PATH } from "./lib/metrics/metas-store.ts";
import { listSnapshotDates, readSnapshotSubscribers } from "./lib/beehiiv-backup-snapshots.ts";
import {
  snapshotRootDefault,
  listSubscriberStateSnapshotDates,
  loadAllSubscriberStateSnapshots,
  buildDoiConfirmationCohort,
  buildAberturaCohort,
  loadDoiFormStatuses,
} from "./lib/subscriber-state-snapshot.ts";
import { LEITOR_V1_THRESHOLDS, MISSING_STATS_WARN_FRACTION, summarizeLeitores } from "./lib/leitor.ts";
import {
  METRICS_HEALTH_THRESHOLDS,
  assertQuedaMinAbsCobreUnidades,
  evaluateFrescorFromCapturaLog,
  evaluateFrescorFromResult,
  evaluateIndeterminadoCrescendo,
  evaluateIdentidadeDuplicada,
  evaluateMetaSinal,
  evaluateQueda,
  evaluateRegistryMudo,
  closedPaidAcquisitionWindows,
  serieQuedaSemDiaCorrente,
  referenciaQuedaAquisicao,
  tipoDiaEdicao,
  metricsHealthFingerprint,
  type PaidTestWindowSource,
  type MedicaoDia,
  type MetricsHealthFinding,
  type MetricsHealthThresholds,
} from "./lib/metrics/health.ts";
import {
  planAlarmReconciliation,
  applyAlarmReconciliation,
  listFrozenUnmeasuredKeys,
  alarmIssueStateKey,
  emptyAlarmIssuesState,
  saveAlarmIssuesState,
  saveState,
  type AlarmFinding,
  type AlarmIssuesState,
  type AlarmIssueResult,
} from "./lib/alarm-issues.ts";
import { assertValidRunState } from "./lib/ads-test-run-state.ts";
import { ABERTURA_DEFINICAO_DESDE, MOTIVO_ENVIO_NAO_LIDO, loadAberturaDataSafe } from "./lib/primeira-abertura.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DATA_DIR = resolve(ROOT, "data");
const DEFAULT_STATE_DIR = resolve(DATA_DIR, "metrics-health");
const ALARM_ISSUES_STATE_PATH = resolve(DEFAULT_STATE_DIR, ".alarm-issues-state.json");
const META_STICKY_STATE_PATH = resolve(DEFAULT_STATE_DIR, ".meta-atingida-state.json");
const PLATFORM_CONFIG_PATH = resolve(ROOT, "platform.config.json");
const LOG_PREFIX = "[check-metrics-health]";
/** Mesmo valor de `CLOSE_ALARM_ISSUE_AFTER_RUNS` do resto do repo (ex.:
 *  `task-never-armed-alarm.ts`) — 2 execuções consecutivas sem reproduzir
 *  fecha a issue automaticamente com `--reason "not planned"`. */
const CLOSE_ALARM_ISSUE_AFTER_RUNS = 2;

/** Métricas cujo insumo é escrito por `diaria-subscribers-ingest-kit.ts`
 *  (F2, `data/metrics/captura-log.jsonl`) — únicas avaliadas pelo buraco de
 *  captura-log (`evaluateFrescorFromCapturaLog`). Ver docstring do módulo
 *  acima pro porquê de `doi-confirmacao-dia` ficar de fora. */
const ACQUISITION_METRIC_IDS = [
  "cadastros-dia",
  "cadastros-nao-pago-nao-reativacao-dia",
  "cadastros-organicos-dia",
  "cadastros-indeterminados-dia",
] as const;

/** Todas as métricas WIREADAS nesta v1 — ver docstring do módulo pro porquê
 *  de `doi-orfaos` ficar de fora. */
const WIRED_METRIC_IDS = [...ACQUISITION_METRIC_IDS, "doi-confirmacao-dia", "base-ativa", "leitor-v1"] as const;

/**
 * Override de `FRESCOR_MAX_DIAS` por métrica (achado do review desta fatia
 * — #7378) — `base-ativa`/`leitor-v1` são alimentadas por um snapshot
 * SEMANAL (`Diaria-Beehiiv-Backup`, domingo), então o default de 2 dias
 * dispararia frescor em 4-5 de cada 7 dias, TODA semana — exatamente o
 * padrão de baixo retorno que o #6798 mediu, não um achado real (o próprio
 * `baseAtivaDef.computar` já documenta isso como `qualidade: 'piso'`,
 * "a base só cai entre snapshots, este número é um PISO"). 9 dias = 1
 * semana de cadência + 2 dias de folga (mesmo espírito do `FRESCOR_MAX_DIAS`
 * default, que já embute folga sobre a cadência diária das métricas de
 * aquisição). Métrica sem entry aqui usa `thresholds.FRESCOR_MAX_DIAS`.
 */
const FRESCOR_MAX_DIAS_OVERRIDE: Partial<Record<string, number>> = {
  "base-ativa": 9,
  "leitor-v1": 9,
};

/** Pré-registros de testes de aquisição paga (#10647) — a janela de cada um
 *  (`d0`..`fim_janela`) sai da baseline do sinal de queda das métricas de
 *  aquisição depois de encerrada. Teste novo = nova entrada aqui (o
 *  `run-state.json` é gravado por `scripts/ads-test-d0.ts`). */
const PAID_TEST_RUN_STATES: ReadonlyArray<{ rotulo: string; path: string }> = [
  { rotulo: "teste 2608", path: resolve(DATA_DIR, "aquisicao", "teste-2608", "run-state.json") },
];

/**
 * Lê os `run-state.json` dos testes pagos (#10647). Fail-soft por arquivo:
 * ausente = teste nunca registrado nesta máquina (sem aviso); inválido =
 * aviso explícito no log e a janela NÃO é excluída (baseline volta ao
 * comportamento anterior — nunca uma janela inventada).
 */
export function loadPaidTestWindowSources(
  entries: ReadonlyArray<{ rotulo: string; path: string }> = PAID_TEST_RUN_STATES,
): { sources: PaidTestWindowSource[]; avisos: string[] } {
  const sources: PaidTestWindowSource[] = [];
  const avisos: string[] = [];
  for (const { rotulo, path } of entries) {
    if (!existsSync(path)) continue;
    try {
      const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
      assertValidRunState(raw);
      sources.push({ rotulo, d0: raw.d0, fim_janela: raw.fim_janela });
    } catch (err) {
      avisos.push(
        `${rotulo}: run-state inválido em ${path} (${(err as Error).message}) — janela paga NÃO excluída da baseline de queda`,
      );
    }
  }
  return { sources, avisos };
}

/** #16571: as safras do alarme recuam 7 dias (janela da primeira abertura). */
export function diasSafraAbertura(dias: readonly string[]): string[] {
  return dias.map((d) => new Date(Date.parse(`${d}T12:00:00Z`) - 7 * 86_400_000).toISOString().slice(0, 10));
}

/**
 * #16571: a queda da métrica de ativação só compara safras da definição NOVA
 * (primeira abertura). Comparar taxa de abertura contra a baseline de
 * confirmação seria alarme causado pela troca de definição; sem baseline nova
 * suficiente, pula (issue aberta fica congelada, nunca fecha nem abre).
 */
export function evaluateQuedaAbertura(
  def: Parameters<typeof evaluateQueda>[0],
  medicoes: readonly MedicaoDia[],
  diasComInsumo: readonly string[],
  thresholds: MetricsHealthThresholds,
): ReturnType<typeof evaluateQueda> {
  const novas = medicoes.filter((m) => m.chave >= ABERTURA_DEFINICAO_DESDE && m.resultado.valor !== null);
  if (novas.length <= thresholds.MIN_DIAS_BASELINE) {
    const barradas = medicoes.filter(
      (m) => m.chave >= ABERTURA_DEFINICAO_DESDE && m.resultado.motivo?.includes(MOTIVO_ENVIO_NAO_LIDO),
    ).length;
    return {
      finding: null,
      skipMotivo:
        `"${def.id}": ${novas.length} safra(s) medidas por primeira abertura (desde ${ABERTURA_DEFINICAO_DESDE}), ` +
        `precisa de mais de ${thresholds.MIN_DIAS_BASELINE} — a série de confirmação não serve de baseline (#16571); ` +
        `${barradas} safra(s) barrada(s) por envio não lido`,
    };
  }
  return evaluateQueda(def, novas, diasComInsumo, thresholds);
}

function defaultCapturaLogPath(dbPath: string): string {
  return resolve(dirname(dbPath), "..", "metrics", "captura-log.jsonl");
}

function readCapturaLog(path: string): CapturaLogEntry[] {
  if (!existsSync(path)) return [];
  const raw = readFileSync(path, "utf-8");
  const entries: CapturaLogEntry[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      entries.push(JSON.parse(trimmed) as CapturaLogEntry);
    } catch {
      continue; // linha corrompida — pulada, mesmo padrão de metrics-cli.ts
    }
  }
  return entries;
}

/** Data (`AAAA-MM-DD`) do snapshot mais recente que existe EM OU ANTES de
 *  `dia` — snapshots são semanais (`Diaria-Beehiiv-Backup`, domingo), então
 *  a maioria dos dias da janela carrega o valor pra frente (`qualidade:
 *  'piso'`, ver `baseAtivaDef` em `registry.ts`). `null` se nenhum snapshot
 *  existe ainda ou em ou antes de `dia`. Exportada (não só interna) —
 *  achado do review desta fatia (#7378, pr-test-analyzer): o único helper
 *  de "carry forward" deste script tinha zero teste dedicado. @pure */
export function nearestSnapshotOnOrBefore(dates: readonly string[], dia: string): string | null {
  let best: string | null = null;
  for (const d of dates) {
    if (d <= dia && (best === null || d > best)) best = d;
  }
  return best;
}

function countActive(subs: readonly { status: string }[]): number {
  return subs.filter((s) => s.status === "active").length;
}

/** Converte um `StoreLeitorSummary` (cross-plataforma, #7515/#7516) num
 *  `MetricResult` de `leitor-v1` pra uma janela de 1 dia. Pura — extraída
 *  do loop de `main()` pra ser testável sem abrir o store real (#633).
 *  `qualidade: "piso"` sempre — nunca "exato", mesma semântica de
 *  `leitor-store.ts` ("número é PISO, nunca exato" por causa de identidade
 *  não-casada entre plataformas). Quando `subscription_data_coverage_low`
 *  (#7198), o motivo ganha um aviso explícito — o valor não deve ser lido
 *  como fato sem essa ressalva.
 *
 *  `motivo` base usa `CROSS_PLATFORM_FLOOR_NOTE` importada, NUNCA
 *  `summary.note` (achado do fleet review pré-merge, type-design-analyzer)
 *  — o `Pick` original aceitava `note: string` como campo solto do
 *  `summary`, então nada impedia um caller (teste incluso) de passar uma
 *  nota vazia/errada e violar em silêncio o invariante "motivo nunca vazio
 *  quando qualidade !== 'exato'" (`registry.ts`). Importar a constante
 *  direto (mesmo padrão já usado em `ativacao-coorte.ts`) torna esse erro
 *  impossível de expressar, não só improvável na prática.
 *
 *  `asOf` é parâmetro SEPARADO de `summary` — NUNCA `summary.generated_at`
 *  (achado do fleet review pré-merge, comment-analyzer, confiança alta):
 *  `generated_at` é o instante em que a QUERY rodou (`new Date().toISOString()`
 *  dentro de `summarizeStoreLeitores`), não quando o DADO foi coletado —
 *  `MetricResult.frescor` é documentado em `registry.ts` como "de quando o
 *  insumo foi coletado". Usar `generated_at` faria `frescor` ser sempre
 *  "agora", neutralizando pra sempre o alarme de frescor desta métrica
 *  (`idadeDias` nunca envelhece). `asOf` vem de `getSubscriptionAsOf`
 *  (MAX(updated_at) real do store, #7916/#7515) — `null` quando não há
 *  nenhuma linha de `subscription` pras plataformas cobertas, e nesse caso
 *  `frescor: null` propaga o "sem insumo" honestamente. */
export function buildCrossPlatformLeitorResult(
  summary: Pick<StoreLeitorSummary, "leitores_v1" | "subscription_data_coverage_low">,
  asOf: string | null,
  janela: Janela,
): MetricResult {
  return {
    valor: summary.leitores_v1,
    janela,
    frescor: asOf,
    qualidade: "piso",
    motivo: summary.subscription_data_coverage_low
      ? `${CROSS_PLATFORM_FLOOR_NOTE} — ATENÇÃO: cobertura de "subscription" baixa no store (#7198), número pode não refletir a base real`
      : CROSS_PLATFORM_FLOOR_NOTE,
  };
}

export interface CrossPlatformDeps {
  liveKitActive: number | null;
  crossPlatformLeitor: StoreLeitorSummary | null;
  /** `getSubscriptionAsOf` sobre `LEITOR_DIARIA_PLATFORMS` — ver docstring
   *  de `buildCrossPlatformLeitorResult` pro porquê de ser um campo
   *  separado de `crossPlatformLeitor.generated_at`. */
  crossPlatformAsOf: string | null;
}

/** Abre o store (#6464) e lê `kitActive` + `leitor-v1` cross-plataforma —
 *  SEMPRE fail-soft: qualquer erro, seja na ABERTURA ou na LEITURA
 *  (`getKitActiveSummary`/`summarizeStoreLeitoresCanonicalDedup`), degrada
 *  pra `{liveKitActive: null, crossPlatformLeitor: null}` em vez de
 *  propagar — nunca derruba o alarme inteiro por causa desta parte
 *  (#7515/#7516, achado do fleet review pré-merge, silent-failure-hunter:
 *  antes desta extração só a abertura estava protegida, e uma exceção na
 *  LEITURA — código novo, mais arriscado — subia até o `main().catch` do
 *  topo do arquivo, contradizendo a promessa "UM alarme, N sinais... nunca
 *  falha total por 1 sinal" do docstring do módulo).
 *
 *  `open`/`readDeps` injetáveis — é o que torna esta função testável sem
 *  SQLite real (#633): um teste pode injetar um `open` ou `readDeps` que
 *  lança, e confirmar (a) o resultado degrada pra `{null, null}` e (b)
 *  `close()` do objeto retornado por `open` foi chamado mesmo assim. */
export function resolveCrossPlatformDeps(
  dbPath: string,
  open: (path: string) => { close(): void } = openDiariaSubscribersDb,
  readDeps: (db: ReturnType<typeof openDiariaSubscribersDb>) => CrossPlatformDeps = (db) => ({
    liveKitActive: getKitActiveSummary(db).count,
    crossPlatformLeitor: summarizeStoreLeitoresCanonicalDedup(db),
    crossPlatformAsOf: getSubscriptionAsOf(db, LEITOR_DIARIA_PLATFORMS),
  }),
): CrossPlatformDeps {
  let db: { close(): void } | null = null;
  try {
    db = open(dbPath);
    return readDeps(db as ReturnType<typeof openDiariaSubscribersDb>);
  } catch (err) {
    console.error(
      `${LOG_PREFIX} store do #6464 indisponível/falhou (${dbPath}) pra base-ativa/leitor-v1 cross-plataforma: ` +
        `${(err as Error).message} — caindo pro caminho só-Beehiiv (kitActive=null, leitor-v1 sem Kit/Brevo).`,
    );
    return { liveKitActive: null, crossPlatformLeitor: null, crossPlatformAsOf: null };
  } finally {
    db?.close();
  }
}

interface MetaAtingidaState {
  [metaId: string]: string; // atingida_em ISO
}

function loadMetaAtingidaState(path: string): MetaAtingidaState {
  if (!existsSync(path)) return {};
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"));
    if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as MetaAtingidaState;
    console.error(`${LOG_PREFIX} ${path} tem formato inesperado (esperava objeto) — resetando pra vazio.`);
    return {};
  } catch (e) {
    // Achado do review desta fatia (#7378): corrupção deste arquivo
    // silenciosamente "des-terminava" uma meta já `atingida` sem NENHUM
    // log — quem debugasse "por que atingida_em sumiu" não tinha rastro
    // nenhum. Mesmo padrão de `loadAlarmIssuesState` (`alarm-issues.ts`).
    console.error(`${LOG_PREFIX} ${path} corrompido/ilegível — resetando pra vazio: ${(e as Error).message}`);
    return {};
  }
}

function parseFloatArg(argv: string[], key: string): number | undefined {
  const raw = getArg(argv, key);
  if (!raw) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new Error(`--${key} deve ser um número, recebido "${raw}".`);
  }
  return value;
}

// ---------------------------------------------------------------------------
// Validação de argv ANTES de qualquer I/O (#12476)
// ---------------------------------------------------------------------------

/** Flags booleanas (sem valor). `help`/`-h` entram sozinhos via `resolveCliAction`. */
const BOOLEAN_FLAGS = ["dry-run"] as const;
/** Flags que exigem valor (`--flag valor` ou `--flag=valor`). */
const VALUE_FLAGS = [
  "to",
  "db",
  "root",
  "metas",
  "queda-min-pct",
  "frescor-max-dias",
  "min-dias-serie",
  "indeterminado-max-fracao",
] as const;
/** Subconjunto numérico de `VALUE_FLAGS` (limiares; valor finito e ≥ 0). */
const NUMERIC_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "queda-min-pct",
  "frescor-max-dias",
  "min-dias-serie",
  "indeterminado-max-fracao",
]);

export const CHECK_METRICS_HEALTH_USAGE = `uso: npx tsx scripts/check-metrics-health.ts [--dry-run] [--to editor@exemplo]
  [--db path] [--root data/beehiiv-backup] [--metas data/metas.json]
  [--queda-min-pct N] [--frescor-max-dias N] [--min-dias-serie N]
  [--indeterminado-max-fracao N] [--help | -h]

  --dry-run  avalia + imprime os achados e fingerprints. NÃO envia e-mail,
             NÃO abre/comenta/fecha issue, NÃO persiste estado.
  --help/-h  imprime este uso e sai 0, sem avaliar nada.

Sem --dry-run roda o modo REAL (e-mail ao editor + issues do alarme).
Qualquer flag desconhecida, argumento solto ou flag sem o valor esperado sai 1
sem avaliar nada (#12476).`;

export type MetricsHealthCliAction =
  | { kind: "help" }
  | { kind: "error"; message: string }
  | { kind: "run" };

/**
 * #12476 — decide, antes de qualquer I/O, se o argv autoriza rodar. Antes
 * disto `--help` (ou um typo como `--dryrun`) era ignorado em silêncio e o
 * script caía no modo REAL (e-mail + issues). Agora:
 *   - `--help`/`-h` → `help` (imprimir uso, sair 0), salvo se houver flag
 *     desconhecida junto (essa vence: `error`);
 *   - limiar numérico negativo ou não-numérico → `error`;
 *   - flag desconhecida, argumento posicional solto, flag booleana com valor
 *     (`--dry-run foo` faria `parseArgs` engolir `foo` como valor e
 *     `hasFlag("dry-run")` virar false = modo real) ou flag de valor sem valor
 *     → `error` (sair 1);
 *   - resto → `run`.
 * @pure
 */
export function resolveMetricsHealthCliAction(argv: readonly string[]): MetricsHealthCliAction {
  // #12503: a lógica virou `resolveCliAction` em `lib/cli-args.ts`, usada por
  // todos os alarmes. Nenhum limiar do alarme faz sentido negativo (#12502).
  return resolveCliAction(argv, {
    script: "scripts/check-metrics-health.ts",
    booleans: BOOLEAN_FLAGS,
    values: VALUE_FLAGS,
    numeric: [...NUMERIC_VALUE_FLAGS],
    usage: CHECK_METRICS_HEALTH_USAGE,
  });
}

function resolveThresholds(argv: string[]): MetricsHealthThresholds {
  const quedaMinPct = parseFloatArg(argv, "queda-min-pct");
  const frescorMaxDias = parseFloatArg(argv, "frescor-max-dias");
  const minDiasSerie = parseFloatArg(argv, "min-dias-serie");
  const indeterminadoMaxFracao = parseFloatArg(argv, "indeterminado-max-fracao");
  return {
    ...METRICS_HEALTH_THRESHOLDS,
    QUEDA_MIN_PCT: quedaMinPct ?? METRICS_HEALTH_THRESHOLDS.QUEDA_MIN_PCT,
    FRESCOR_MAX_DIAS: frescorMaxDias ?? METRICS_HEALTH_THRESHOLDS.FRESCOR_MAX_DIAS,
    MIN_DIAS_SERIE: minDiasSerie ?? METRICS_HEALTH_THRESHOLDS.MIN_DIAS_SERIE,
    INDETERMINADO_MAX_FRACAO: indeterminadoMaxFracao ?? METRICS_HEALTH_THRESHOLDS.INDETERMINADO_MAX_FRACAO,
  };
}

// ---------------------------------------------------------------------------
// Achado → AlarmFinding (title/body/labels — puro em relação ao alarm-issues)
// ---------------------------------------------------------------------------

const SINAL_LABEL: Record<MetricsHealthFinding["sinal"], string> = {
  queda: "queda",
  frescor: "frescor",
  "meta-nao-atingida": "meta não atingida",
  "indeterminado-alto": "indeterminado alto",
  "registry-mudo": "registry mudo",
  "identidade-duplicada": "identidade duplicada",
};

const METRICS_HEALTH_CHECK = "metrics-health";

/**
 * #10662 — chaves de estado (`metrics-health:queda:{id}`) cujo sinal de queda
 * NÃO foi avaliado nesta execução: `evaluateQueda` devolveu `skipMotivo`
 * (baseline curta depois de excluir janela paga, todos os dias excluídos,
 * série curta). Ausência de achado aí não é evidência de que a queda sumiu —
 * repassado como `isAbsenceUnmeasured` (#10520), congela a issue aberta em vez
 * de comentar "não reproduz mais" e fechá-la a partir de uma leitura que não
 * aconteceu (mesma ideia do `planEvaluatedChecks`, #7776).
 */
export function quedaNaoAvaliadaKeys(
  avaliacoes: readonly { metricaId: string; skipMotivo: string | null }[],
): Set<string> {
  const keys = new Set<string>();
  for (const { metricaId, skipMotivo } of avaliacoes) {
    if (skipMotivo === null) continue;
    keys.add(alarmIssueStateKey(METRICS_HEALTH_CHECK, metricsHealthFingerprint({ sinal: "queda", metrica_id: metricaId })));
  }
  return keys;
}

/**
 * #10994 — métricas wireadas SEM série nenhuma nesta execução (falha de
 * ingestão: snapshot ausente, DB inacessível) nem chegam a `evaluateQueda`.
 * Sem esta entrada, `quedaNaoAvaliadaKeys` não as via e a issue `queda:`
 * aberta delas recebia "não reproduz mais" e fechava — a ausência da série
 * contada como evidência de que a queda sumiu, a mesma leitura-que-não-
 * aconteceu do #10662. Devolve uma avaliação com `skipMotivo` ("série
 * ausente") por métrica sem série, para entrar em `quedaAvaliacoes`.
 */
export function quedaAvaliacoesSemSerie(
  wiredIds: readonly string[],
  seriesById: ReadonlyMap<string, unknown>,
): { metricaId: string; skipMotivo: string }[] {
  return wiredIds
    .filter((id) => !seriesById.has(id))
    .map((id) => ({
      metricaId: id,
      skipMotivo: `"${id}": série ausente nesta execução — sinal de queda não avaliado (issue aberta congelada, #10994)`,
    }));
}

/**
 * #11048 — o congelamento do #10994 cobria só `queda:`. Métrica sem série
 * nesta execução também não avalia `frescor:` (o laço faz `continue` antes de
 * `evaluateFrescorFromResult`) nem as metas dela (`meta-nao-atingida:` e
 * `indeterminado-alto:`, que fazem `continue` no laço de metas). Ausência de
 * achado aí é leitura que não aconteceu: sem congelar, a issue `frescor:X`
 * (que sinaliza justamente dado velho) fechava com o dado ainda mais velho.
 * Devolve as chaves de estado desses sinais para toda métrica sem série.
 */
export function serieAusenteNaoAvaliadaKeys(
  wiredIds: readonly string[],
  seriesById: ReadonlyMap<string, unknown>,
  metas: readonly { metrica_id: string }[],
): Set<string> {
  const keys = new Set<string>();
  const add = (sinal: MetricsHealthFinding["sinal"], metrica_id: string) =>
    keys.add(alarmIssueStateKey(METRICS_HEALTH_CHECK, metricsHealthFingerprint({ sinal, metrica_id })));
  for (const id of wiredIds) if (!seriesById.has(id)) add("frescor", id);
  for (const meta of metas) {
    if (seriesById.has(meta.metrica_id)) continue;
    add("meta-nao-atingida", meta.metrica_id);
    add("indeterminado-alto", meta.metrica_id);
  }
  return keys;
}

export function toMetricsHealthAlarmFinding(f: MetricsHealthFinding): AlarmFinding {
  const fingerprint = metricsHealthFingerprint(f);
  return {
    check: METRICS_HEALTH_CHECK,
    fingerprint,
    title: `[diar.ia.br] saúde de métrica — ${SINAL_LABEL[f.sinal]}: ${f.metrica_id}`,
    body: [
      "Achado automático do alarme `Diaria-Metrics-Health-Alarm`",
      "(`scripts/check-metrics-health.ts`, #7180).",
      "",
      `Sinal: **${f.sinal}**`,
      `Métrica: \`${f.metrica_id}\``,
      "",
      f.motivo,
      "",
      "Este achado é RE-CHECÁVEL a cada execução (family: estado) — comenta",
      "'não reproduz mais' na 1ª ausência e fecha automaticamente",
      `(--reason "not planned") depois de ${CLOSE_ALARM_ISSUE_AFTER_RUNS} execuções consecutivas sem reproduzir.`,
      "",
      "Antes de agir: conferir à mão o `MetricResult`/`MetaStatus` de origem",
      "(`npx tsx scripts/metrics-cli.ts --json` ou o painel do Studio) contra",
      "o motivo acima — eixo de veracidade do #6798, ver docstring de",
      "`scripts/lib/metrics/health.ts`.",
    ].join("\n"),
    labels: ["bug"],
    priority: "P2",
    family: "estado",
  };
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  // #12476: argv validado ANTES de env/data/e-mail/issues — `--help` ou typo
  // nunca chega ao modo real.
  const cliAction = resolveMetricsHealthCliAction(argv);
  if (cliAction.kind === "help") {
    console.log(CHECK_METRICS_HEALTH_USAGE);
    return;
  }
  if (cliAction.kind === "error") {
    console.error(`${LOG_PREFIX} ${cliAction.message}`);
    console.error(CHECK_METRICS_HEALTH_USAGE);
    process.exitCode = 1;
    return;
  }
  loadProjectEnv(ROOT);
  const isDryRun = hasFlag(argv, "dry-run");
  const toOverride = getArg(argv, "to");
  const thresholds = resolveThresholds(argv);

  assertQuedaMinAbsCobreUnidades(METRICAS, thresholds);

  const dbPath = getArg(argv, "db") || DEFAULT_DB_PATH;
  const backupRoot = getArg(argv, "root") || resolve(DATA_DIR, "beehiiv-backup");
  const metasPath = getArg(argv, "metas") || DEFAULT_METAS_PATH;

  if (!existsSync(DATA_DIR)) {
    // Sem data/, nenhum insumo local existe — registry-mudo é o achado
    // honesto (nunca "0 findings, tudo ok"). Segue até o fim do fluxo
    // normal (o resto simplesmente não avalia nada).
    console.error(`${LOG_PREFIX} data/ ausente em ${DATA_DIR} — nenhum insumo local disponível nesta máquina.`);
  }

  const hoje = brtDayKey(new Date().toISOString()) ?? new Date().toISOString().slice(0, 10);
  const dias = diasJanelaMetricsHealth(hoje, thresholds.MIN_DIAS_SERIE);

  const capturaLog = readCapturaLog(defaultCapturaLogPath(dbPath));
  const diasComColetaCapturaLog = dias.filter((d) => hasCaptureOnDay(capturaLog, d));
  // #13336: coleta de hoje ainda sem linha às 04:40 (ingestão lenta desde
  // 12/11) recua a referência da queda de aquisição um dia, em vez de pular.
  const refQuedaAquisicao = referenciaQuedaAquisicao(hoje, dias, capturaLog);

  const findings: MetricsHealthFinding[] = [];
  const skipMotivos: string[] = [];
  const avaliadasIds = new Set<string>();
  // #7378 (achado do review): SEPARADO de `avaliadasIds` de propósito.
  // `doi-confirmacao-dia` é SEMPRE "avaliável" (seu `computar()` nunca
  // depende de insumo local — ver registry.ts), então contá-la aqui
  // desarmaria `evaluateRegistryMudo` pra sempre: com `data/` inteiramente
  // ausente (DB inacessível, zero snapshots), `avaliadasIds` nunca chegaria
  // a 0 e o sinal mais barato de detectar (a classe de defeito que o #6798
  // aponta como a mais cara) nunca dispararia. Só entra aqui quando o
  // insumo LOCAL de fato existiu (DB abriu, ou havia snapshot).
  const avaliadasComInsumoReal = new Set<string>();
  const seriesById = new Map<string, MedicaoDia[]>();

  // ── Aquisição (4 métricas) — via store real ──────────────────────────
  let db: ReturnType<typeof openDiariaSubscribersDb> | null = null;
  try {
    db = openDiariaSubscribersDb(dbPath);
  } catch (err) {
    console.error(`${LOG_PREFIX} store do #6464 indisponível (${dbPath}): ${(err as Error).message} — aquisição não avaliada.`);
  }
  if (db) {
    const acquisitionDeps = buildAcquisitionDepsFromStore(db, capturaLog);
    for (const id of ACQUISITION_METRIC_IDS) {
      const def = getMetric(id);
      if (!def) throw new Error(`${LOG_PREFIX} métrica "${id}" não encontrada no registry`);
      const medicoes: MedicaoDia[] = [];
      for (const dia of dias) {
        const janela: Janela = { de: dia, ate: dia, granularidade: "dia", fuso: "BRT" };
        const resultado = await def.computar({ janela, deps: acquisitionDeps });
        medicoes.push({ chave: dia, resultado });
      }
      seriesById.set(id, medicoes);
      avaliadasIds.add(id);
      avaliadasComInsumoReal.add(id);
    }
    db.close();
  }

  // ── doi-confirmacao-dia (#8552, #16571) — safras até 22/12/2026 pela
  //    confirmação (48h de maturação); desde 23/12, pela primeira abertura em
  //    7 dias. A janela recua 7 dias: antes disso nenhuma safra de abertura
  //    fechou. Sem snapshot ou sem dado de abertura, indeterminado. ──
  {
    const def = getMetric("doi-confirmacao-dia");
    if (def) {
      const snapshotRoot = snapshotRootDefault(DATA_DIR);
      const snapshotDates = listSubscriberStateSnapshotDates(snapshotRoot);
      const snapshotsByDate = loadAllSubscriberStateSnapshots(snapshotRoot, snapshotDates);
      const doiStatuses = loadDoiFormStatuses(snapshotRoot, snapshotDates);
      const aberturas = loadAberturaDataSafe(dbPath, ABERTURA_DEFINICAO_DESDE);
      let doiTemInsumoReal = false;
      const medicoes: MedicaoDia[] = [];
      for (const dia of diasSafraAbertura(dias)) {
        const janela: Janela = { de: dia, ate: dia, granularidade: "dia", fuso: "BRT" };
        let deps: DoiConfirmacaoDiaDeps;
        if (dia >= ABERTURA_DEFINICAO_DESDE) {
          const d7 = buildAberturaCohort(snapshotsByDate, dia, aberturas, 7);
          if (d7.cohort.length > 0) doiTemInsumoReal = true;
          deps = { abertura: { d7 } };
        } else {
          const { cohort, motivoIndeterminado, semFiltroDoi } = buildDoiConfirmationCohort(snapshotsByDate, dia, 48, doiStatuses);
          if (cohort.length > 0) doiTemInsumoReal = true;
          deps = { cohort, motivoIndeterminado, semFiltroDoi };
        }
        medicoes.push({ chave: dia, resultado: await def.computar({ janela, deps }) });
      }
      seriesById.set("doi-confirmacao-dia", medicoes);
      avaliadasIds.add("doi-confirmacao-dia");
      // #7378: só entra no denominador de `registry-mudo` quando houve
      // snapshot local resolvendo uma safra.
      if (doiTemInsumoReal) avaliadasComInsumoReal.add("doi-confirmacao-dia");
    }
  }

  // ── base-ativa / leitor-v1 — snapshot Beehiiv + store cross-plataforma (#6464) ──
  //
  // #7515/#7516 (10/09/2026): antes desta fatia, `kitActive` entrava sempre
  // `null` (decisão de escopo da fatia 8/#7180, não limitação do contrato —
  // ver `BaseAtivaDeps.kitActive`) e `leitor-v1` era calculado só sobre o
  // snapshot Beehiiv (`leitorV1Def`, ainda válido/intocado — usado por
  // `metrics-cli.ts`/`docs/definicao-leitor.md`). Com a base migrando pro
  // Kit (rampa #6504), o snapshot Beehiiv esvaziou (0 `active` no snapshot
  // de 2026-09-06) e as duas métricas passaram a reportar quedas falsas —
  // não é a base encolhendo, é ela mudando de plataforma. Decisão do editor
  // (comentário nas issues, 10/09/2026): usar dado CENTRALIZADO (Kit, Brevo
  // e Beehiiv) em vez de só Beehiiv.
  //
  // `kitActive` (base-ativa) passa a ser a leitura do store unificado
  // (#6464, `diaria-subscribers-db.ts`) — mesma semântica já documentada no
  // contrato (`kitActive: number | null — Contagem viva do Kit`), só que
  // agora de fato lida em vez de sempre `null`.
  //
  // **#7916, fatia 4/N (13/09/2026): `base-ativa` passa a preferir a
  // contagem DEDUPLICADA cross-plataforma** (`crossPlatformLeitor.total_active`,
  // já computado por `resolveCrossPlatformDeps`/`summarizeStoreLeitoresCanonicalDedup`
  // pra alimentar `leitor-v1` logo abaixo — reusado aqui sem 2ª query) em vez
  // da soma ingênua `beehiiv.active + kitActive`, que dobra a contagem de
  // qualquer assinante ativo em 2+ plataformas (ex: alguém migrado de
  // Beehiiv pro Kit ainda "active" nas duas fontes durante a rampa #6504).
  // Ver `BaseAtivaDeps.crossPlatformActive`/`baseAtivaDef.computar`
  // (`registry.ts`) pro contrato completo — a soma ingênua vira fallback
  // só pra chamador que não tenha o dado do store.
  //
  // `leitor-v1` cross-plataforma passa a usar `summarizeStoreLeitoresCanonicalDedup`
  // (`leitor-store.ts`, #6591/#7204) em vez de `leitorV1Def` — soma
  // Kit+Brevo+Beehiiv sobre o store unificado, deduplicado por edição
  // canônica. `leitorV1Def`/`leitor.ts` (Beehiiv-only) continuam existindo
  // e INTOCADOS — só este alarme muda de fonte; a definição pública
  // (`docs/definicao-leitor.md`) e outros consumidores (`metrics-cli.ts`)
  // não são afetados por este PR.
  //
  // **Limitação aceita, documentada — não é regressão silenciosa:** o store
  // não guarda snapshot HISTÓRICO por dia (é leitura do estado atual), então
  // tanto `kitActive` quanto o cross-plataforma usam o MESMO valor vivo pra
  // todo dia da janela — mesma limitação que `kitActive` já tinha por
  // desenho antes desta fatia (nunca teve histórico, só leitura do store ingerido). Isso
  // significa que `evaluateQueda` não detecta uma queda real que aconteça
  // SÓ na parte Kit/cross-plataforma dessas 2 métricas dentro da janela —
  // detecta queda na parte Beehiiv (que segue com série real por snapshot)
  // e no salto entre janelas de execução (o valor vivo muda a cada rodada).
  // Reconstruir uma série histórica de verdade pro store exigiria um
  // mecanismo de snapshot novo, fora do escopo desta fatia.
  const snapshotDates = listSnapshotDates(backupRoot);
  // Cobertura de série pras 2 métricas — NUNCA captura-log.jsonl (achado do
  // review desta fatia, #7378: aquele log é específico da ingestão Kit, sem
  // relação com o snapshot semanal da Beehiiv). Um dia "tem insumo
  // disponível" pra queda quando algum snapshot já existia em ou antes
  // dele — continua sendo o sinal de cobertura pras duas métricas mesmo
  // após #7515/#7516 (a parte Beehiiv de cada uma segue gated por
  // snapshot; a parte viva/cross-plataforma está disponível em toda
  // execução, então não estreita a cobertura, só a alarga).
  const diasComSnapshot = dias.filter((d) => nearestSnapshotOnOrBefore(snapshotDates, d) !== null);

  const { liveKitActive, crossPlatformLeitor, crossPlatformAsOf } = resolveCrossPlatformDeps(dbPath);

  if (snapshotDates.length > 0) {
    const baseAtivaDef = getMetric("base-ativa") as MetricDef<BaseAtivaDeps> | undefined;
    const leitorV1Def = getMetric("leitor-v1") as MetricDef<LeitorV1Deps> | undefined;
    const subscribersCache = new Map<string, ReturnType<typeof readSnapshotSubscribers>>();
    const readCached = (date: string) => {
      let cached = subscribersCache.get(date);
      if (!cached) {
        cached = readSnapshotSubscribers(backupRoot, date);
        subscribersCache.set(date, cached);
      }
      return cached;
    };

    if (baseAtivaDef) {
      const medicoes: MedicaoDia[] = [];
      for (const dia of dias) {
        const snapshotDate = nearestSnapshotOnOrBefore(snapshotDates, dia);
        const janela: Janela = { de: dia, ate: dia, granularidade: "dia", fuso: "BRT" };
        const beehiiv = snapshotDate ? { date: snapshotDate, active: countActive(readCached(snapshotDate)) } : null;
        // `crossPlatformActive`/`crossPlatformAsOf` (#7916, fatia 4/N):
        // `crossPlatformLeitor.total_active` já É a contagem deduplicada
        // cross-plataforma que `baseAtivaDef.computar` agora prefere sobre
        // a soma ingênua — mesmo dado que `buildCrossPlatformLeitorResult`
        // usa pra `leitor-v1` logo abaixo, reusado aqui sem 2ª query. `null`
        // quando o store não respondeu (`resolveCrossPlatformDeps` já
        // degradou pra `{crossPlatformLeitor: null}`) — `computar` cai no
        // fallback ingênuo de sempre nesse caso.
        const resultado = await baseAtivaDef.computar({
          janela,
          deps: {
            beehiiv,
            kitActive: liveKitActive,
            hoje: dia,
            crossPlatformActive: crossPlatformLeitor?.total_active ?? null,
            crossPlatformAsOf,
          },
        });
        medicoes.push({ chave: dia, resultado });
      }
      seriesById.set("base-ativa", medicoes);
      avaliadasIds.add("base-ativa");
      avaliadasComInsumoReal.add("base-ativa");
    }

    if (leitorV1Def) {
      const medicoes: MedicaoDia[] = [];
      for (const dia of dias) {
        const janela: Janela = { de: dia, ate: dia, granularidade: "dia", fuso: "BRT" };
        let resultado: MetricResult;
        if (crossPlatformLeitor) {
          // #7516: cross-plataforma (Kit+Brevo+Beehiiv). Valor do store —
          // mesmo pra todo dia desta rodada, ver limitação documentada
          // acima (store não guarda histórico diário).
          resultado = buildCrossPlatformLeitorResult(crossPlatformLeitor, crossPlatformAsOf, janela);
        } else {
          const snapshotDate = nearestSnapshotOnOrBefore(snapshotDates, dia);
          resultado = snapshotDate
            ? await leitorV1Def.computar({
                janela,
                deps: { subscribers: readCached(snapshotDate), snapshotDate },
              })
            : {
                valor: null,
                janela,
                frescor: null,
                qualidade: "indeterminado" as const,
                motivo: `nenhum snapshot Beehiiv em ou antes de ${dia} e store cross-plataforma indisponível`,
              };
        }
        medicoes.push({ chave: dia, resultado });
      }
      seriesById.set("leitor-v1", medicoes);
      avaliadasIds.add("leitor-v1");
      avaliadasComInsumoReal.add("leitor-v1");
    }
  } else if (crossPlatformLeitor) {
    // Sem snapshot Beehiiv nenhum, mas o store cross-plataforma respondeu —
    // base-ativa (#7916, fatia 4/N: deixou de precisar da metade Beehiiv
    // pra sair `piso` — `crossPlatformActive` sozinho já basta pro contrato
    // de `baseAtivaDef` computar sem cair em `indeterminado`) e leitor-v1
    // evitam cair em "indeterminado" só por falta de Beehiiv.
    const baseAtivaDef = getMetric("base-ativa") as MetricDef<BaseAtivaDeps> | undefined;
    if (baseAtivaDef) {
      const medicoes: MedicaoDia[] = [];
      for (const dia of dias) {
        const janela: Janela = { de: dia, ate: dia, granularidade: "dia", fuso: "BRT" };
        const resultado = await baseAtivaDef.computar({
          janela,
          deps: {
            beehiiv: null,
            kitActive: liveKitActive,
            hoje: dia,
            crossPlatformActive: crossPlatformLeitor.total_active,
            crossPlatformAsOf,
          },
        });
        medicoes.push({ chave: dia, resultado });
      }
      seriesById.set("base-ativa", medicoes);
      avaliadasIds.add("base-ativa");
      avaliadasComInsumoReal.add("base-ativa");
    }
    const leitorV1Def = getMetric("leitor-v1");
    if (leitorV1Def) {
      const medicoes: MedicaoDia[] = dias.map((dia) => ({
        chave: dia,
        resultado: buildCrossPlatformLeitorResult(crossPlatformLeitor, crossPlatformAsOf, {
          de: dia,
          ate: dia,
          granularidade: "dia",
          fuso: "BRT",
        }),
      }));
      seriesById.set("leitor-v1", medicoes);
      avaliadasIds.add("leitor-v1");
      avaliadasComInsumoReal.add("leitor-v1");
    }
  } else {
    skipMotivos.push(`base-ativa/leitor-v1: nenhum snapshot em ${backupRoot} nem store cross-plataforma disponível — não avaliados`);
  }

  // ── Sinal 5: registry-mudo ────────────────────────────────────────────
  // `avaliadasComInsumoReal`, não `avaliadasIds` — ver comentário na
  // declaração de `avaliadasComInsumoReal` acima (#7378).
  const registryMudo = evaluateRegistryMudo(METRICAS.length, avaliadasComInsumoReal.size);
  if (registryMudo) findings.push(registryMudo);

  // ── Sinal 6: identidade-duplicada (#8236 item 3) ──────────────────────
  // Checagem estrutural do store (`identity_alias`), fora do
  // `MetricResult`/registry — mesmo padrão fail-soft de
  // `resolveCrossPlatformDeps` acima: qualquer falha ao abrir/ler o store
  // vira warning e PULA o sinal (nunca fabrica um relatório de 0 grupos —
  // ver docstring de `evaluateIdentidadeDuplicada`).
  try {
    const identityDb = openDiariaSubscribersDb(dbPath);
    let duplicateReport;
    try {
      duplicateReport = detectSamePlatformDuplicateIdentities(identityDb);
    } finally {
      identityDb.close();
    }
    const identidadeDuplicada = evaluateIdentidadeDuplicada(duplicateReport);
    if (identidadeDuplicada) findings.push(identidadeDuplicada);
  } catch (err) {
    console.error(
      `${LOG_PREFIX} store do #6464 indisponível/falhou (${dbPath}) pro detector de identidade duplicada (#8236 item 3): ` +
        `${(err as Error).message} — sinal identidade-duplicada não avaliado nesta execução.`,
    );
  }

  // ── Sinais 1-2 por métrica avaliada ───────────────────────────────────
  // #10647: janelas de teste pago encerradas saem da baseline de queda das
  // métricas de aquisição (o platô pago não é o regime orgânico).
  const { sources: paidSources, avisos: paidAvisos } = loadPaidTestWindowSources();
  skipMotivos.push(...paidAvisos);
  const baselineExcluidaAquisicao = closedPaidAcquisitionWindows(paidSources, hoje);
  // #10994: métrica sem série também é "queda não avaliada" — congela a issue.
  const quedaAvaliacoes: { metricaId: string; skipMotivo: string | null }[] = quedaAvaliacoesSemSerie(
    WIRED_METRIC_IDS,
    seriesById,
  );
  for (const { skipMotivo } of quedaAvaliacoes) if (skipMotivo) skipMotivos.push(skipMotivo);
  if (refQuedaAquisicao.deslocada) {
    console.log(
      `${LOG_PREFIX} coleta kit-vivo de ${hoje} ainda sem linha no captura-log — queda de aquisição avaliada ` +
        `com atual anterior a ${refQuedaAquisicao.corte} (#13336).`,
    );
  }
  for (const id of WIRED_METRIC_IDS) {
    const medicoes = seriesById.get(id);
    if (!medicoes) continue; // já registrada em quedaAvaliacoes por quedaAvaliacoesSemSerie (#10994)
    const def = getMetric(id);
    if (!def) continue;

    const isAcquisition = (ACQUISITION_METRIC_IDS as readonly string[]).includes(id);
    // Cobertura de série PRÓPRIA de cada família (#7378) — captura-log.jsonl
    // só faz sentido pras 4 de aquisição (e, por extensão de fonte,
    // `doi-confirmacao-dia`, que documenta a MESMA dependência de F2 em
    // registry.ts); `base-ativa`/`leitor-v1` usam a cobertura de snapshot.
    const diasComInsumo =
      id === "base-ativa" || id === "leitor-v1"
        ? diasComSnapshot
        : isAcquisition
          ? refQuedaAquisicao.diasComInsumo
          : diasComColetaCapturaLog;
    // #10647: aquisição compara o último dia COMPLETO (o corrente ainda não
    // foi ingerido — ver `serieQuedaSemDiaCorrente`) contra uma baseline sem
    // janela paga encerrada. #12475: e só contra dias do mesmo tipo (útil ×
    // fim de semana) — o cadastro acompanha a edição, que sai seg-sex. As
    // demais métricas seguem como antes.
    const { finding: quedaFinding, skipMotivo } = isAcquisition
      ? evaluateQueda(def, serieQuedaSemDiaCorrente(medicoes, refQuedaAquisicao.corte), diasComInsumo, thresholds, {
          baselineExcluida: baselineExcluidaAquisicao,
          baselineMesmoTipoDia: tipoDiaEdicao,
        })
      : id === "doi-confirmacao-dia"
        ? evaluateQuedaAbertura(def, medicoes, diasComInsumo, thresholds)
        : evaluateQueda(def, medicoes, diasComInsumo, thresholds);
    if (quedaFinding) findings.push(quedaFinding);
    if (skipMotivo) skipMotivos.push(skipMotivo);
    quedaAvaliacoes.push({ metricaId: id, skipMotivo });

    const frescorMaxDias = FRESCOR_MAX_DIAS_OVERRIDE[id] ?? thresholds.FRESCOR_MAX_DIAS;
    const frescorResultFinding = evaluateFrescorFromResult(id, medicoes, hoje, frescorMaxDias);
    if (frescorResultFinding) findings.push(frescorResultFinding);

    if (isAcquisition) {
      // #7478-#7481: `hoje` sem linha nenhuma = ingestão ainda rodando, não buraco.
      const frescorCapturaFinding = evaluateFrescorFromCapturaLog(id, dias, capturaLog, hoje);
      if (frescorCapturaFinding) findings.push(frescorCapturaFinding);
    }
  }

  // ── Sinais 3-4: metas (F5) ─────────────────────────────────────────────
  const { metas, motivo: metasMotivo } = loadMetas(metasPath);
  if (metasMotivo) skipMotivos.push(metasMotivo);
  if (metas.length > 0) {
    validateMetas(metas, METRICAS);
  }
  const metaAtingidaState = loadMetaAtingidaState(META_STICKY_STATE_PATH);
  const nextMetaAtingidaState: MetaAtingidaState = { ...metaAtingidaState };
  for (const meta of metas as Meta[]) {
    const medicoes = seriesById.get(meta.metrica_id);
    if (!medicoes) {
      skipMotivos.push(`meta "${meta.id}": métrica "${meta.metrica_id}" não wireada nesta execução — não avaliada`);
      continue;
    }
    const metaMedicoes: MetaMedicaoDia[] = medicoes.map((m) => ({ chave: m.chave, resultado: m.resultado }));
    const atingidaEmAnterior = metaAtingidaState[meta.id] ?? null;
    const status = evaluateMeta(meta, metaMedicoes, hoje, atingidaEmAnterior);
    if (status.estado === "atingida" && status.atingida_em) {
      nextMetaAtingidaState[meta.id] = status.atingida_em;
    }

    const metaFinding = evaluateMetaSinal(meta, status);
    if (metaFinding) findings.push(metaFinding);

    const indeterminadoFinding = evaluateIndeterminadoCrescendo(meta, status, dias.length, thresholds.INDETERMINADO_MAX_FRACAO);
    if (indeterminadoFinding) findings.push(indeterminadoFinding);
  }

  console.log(`${LOG_PREFIX} janela ${dias[0]}..${dias[dias.length - 1]} (${dias.length} dias) — hoje=${hoje} BRT`);
  console.log(`${LOG_PREFIX} métricas avaliadas: ${[...avaliadasIds].join(", ") || "(nenhuma)"}`);
  for (const s of skipMotivos) console.log(`${LOG_PREFIX} skip: ${s}`);
  console.log(`${LOG_PREFIX} ${findings.length} achado(s):`);
  for (const f of findings) {
    console.log(`${LOG_PREFIX}   [${metricsHealthFingerprint(f)}] ${f.motivo}`);
  }

  const alarmFindings = findings.map(toMetricsHealthAlarmFinding);
  const alarmState: AlarmIssuesState = existsSync(ALARM_ISSUES_STATE_PATH)
    ? (JSON.parse(readFileSync(ALARM_ISSUES_STATE_PATH, "utf8")) as AlarmIssuesState)
    : emptyAlarmIssuesState();

  // #10662: queda pulada nesta execução congela a issue aberta, nunca a fecha.
  const quedaNaoAvaliadas = quedaNaoAvaliadaKeys(quedaAvaliacoes);
  // #11048: frescor e metas da métrica sem série também ficam congelados.
  const serieAusenteKeys = serieAusenteNaoAvaliadaKeys(WIRED_METRIC_IDS, seriesById, metas as Meta[]);
  const isAbsenceUnmeasured = (key: string) => quedaNaoAvaliadas.has(key) || serieAusenteKeys.has(key);
  for (const { key, issueNumber } of listFrozenUnmeasuredKeys(alarmFindings, alarmState, isAbsenceUnmeasured)) {
    console.log(`${LOG_PREFIX} issue #${issueNumber} (${key}) congelada: sinal não avaliado nesta execução — nem comenta nem fecha.`);
  }

  if (isDryRun) {
    const actions = planAlarmReconciliation(alarmFindings, alarmState, CLOSE_ALARM_ISSUE_AFTER_RUNS, [], isAbsenceUnmeasured);
    console.log(
      `${LOG_PREFIX} --dry-run: ${actions.length} ação(ões) de issue seriam tomadas ` +
        `(${actions.map((a) => a.kind).join(", ") || "nenhuma"}) — gh NÃO foi chamado, estado NÃO gravado, ` +
        "e-mail NÃO enviado.",
    );
    return;
  }

  const { nextState, findingOutcomes } = applyAlarmReconciliation(alarmFindings, alarmState, {
    cwd: ROOT,
    closeAfterRuns: CLOSE_ALARM_ISSUE_AFTER_RUNS,
    isAbsenceUnmeasured,
  });
  saveAlarmIssuesState(nextState, ALARM_ISSUES_STATE_PATH);
  saveState(nextMetaAtingidaState, META_STICKY_STATE_PATH);

  const issueRefs: AlarmIssueResult[] = [];
  for (const outcome of findingOutcomes) {
    issueRefs.push({ issueNumber: outcome.issueNumber, url: outcome.url, action: outcome.action, error: outcome.error });
    if (outcome.action === "failed") {
      console.error(`${LOG_PREFIX} issue não criada/reusada (${outcome.check}:${outcome.fingerprint}): ${outcome.error}`);
    } else {
      console.log(`${LOG_PREFIX} issue #${outcome.issueNumber} (${outcome.action}): ${outcome.url}`);
    }
  }

  if (findings.length === 0) {
    console.log(`${LOG_PREFIX} nenhum achado — nenhum e-mail enviado.`);
    return;
  }

  // #7960: sem gate de dedup PRÓPRIO por conteúdo (o script sempre e-mailiava
  // toda execução com `findings.length > 0`, mesmo achado repetindo dia após
  // dia) — `legacyResendIntent` default (`"resend-every-run"`) preserva
  // exatamente esse comportamento: 1 e-mail combinado sempre que houver
  // achado, independente do outcome (`created`/`reused`/`reopened`) de cada
  // issue individual.
  const result = await notifyEditorForOutcomes(
    findingOutcomes,
    "acao",
    () => ({
      subject: `[diar.ia.br] Diaria-Metrics-Health-Alarm — ${findings.length} achado(s)`,
      body: [
        `Janela avaliada: ${dias[0]}..${dias[dias.length - 1]} (${dias.length} dias, hoje=${hoje} BRT)`,
        "",
        ...findings.map((f) => `- [${f.sinal}] ${f.metrica_id}: ${f.motivo}`),
        "",
        "Issues:",
        ...issueRefs.map((r) => (r.action === "failed" ? `  - falha ao criar/reusar (${r.error})` : `  - #${r.issueNumber} (${r.url})`)),
      ].join("\n"),
    }),
    { cwd: ROOT, platformConfigPath: PLATFORM_CONFIG_PATH, emailTo: toOverride },
  );
  if (result.qualifying.length === 0) {
    console.log(`${LOG_PREFIX} política '${result.emailPolicy}': nenhum e-mail necessário pra este outcome.`);
  } else if (result.emailSent) {
    console.log(`${LOG_PREFIX} e-mail de alarme enviado.`);
  } else {
    console.error(`${LOG_PREFIX} falha ao enviar e-mail: ${result.emailError}`);
  }
}

/** `AAAA-MM-DD` + delta dias (pode ser negativo) — mesma implementação de
 *  `addDaysToYmd` em `registry.ts`, não importada de lá (`addDaysToYmd` não é
 *  exportada por `registry.ts` — duplicação de 6 linhas preferível a
 *  exportar só pra este 1 uso fora do módulo). Exportada AQUI (achado do
 *  review desta fatia, #7378, pr-test-analyzer): a computação da janela
 *  (`dias`/`MIN_DIAS_SERIE`) que alimenta todo sinal deste alarme dependia
 *  dela sem nenhum teste direto. @pure */
export function addDaysYmd(ymd: string, delta: number): string {
  const [y, m, d] = ymd.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + delta);
  return dt.toISOString().slice(0, 10);
}

/** Janela de avaliação do alarme: os `minDiasSerie` dias corridos que
 *  terminam em `hoje`, inclusive. É a única lista de dias que o frescor de
 *  `captura-log.jsonl` (`evaluateFrescorFromCapturaLog`) olha, então lacuna
 *  antiga do log (ex.: 23/08 a 03/09/2026, que não vai ser preenchida) sai
 *  sozinha da janela e nunca volta a ser cobrada. Extraída de `main()` no
 *  #15404 para o teste de regressão travar a composição janela + sinal.
 *  @pure */
export function diasJanelaMetricsHealth(hoje: string, minDiasSerie: number): string[] {
  return enumerarDiasInclusive(addDaysYmd(hoje, -(minDiasSerie - 1)), hoje);
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error(`${LOG_PREFIX} erro:`, e);
    process.exit(1);
  });
}
