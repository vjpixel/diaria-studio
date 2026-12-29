#!/usr/bin/env node
/**
 * scripts/claude-semanal-collect.ts (#14329)
 *
 * Coleta da semana do e-mail "Claude na semana" (`/diaria-claude-semanal`,
 * Passo 1). Lê as fontes `rss` de `platform.config.json` →
 * `kit_claude_semanal.sources` (via `fetch-rss.ts`), filtra pela janela, por
 * fonte oficial e pelo dedup contra os envios anteriores deste canal, e grava
 * `data/claude-semanal/{AAMMDD}/_internal/01-candidates.json`.
 *
 * Janela: de min(`feedsFetchedAt` da coleta da última semana `sent`, fim da
 * janela dela) − 48h (fallback: dia desse envio − 7 dias − 48h; sem envio
 * anterior: envio − 14 dias) até o fim da sexta anterior ao envio (envio − 2
 * dias, 23:59 BRT, #14844; `resolveClaudeSemanalWeek`). A semana exibida no
 * e-mail é de sábado a sexta (`window.displayFirstDay` a `window.lastDay`). Semana anterior sem `sent`, ou coleta anterior
 * sem `feedsFetchedAt` legível, sai num banner.
 *
 * `feedsFetchedAt` é gravado só quando os feeds são lidos de fato; um
 * `--merge` que não relê os feeds herda o valor anterior (o `collectedAt`
 * muda a cada execução e por isso não serve de âncora).
 *
 * Fontes `page` (páginas sem feed: Anthropic News, release notes dos apps,
 * Academy…) não são raspadas aqui: saem em `pages_to_fetch`, a skill as lê
 * por WebFetch, data cada item e os mescla com `--merge arquivo.json` (lista
 * de `{ url, title, published_at, summary, source, section_hint? }`), que
 * passa pelos MESMOS filtros. Feed que não alcança o início da janela (ou foi
 * cortado pelo teto de itens) entra em `feed_errors` e a página de cobertura
 * dele (`coverage_page`) vai para `pages_to_fetch`. Sem raspagem frágil de
 * HTML de terceiro.
 *
 * Volume (#14855): conta só os candidatos com data na semana EXIBIDA
 * (`display_week_count`); os da sobreposição de 48h da janela de coleta não
 * contam, porque o writer não os usa.
 *
 * Candidato cujo link é o changelog/release notes do Claude sai em
 * `changelog_to_resolve` (#14845): o changelog só serve para descobrir o que
 * saiu, e cada novidade entra com o link da página própria dela.
 *
 * Candidato com `summary` vazio ou curto (o feed do blog do Claude chega sem
 * texto, #14854) sai em `summaries_to_fetch`: a skill lê a página dele e
 * remescla na mesma URL com o resumo e, quando a página disser, a frase dos
 * planos (selo "Plano gratuito", #14538). Mesma regra: nada de raspagem aqui.
 *
 * `--merge` soma à coleta já gravada. Sem `01-candidates.json` legível, busca
 * os feeds de novo antes de mesclar: nunca grava só as páginas como se fosse
 * a coleta completa.
 *
 * Não fala com o Kit e não envia nada. A única rede é a leitura dos feeds
 * oficiais.
 *
 * Uso:
 *   npx tsx scripts/claude-semanal-collect.ts [--week AAMMDD]
 *   npx tsx scripts/claude-semanal-collect.ts --week 261129 --merge {scratchpad}/paginas-14329-{aleatório}.json
 *   npx tsx scripts/claude-semanal-collect.ts --resolve-week     (só imprime a semana default)
 *   (opcional: --data-root <dir>)
 *
 * Exit codes: 0 ok · 1 erro · 2 guard (config/semana/arquivo inválidos).
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getStringArg, hasFlag, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { writeFileAtomic } from "./lib/atomic-write.ts";
import { fetchRss, type FetchResult } from "./fetch-rss.ts";
import {
  CLAUDE_SEMANAL_FEED_LOOKBACK_EXTRA_DAYS,
  ClaudeSemanalGuardError,
  candidatesInDisplayWeek,
  candidatesNeedingSummary,
  changelogCandidatesToResolve,
  claudeSemanalWindowBanner,
  defaultClaudeSemanalWeek,
  evaluateClaudeSemanalVolume,
  feedCoverageGap,
  resolveClaudeSemanalWeek,
  selectWeekCandidates,
  type CandidateSelection,
  type ClaudeSemanalCandidate,
  type ClaudeSemanalChangelogToResolve,
  type ClaudeSemanalConfig,
  type ClaudeSemanalSummaryToFetch,
  type ClaudeSemanalVolume,
  type ClaudeSemanalWeek,
  type RawCandidate,
} from "./lib/claude-semanal.ts";
import {
  claudeSemanalPaths,
  loadClaudeSemanalConfig,
  loadClaudeSemanalSent,
  logClaudeSemanalDedupGaps,
  readClaudeSemanalFeedsFetchedAt,
} from "./lib/claude-semanal-store.ts";
refuseDryRunEntrypoint(import.meta.url, "claude-semanal-collect.ts"); // #17821

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOG_PREFIX = "[claude-semanal-collect]";

export interface CandidatesFile {
  week: string;
  window: {
    start: string;
    end: string;
    firstDay: string;
    lastDay: string;
    /** Sábado da semana exibida (#14844): o e-mail cobre `displayFirstDay` a `lastDay` (a sexta). */
    displayFirstDay: string;
    /**
     * #14902: coleta do último envio feita antes do fim da sexta dela (ISO UTC),
     * ou null. Candidato publicado depois deste instante também é da semana
     * exibida, mesmo com o dia antes de `displayFirstDay` (a coleta anterior não o leu).
     */
    displayFrom: string | null;
    anchor: ClaudeSemanalWeek["windowAnchor"];
    lastSentWeek: string | null;
    previousWeekSent: boolean;
  };
  /** Última execução do collect (muda a cada `--merge`). */
  collectedAt: string;
  /** Última leitura DE FATO dos feeds: é a âncora da janela da semana seguinte. null = feeds nunca lidos. */
  feedsFetchedAt: string | null;
  candidates: ClaudeSemanalCandidate[];
  pages_to_fetch: { name: string; url: string; section_hint?: string }[];
  /** Candidatos com `summary` curto demais para o writer (#14854): a skill lê cada página e remescla. */
  summaries_to_fetch: ClaudeSemanalSummaryToFetch[];
  feed_errors: { source: string; error: string }[];
  already_sent: CandidateSelection["alreadySent"];
  rejected: CandidateSelection["rejected"];
  /**
   * Candidatos cujo link é o changelog/release notes do Claude (#14845): a
   * skill acha a página própria de cada novidade da entrada e mescla com essa
   * URL; o rascunho com o link do changelog é recusado.
   */
  changelog_to_resolve: ClaudeSemanalChangelogToResolve[];
  /** Itens fora da janela só entram nesta contagem (não são listados). */
  out_of_window_count: number;
  /**
   * Candidatos com data na semana EXIBIDA (sábado a sexta, #14844), a base do
   * `volume` (#14855). Os demais vêm da sobreposição de 48h da janela de coleta.
   */
  display_week_count: number;
  volume: ClaudeSemanalVolume;
  banner: string | null;
}

