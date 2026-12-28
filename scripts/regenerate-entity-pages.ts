#!/usr/bin/env node
/**
 * scripts/regenerate-entity-pages.ts (#5125 — condição do editor 14/08/2026:
 * "prova de conceito com UMA página, publicada em host nosso... a página
 * nasce com regeneração automática... senão vira mais um artefato que
 * degrada sozinho — é literalmente o que já acontece com os hubs, #5123 e
 * #5124")
 *
 * Task diária que faz as DUAS metades da "regeneração automática" das
 * páginas de entidade (`workers/artigos/public/entidades/{slug}/index.html`,
 * `scripts/lib/entities/{slug}.ts`, `ENTITY_LOADERS` em
 * `scripts/build-entity-page.ts`):
 *
 * **1. Mecânica — o HTML servido nunca fica atrás do `EntityContent` fonte.**
 * Para cada entidade em `ENTITY_LOADERS`, re-renderiza o HTML a partir do
 * módulo TS committed e sobrescreve o asset SE divergir do que já está em
 * disco (ex: `entity-page.ts`/`curadoria-page.ts`/design tokens mudaram e
 * ninguém rodou `build-entity-page.ts --all` à mão depois). Sem risco
 * editorial — a saída é 100% determinística a partir de dado já commitado
 * (mesma garantia que `test/build-entity-page.test.ts` já verifica em CI);
 * quando nada mudou, é puro no-op.
 *
 * **2. Detecção com aging — a página nunca fica desatualizada em
 * SILÊNCIO.** Espelha `scripts/hub-staleness-check.ts` (#5123, já em
 * produção pro problema irmão dos hubs): roda
 * `findStaleEntityMentions`/`computeFirstSeenMap`/`computeAgedStale`/
 * `filterOverdue` (`scripts/lib/entity-staleness-check.ts`) contra o
 * corpus sincronizado e alarma por e-mail (idempotente por fingerprint)
 * quando uma edição casa o padrão de uma entidade publicada, ainda não
 * está no `mentions` dela, e já passou do limiar de dias (default 3; a
 * task semanal passa `--threshold-days 1`). A idade conta do que vier antes,
 * publicação da edição ou 1ª detecção (persistida entre execuções), então uma
 * edição detectada hoje mas publicada há mais que o limiar já alarma (#17180).
 * Esta parte é DETECÇÃO, não
 * correção — escrever a entrada nova exige síntese editorial (ler
 * `content.free.web`, sintetizar 1-3 frases próprias), que este script não
 * tenta fazer sozinho (ver docstring de `entity-staleness-check.ts` para o
 * racional completo, espelhando a decisão já registrada em #5123 item 4
 * pro problema irmão dos hubs: "só alarmar" em vez de auto-commitar prosa
 * gerada sem revisão).
 *
 * Juntas, as 2 metades cumprem a condição do editor: a página nunca
 * silenciosamente regride (parte 1: o HTML nunca diverge do que o código diz
 * que deveria ser) nem silenciosamente estagna (parte 2: uma edição nova
 * relevante nunca passa despercebida além do limiar — vira e-mail, não vira
 * nada).
 *
 * Uso:
 *   npx tsx scripts/regenerate-entity-pages.ts                       # roda as 2 partes, alarma se vencido
 *   npx tsx scripts/regenerate-entity-pages.ts --dry-run              # avalia + imprime, não escreve/persiste/alarma
 *   npx tsx scripts/regenerate-entity-pages.ts --threshold-days 5     # override do limiar de alarme (default 3)
 *   npx tsx scripts/regenerate-entity-pages.ts --to email@x           # override do destinatário do alarme
 *   npx tsx scripts/regenerate-entity-pages.ts --skip-alarm            # só Parte 1 (regen mecânica) — usado pela task DIÁRIA
 *   npx tsx scripts/regenerate-entity-pages.ts --alarm-only            # só Parte 2 (detecção+alarme) — usado pela task SEMANAL
 *
 * **`--skip-alarm`/`--alarm-only` (#7147, 02/09/2026).** As 2 partes viraram
 * cadências DIFERENTES: a regen mecânica (Parte 1) é a condição inegociável
 * do #5125 ("a página nasce com regeneração automática") e segue DIÁRIA sem
 * exceção; o alarme (Parte 2) tinha a mesma cadência só por acidente de as
 * duas viverem no mesmo `main()` — o achado do #7147 é que o ACHADO de
 * staleness muda na cadência de PUBLICAÇÃO (uma edição por dia), não a de
 * checagem, então alarmar todo dia é e-mail + issue novos quase todo dia
 * pro mesmo tipo de pendência. `--skip-alarm` faz a task diária rodar só a
 * Parte 1 (nunca toca `data/`, nunca alarma); `--alarm-only` faz a task
 * semanal nova rodar só a Parte 2 (regen já rodou hoje mais cedo, não
 * precisa rodar de novo). Mutuamente exclusivas — `--alarm-only --skip-alarm`
 * juntas cairiam num no-op completo; o script recusa essa combinação em vez
 * de silenciosamente não fazer nada (`process.exit(2)`).
 *
 * **Fail-soft na Parte 2, NUNCA bloqueia (#2643, label `local`, mesmo
 * contrato de `hub-staleness-check.ts`).** O cache Beehiiv só existe com o
 * junction `data/` (Google Drive) populado — em sessão cloud, ou antes do 1º
 * `beehiiv-sync.ts`, o diretório não existe. Tratado como "nada a
 * detectar", não como erro: a Parte 1 (regen mecânica, que só depende de
 * código já commitado) roda mesmo assim; só a Parte 2 é pulada com aviso em
 * stderr e exit 0. `~/.config/diaria/.credentials.json` com o scope `gmail.send` só é
 * necessário quando há pendência vencida pra de fato alarmar.
 *
 * Estado: `data/entities/staleness-state.json` (idempotência do alarme +
 * memória de 1ª-detecção, mesmo par de campos de `hub-staleness-check.ts`'s
 * `PersistedState`) — `data/entities/staleness-{YYYY-MM-DD}.json` (snapshot
 * histórico, sempre escrito quando a Parte 2 roda — hoje `Diaria-Entity-
 * Pages-Staleness-Alarm`, SEMANAL desde #7147, então na prática este
 * arquivo passou a ser gravado semanalmente, não diariamente).
 *
 * Como os outros alarmes locais deste repo (#4320/#4382/#4490/#4534/#4723/
 * #4740/#4750/#5123), o registro da task no systemd e a 1ª execução ao vivo
 * nunca rodaram nesta unidade (worktree isolado, sem `data/.credentials.json`
 * real) — a Parte 1 (regen mecânica) FOI validada ao vivo nesta unidade
 * (`npx tsx scripts/regenerate-entity-pages.ts --dry-run`, rodando contra o
 * `data/` real via junction do Google Drive, ver PR); a Parte 2 (alarme) só via
 * teste com a lógica pura (sem rede/Gmail real).
 */