export interface CollectDeps {
  fetchFeed: (opts: { url: string; sourceName: string; days: number; now: Date }) => Promise<FetchResult>;
  writeFile: (path: string, contents: string) => void;
  readFile: (path: string) => string;
  exists: (path: string) => boolean;
}

const defaultDeps: CollectDeps = {
  fetchFeed: (o) => fetchRss(o),
  // 1ª coleta da semana: `data/claude-semanal/{AAMMDD}/_internal/` ainda não existe.
  writeFile: (p, c) => {
    mkdirSync(dirname(p), { recursive: true });
    writeFileAtomic(p, c);
  },
  readFile: (p) => readFileSync(p, "utf8"),
  exists: existsSync,
};

export interface CollectOptions {
  rootDir: string;
  dataRoot: string;
  week: string;
  mergePath?: string;
  log: (msg: string) => void;
  now?: () => Date;
  deps?: Partial<CollectDeps>;
  /** Injetável nos testes; default lê `platform.config.json`. */
  config?: ClaudeSemanalConfig;
}

/** Lê o `--merge`: lista de candidatos (ou `{ candidates: [...] }`). */
function readMergeFile(path: string, deps: CollectDeps): RawCandidate[] {
  if (!deps.exists(path)) throw new ClaudeSemanalGuardError(`--merge: ${path} não existe.`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(deps.readFile(path));
  } catch (e) {
    throw new ClaudeSemanalGuardError(`--merge: ${path} não é JSON válido (${(e as Error).message}).`);
  }
  const list = Array.isArray(parsed) ? parsed : (parsed as { candidates?: unknown })?.candidates;
  if (!Array.isArray(list)) throw new ClaudeSemanalGuardError(`--merge: ${path} não traz uma lista de candidatos.`);
  return list as RawCandidate[];
}