import { existsSync, readFileSync, mkdirSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { applyCliAction, type CliSpec, hasFlag, getArg, isMainModule } from "./lib/cli-args.ts";
import { writeFileAtomic } from "./lib/atomic-write.ts";
import { notifyEditor, type NotifyEditorFinding } from "./lib/editor-notify.ts";
import { ALARM_ACTION_LABEL } from "./lib/alarm-issues.ts";
import { renderEntityPage } from "./lib/shared/entity-page.ts";
import { ENTITY_LOADERS } from "./build-entity-page.ts";
import { loadPosts } from "./generate-hub-sources.ts";
import {
  findStaleEntityMentions,
  mergeStaleEntityEditions,
  computeEntityAlarmCoverage,
  formatEntityAlarmCoverage,
  computeFirstSeenMap,
  computeAgedStale,
  filterOverdue,
  shouldAlarmEntityStaleness,
  computeEntityStalenessFingerprint,
  advanceEntityStalenessState,
  buildEntityStalenessAlarmEmail,
  emptyEntityStalenessAlarmState,
  type EntityStalenessAlarmState,
  type StaleFirstSeenMap,
} from "./lib/entity-staleness-check.ts";
import { computeFullTextCoverage, findFullTextStaleMentions, loadSiteEditions } from "./lib/entity-fulltext-scan.ts";
import { ENTITY_EXCLUDED_EDITIONS, ENTITY_FULLTEXT_SCAN_SINCE, ENTITY_KEYWORD_PATTERNS } from "./lib/entities/patterns.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const POSTS_DIR = resolve(ROOT, "data/beehiiv-cache/posts");
/** #12958: HTML das edições no site, commitado a cada publicação (texto completo). */
const SITE_EDITIONS_DIR = resolve(ROOT, "workers/site/public/p");
const ENTITIES_DATA_DIR = resolve(ROOT, "data/entities");
const STATE_PATH = join(ENTITIES_DATA_DIR, "staleness-state.json");
const LOG_PREFIX = "[regenerate-entity-pages]";
const DEFAULT_THRESHOLD_DAYS = 3;

/**
 * #16116 — o achado da Parte 2 (edição vencida fora da página da entidade) só
 * fecha com mudança no repo: resumo novo em `scripts/lib/entities/*` ou a
 * edição em `ENTITY_EXCLUDED_EDITIONS`. Nunca some por ação do editor no
 * teclado, então a issue leva `alarm-acao` e `classifyExecTrack` a manda pro
 * overnight em vez de `fora-de-rodada`. Pura, exportada para teste.
 */
export function buildEntityStalenessNotifyFinding(
  fingerprint: string,
  subject: string,
  body: string,
): NotifyEditorFinding {
  return {
    check: "regenerate-entity-pages",
    fingerprint,
    severity: "acao",
    subject,
    body,
    labels: [ALARM_ACTION_LABEL],
  };
}

// ─── Parte 1: regen mecânica do HTML ───────────────────────────────────────

function outPathFor(slug: string): string {
  return resolve(ROOT, `workers/artigos/public/entidades/${slug}/index.html`);
}

/** Re-renderiza cada entidade de `ENTITY_LOADERS` e sobrescreve o asset SE
 * divergir do que já está commitado. Retorna os slugs que foram
 * REESCRITOS (vazio = tudo já estava em dia, no-op). `dryRun: true` só
 * reporta o que mudaria, sem tocar disco. */
export function regenerateEntityHtml(dryRun: boolean): string[] {
  const rewritten: string[] = [];
  for (const [slug, loader] of Object.entries(ENTITY_LOADERS)) {
    const fresh = renderEntityPage(loader()); // lança se EntityContent for inválido — fail-fast, mesmo padrão de build-entity-page.ts
    const outPath = outPathFor(slug);
    const committed = existsSync(outPath) ? readFileSync(outPath, "utf8") : null;
    if (committed === fresh) continue;
    rewritten.push(slug);
    if (dryRun) {
      console.log(`${LOG_PREFIX} [dry-run] ${slug}: HTML divergiu do committed — regeneraria ${outPath}`);
      continue;
    }
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileAtomic(outPath, fresh);
    console.log(`${LOG_PREFIX} ${slug}: HTML regenerado em ${outPath}`);
  }
  return rewritten;
}

// ─── Parte 2: detecção com aging — estado (idempotência + 1ª-detecção) ─────

interface PersistedState {
  alarm: EntityStalenessAlarmState;
  firstSeen: StaleFirstSeenMap;
}

function emptyPersistedState(): PersistedState {
  return { alarm: emptyEntityStalenessAlarmState(), firstSeen: {} };
}

export function loadState(statePath: string = STATE_PATH): PersistedState {
  if (!existsSync(statePath)) return emptyPersistedState();
  try {
    const raw = JSON.parse(readFileSync(statePath, "utf8")) as Partial<PersistedState>;
    const firstSeen =
      raw.firstSeen && typeof raw.firstSeen === "object" && !Array.isArray(raw.firstSeen)
        ? (raw.firstSeen as StaleFirstSeenMap)
        : {};
    const alarm =
      raw.alarm && typeof raw.alarm === "object"
        ? {
            lastAlarmedFingerprint:
              typeof raw.alarm.lastAlarmedFingerprint === "string" ? raw.alarm.lastAlarmedFingerprint : null,
            lastCheckedAt: typeof raw.alarm.lastCheckedAt === "string" ? raw.alarm.lastCheckedAt : null,
          }
        : emptyEntityStalenessAlarmState();
    return { alarm, firstSeen };
  } catch {
    return emptyPersistedState();
  }
}

export function saveState(state: PersistedState, statePath: string = STATE_PATH): void {
  mkdirSync(dirname(statePath), { recursive: true });
  writeFileAtomic(statePath, JSON.stringify(state, null, 2) + "\n");
}

/** `YYYY-MM-DD` em UTC — mesma resolução de `hub-staleness-check.ts::todayISO`. */
function todayISO(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

// ─── main ───────────────────────────────────────────────────────────────────

/** Flags aceitas (inclusive as das tasks: `--skip-alarm`, `--alarm-only`,
 * `--threshold-days`); o resto sai 1 antes de qualquer I/O, `--help` sai 0 (#12503). */
export const CLI_SPEC: CliSpec = {
  script: "scripts/regenerate-entity-pages.ts",
  booleans: ["dry-run", "skip-alarm", "alarm-only"],
  values: ["to", "threshold-days"],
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
  const thresholdArg = getArg(argv, "threshold-days");
  const thresholdDays = thresholdArg ? Number.parseInt(thresholdArg, 10) : DEFAULT_THRESHOLD_DAYS;
  const skipAlarm = hasFlag(argv, "skip-alarm");
  const alarmOnly = hasFlag(argv, "alarm-only");
  if (skipAlarm && alarmOnly) {
    console.error(`${LOG_PREFIX} ERRO: --skip-alarm e --alarm-only são mutuamente exclusivas (juntas seriam um no-op completo).`);
    process.exit(2);
  }

  // Parte 1: regen mecânica — roda incondicionalmente, nunca depende do
  // corpus (só do que já está commitado em scripts/lib/entities/*.ts).
  // --alarm-only pula esta parte: a task semanal de alarme roda DEPOIS da
  // task diária de regen no mesmo dia, então regenerar de novo seria
  // trabalho redundante (#7147).
  if (!alarmOnly) {
    const rewritten = regenerateEntityHtml(isDryRun);
    console.log(
      `${LOG_PREFIX} regen mecânica: ${rewritten.length === 0 ? "nada divergiu (no-op)" : `${rewritten.length} entidade(s) regenerada(s) — ${rewritten.join(", ")}`}.`,
    );
  } else {
    console.log(`${LOG_PREFIX} --alarm-only: pulando Parte 1 (regen mecânica já rodou na task diária).`);
  }

  // --skip-alarm pula a Parte 2 inteira (nunca detecta, nunca alarma, nunca
  // toca data/) — usado pela task diária, que agora só regenera (#7147: o
  // alarme mudou de cadência diária pra semanal, ver Diaria-Entity-Pages-
  // Staleness-Alarm em scripts/lib/scheduled-tasks.ts).
  if (skipAlarm) {
    console.log(`${LOG_PREFIX} --skip-alarm: pulando Parte 2 (detecção + alarme) — task semanal cuida disso.`);
    return;
  }

  // Parte 2: detecção de defasagem de conteúdo — precisa do junction data/.
  if (!existsSync(POSTS_DIR)) {
    console.warn(
      `${LOG_PREFIX} ⚠ ${POSTS_DIR} ausente — precisa do link data/ (Google Drive) populado por beehiiv-sync.ts. Pulando detecção de defasagem (fail-soft, ver CLAUDE.md label "local").`,
    );
    return;
  }

  const posts = loadPosts();
  const mentionEditionSlugsBySlug: Record<string, Set<string>> = {};
  for (const [slug, loader] of Object.entries(ENTITY_LOADERS)) {
    mentionEditionSlugsBySlug[slug] = new Set(
      loader().mentions.map((m) => m.editionUrl.replace(/^https:\/\/diar\.ia\.br\/p\//, "")),
    );
  }
  const { stale: titleStale, warnings } = findStaleEntityMentions(posts, mentionEditionSlugsBySlug);
  for (const w of warnings) console.warn(`${LOG_PREFIX} ⚠ ${w}`);
  // #12958: o título/subtítulo não vê a menção só no corpo (entidades
  // brasileiras do #8350) — o scanner de texto completo lê o HTML do site.
  const siteEditions = loadSiteEditions(SITE_EDITIONS_DIR, (m) => console.warn(`${LOG_PREFIX} ⚠ ${m}`));
  if (siteEditions.length === 0) {
    console.warn(`${LOG_PREFIX} ⚠ ${SITE_EDITIONS_DIR} sem edições — scanner de texto completo (#12958) não rodou.`);
  }
  const fullText = findFullTextStaleMentions(
    siteEditions,
    ENTITY_KEYWORD_PATTERNS,
    ENTITY_FULLTEXT_SCAN_SINCE,
    mentionEditionSlugsBySlug,
    ENTITY_EXCLUDED_EDITIONS,
  );
  for (const w of fullText.warnings) console.warn(`${LOG_PREFIX} ⚠ ${w}`);
  const stale = mergeStaleEntityEditions(titleStale, fullText.stale);
  const fullTextCoverage = siteEditions.length
    ? computeFullTextCoverage(siteEditions, ENTITY_KEYWORD_PATTERNS, Object.keys(ENTITY_FULLTEXT_SCAN_SINCE), mentionEditionSlugsBySlug)
    : {};
  for (const c of computeEntityAlarmCoverage(posts, mentionEditionSlugsBySlug)) {
    const withFull = c.entitySlug in fullTextCoverage ? { ...c, fullTextVisible: fullTextCoverage[c.entitySlug] } : c;
    console.log(`${LOG_PREFIX} cobertura do alarme — ${formatEntityAlarmCoverage(withFull)}`);
  }

  const now = new Date();
  const today = todayISO(now);
  const state = loadState();
  const firstSeen = computeFirstSeenMap(stale, state.firstSeen, today);
  const aged = computeAgedStale(stale, firstSeen, today);
  const overdue = filterOverdue(aged, thresholdDays);

  console.log(
    `${LOG_PREFIX} ${stale.length} entrada(s) stale, ${overdue.length} vencida(s) (>= ${thresholdDays} dia(s)).`,
  );

  if (isDryRun) {
    console.log(`${LOG_PREFIX} --dry-run: snapshot NÃO persistido, alarme NÃO enviado, cursor NÃO avançado.`);
    if (shouldAlarmEntityStaleness(state.alarm, overdue)) {
      const { subject, body } = buildEntityStalenessAlarmEmail(overdue, thresholdDays, now);
      console.log(`${LOG_PREFIX} --dry-run: alarmaria com:\n--- subject ---\n${subject}\n--- body ---\n${body}`);
    }
    return;
  }

  // Snapshot diário — sempre escrito, mesmo sem pendência (confirma que a
  // task de fato rodou naquele dia, mesmo padrão de hub-staleness-check.ts).
  mkdirSync(ENTITIES_DATA_DIR, { recursive: true });
  const snapshotPath = join(ENTITIES_DATA_DIR, `staleness-${today}.json`);
  writeFileAtomic(snapshotPath, JSON.stringify({ date: today, thresholdDays, stale: aged }, null, 2) + "\n");
  console.log(`${LOG_PREFIX} snapshot gravado em ${snapshotPath}.`);

  let nextAlarmState = state.alarm;
  if (shouldAlarmEntityStaleness(state.alarm, overdue)) {
    const { subject, body } = buildEntityStalenessAlarmEmail(overdue, thresholdDays, now);
    // Sem try/catch de propósito (mesmo racional de hub-staleness-check.ts):
    // se a issue/e-mail falhar, o cursor não avança, e a próxima execução
    // tenta alarmar de novo em vez de marcar como "já avisado" sem o editor
    // ter recebido nada (#7960: migrado pro portão notifyEditor —
    // severidade "acao", issue sem e-mail sob `email_policy: "urgent_only"`).
    const fingerprint = computeEntityStalenessFingerprint(overdue);
    const result = await notifyEditor(
      buildEntityStalenessNotifyFinding(fingerprint, subject, body),
      { cwd: ROOT, emailTo: toOverride },
    );
    if (result.issue?.action === "failed") {
      throw new Error(`ensureAlarmIssue falhou: ${result.issue.error}`);
    }
    console.log(`${LOG_PREFIX} alarme registrado (issue #${result.issue?.issueNumber ?? "?"}, ${overdue.length} vencida(s)).`);
    nextAlarmState = advanceEntityStalenessState(fingerprint, now);
  } else if (overdue.length > 0) {
    console.log(`${LOG_PREFIX} ${overdue.length} vencida(s), mas o mesmo conjunto já foi alarmado antes — sem novo alarme.`);
  } else {
    console.log(`${LOG_PREFIX} nenhuma entrada vencida — sem alarme.`);
    nextAlarmState = advanceEntityStalenessState(null, now);
  }

  saveState({ alarm: nextAlarmState, firstSeen });
}

if (isMainModule(import.meta.url)) {
  // #4745: process.exitCode em vez de process.exit() — este catch roda
  // DEPOIS de awaits de rede (sendGmailMessage), mesmo cenário
  // UV_HANDLE_CLOSING documentado em worker-drift-check.ts/hub-staleness-check.ts.
  main().catch((e) => {
    console.error(`${LOG_PREFIX} erro:`, e);
    process.exitCode = 1;
  });
}