/** Lê a coleta anterior da semana; null se ausente ou ilegível (com aviso). */
function readPrevious(path: string, deps: CollectDeps, log: (m: string) => void): CandidatesFile | null {
  if (!deps.exists(path)) return null;
  try {
    const p = JSON.parse(deps.readFile(path)) as CandidatesFile;
    if (!p || !Array.isArray(p.candidates)) throw new Error("sem lista de candidatos");
    return p;
  } catch (e) {
    log(`AVISO: ${path} ilegível (${(e as Error).message}).`);
    return null;
  }
}

export async function runClaudeSemanalCollect(options: CollectOptions): Promise<CandidatesFile> {
  const deps: CollectDeps = { ...defaultDeps, ...options.deps };
  const now = options.now ?? (() => new Date());
  const log = options.log;
  const config = options.config ?? loadClaudeSemanalConfig(options.rootDir).config;
  const dedup = loadClaudeSemanalSent(options.dataRoot, options.week);
  logClaudeSemanalDedupGaps(dedup, log);
  const week = resolveClaudeSemanalWeek(options.week, config.sendWeekday, dedup.sentWeeks, (w) =>
    readClaudeSemanalFeedsFetchedAt(options.dataRoot, w),
  );
  const banner = claudeSemanalWindowBanner(week);
  if (banner) log(`AVISO: ${banner}`);
  const paths = claudeSemanalPaths(options.dataRoot, week.week);

  const previous = readPrevious(paths.candidatesPath, deps, log);
  const raw: RawCandidate[] = [];
  let feedErrors: { source: string; error: string }[] = [];

  // Mesclados ANTES de tudo: na mesma URL vence o do merge (ex.: o post do
  // blog relido com o resumo que o feed não traz, #14854, ou o release do
  // Claude Code relido com os itens que o feed trunca).
  if (options.mergePath) raw.push(...readMergeFile(options.mergePath, deps));

  // A coleta anterior entra inteira (recoleta sem --merge não apaga as
  // páginas já mescladas). Num --merge sem coleta anterior legível, os feeds
  // são buscados de novo: nunca gravar só as páginas como coleta completa.
  if (previous) raw.push(...previous.candidates);
  const fetchFeeds = !options.mergePath || previous === null;
  // Instante de ANTES da leitura: item publicado durante a leitura fica dentro da próxima janela.
  const feedsFetchedAt = now().toISOString();
  if (options.mergePath && previous === null) {
    log("AVISO: --merge sem 01-candidates.json legível — buscando os feeds de novo antes de mesclar.");
  }

  if (fetchFeeds) {
    const days =
      Math.ceil((now().getTime() - Date.parse(week.windowStart)) / 86_400_000) + 1 + CLAUDE_SEMANAL_FEED_LOOKBACK_EXTRA_DAYS;
    for (const src of config.sources.filter((s) => s.kind === "rss")) {
      const res = await deps.fetchFeed({ url: src.url, sourceName: src.name, days, now: now() });
      if (res.error) {
        feedErrors.push({ source: src.name, error: res.error });
        log(`AVISO: feed "${src.name}" falhou (${res.error}) — a skill lê a página da fonte no lugar.`);
      } else {
        const gap = feedCoverageGap(res.articles, res.truncated_by_cap ?? 0, week.windowStart);
        if (gap) {
          feedErrors.push({ source: src.name, error: `cobertura incompleta: ${gap}` });
          log(`AVISO: feed "${src.name}": ${gap} — a skill lê ${src.coverage_page ?? src.url} para cobrir o resto.`);
        }
      }
      for (const a of res.articles) {
        raw.push({ ...a, source: src.name, ...(src.section_hint ? { section_hint: src.section_hint } : {}) });
      }
    }
  } else {
    // --merge sobre coleta legível: os erros de feed gravados continuam valendo.
    feedErrors = previous?.feed_errors ?? [];
  }

  const sel = selectWeekCandidates(raw, week, dedup.sent);
  // #14855: o volume conta só o que o writer pode exibir (semana de sábado a
  // sexta), não os candidatos da sobreposição de 48h da janela de coleta.
  const displayWeekCount = candidatesInDisplayWeek(sel.candidates, week).length;
  const volume = evaluateClaudeSemanalVolume(displayWeekCount, config.minItems, config.maxItems);
  const failed = new Set(feedErrors.map((f) => f.source));

  const out: CandidatesFile = {
    week: week.week,
    window: {
      start: week.windowStart,
      end: week.windowEnd,
      firstDay: week.firstDay,
      lastDay: week.lastDay,
      displayFirstDay: week.displayFirstDay,
      displayFrom: week.displayFrom,
      anchor: week.windowAnchor,
      lastSentWeek: week.lastSentWeek,
      previousWeekSent: week.previousWeekSent,
    },
    collectedAt: now().toISOString(),
    feedsFetchedAt: fetchFeeds ? feedsFetchedAt : (previous?.feedsFetchedAt ?? null),
    candidates: sel.candidates,
    // Sai do MESMO feed_errors gravado: o que falhou (ou não cobre a janela)
    // tem a página de cobertura lida pela skill.
    pages_to_fetch: config.sources
      .filter((s) => s.kind === "page" || failed.has(s.name))
      .map((s) => ({
        name: s.name,
        url: s.kind === "rss" ? (s.coverage_page ?? s.url) : s.url,
        ...(s.section_hint ? { section_hint: s.section_hint } : {}),
      })),
    summaries_to_fetch: candidatesNeedingSummary(sel.candidates),
    feed_errors: feedErrors,
    already_sent: sel.alreadySent,
    rejected: sel.rejected,
    changelog_to_resolve: changelogCandidatesToResolve(sel.candidates),
    out_of_window_count: sel.outOfWindow.length,
    display_week_count: displayWeekCount,
    volume,
    banner,
  };
  deps.writeFile(paths.candidatesPath, JSON.stringify(out, null, 2) + "\n");
  log(
    `semana ${week.week} (janela ${week.firstDay} a ${week.lastDay}): ${sel.candidates.length} candidato(s) ` +
      `(${displayWeekCount} na semana exibida ${week.displayFirstDay} a ${week.lastDay}), ` +
      `${sel.alreadySent.length} já enviado(s), ${sel.rejected.length} rejeitado(s), ${sel.outOfWindow.length} fora da janela. ` +
      `Gravado em ${paths.candidatesPath}.`,
  );
  if (out.summaries_to_fetch.length > 0) {
    log(
      `${out.summaries_to_fetch.length} candidato(s) com resumo vazio ou curto (summaries_to_fetch): ` +
        `a skill lê cada página e remescla com --merge na mesma URL (#14854).`,
    );
  }
  if (out.changelog_to_resolve.length > 0) {
    log(
      `${out.changelog_to_resolve.length} candidato(s) com link de changelog/release notes (changelog_to_resolve): ` +
        "a skill acha a página própria de cada novidade e mescla com essa URL; o changelog nunca é o link do item (#14845).",
    );
  }
  if (volume.kind === "abaixo") log(`volume: ${volume.instrucao}`);
  return out;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const log = (msg: string) => process.stderr.write(`${LOG_PREFIX} ${msg}\n`);
  try {
    const { config } = loadClaudeSemanalConfig(ROOT);
    const explicit = getStringArg(argv, "week");
    const week = explicit ?? defaultClaudeSemanalWeek(new Date(), config.sendWeekday);
    if (hasFlag(argv, "resolve-week")) {
      console.log(JSON.stringify({ week, assumed: !explicit }));
      return;
    }
    if (!explicit) log(`Data não informada — assumindo ${week} (próximo dia de envio). Passe --week AAMMDD para outra semana.`);
    const res = await runClaudeSemanalCollect({
      rootDir: ROOT,
      dataRoot: resolve(getStringArg(argv, "data-root") ?? ROOT),
      week,
      mergePath: getStringArg(argv, "merge") ?? undefined,
      log,
      config,
    });
    console.log(
      JSON.stringify({
        week: res.week,
        window: res.window,
        banner: res.banner,
        candidates: res.candidates.length,
        volume: res.volume,
        feed_errors: res.feed_errors,
        pages_to_fetch: res.pages_to_fetch,
        summaries_to_fetch: res.summaries_to_fetch,
        changelog_to_resolve: res.changelog_to_resolve,
        display_week_count: res.display_week_count,
      }),
    );
  } catch (e) {
    log((e as Error).message);
    process.exit(e instanceof ClaudeSemanalGuardError ? 2 : 1);
  }
}

if (isMainModule(import.meta.url)) {
  main();
}
