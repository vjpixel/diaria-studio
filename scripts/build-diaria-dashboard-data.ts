#!/usr/bin/env npx tsx
/**
 * build-diaria-dashboard-data.ts (#2132)
 *
 * Agrega as fontes de dados locais em um JSON unico e (opcionalmente)
 * faz push pro KV do Worker `diaria-dashboard`.
 *
 * Modos:
 *   --dry-run  (default seguro): le data/, agrega, escreve data/diaria-dashboard.json
 *              localmente. Nao toca o KV.
 *   --push     agrega + faz push pro KV. Requer CLOUDFLARE_ACCOUNT_ID +
 *              CLOUDFLARE_WORKERS_TOKEN no env e DASHBOARD_KV_NAMESPACE_ID
 *              configurado (env ou --kv-namespace-id flag).
 *
 * Fontes agregadas:
 *   1. Saude das fontes:  data/source-health.json + data/sources/*.jsonl
 *   2. CTR por categoria: data/link-ctr-table.csv
 *   3. Overnight:         data/overnight/{AAMMDD}/plan.json
 *
 * Fontes (requer pre-build externo):
 *   4. É IA? / poll   -- data/poll-eia-summary.json gerado por build-poll-eia-data.ts --push (#2475)
 *                        Lê endpoints públicos do workers/poll (abordagem push/agregador).
 *
 * Fontes stub (placeholder -- dados nao disponiveis localmente):
 *   5. Scorer x CTR   -- data/scorer-ctr-history.jsonl (issue #1619, deferido)
 *   6. Assinantes     -- Beehiiv API live (futuro; #6051 -- nenhum call site real
 *                        existe ainda, so este comentario. Quando implementar,
 *                        ler do Kit -- backend real de assinatura migrou pro
 *                        Kit no #6339 e a Beehiiv e so arquivo desde o #11225)
 *
 * Uso:
 *   npx tsx scripts/build-diaria-dashboard-data.ts [--dry-run] [--push] [--kv-namespace-id ID]
 *
 * Output (dry-run): data/diaria-dashboard.json
 * Output (push):    data/diaria-dashboard.json + KV key "dashboard"
 */

import { descontarCsv } from "./lib/desconto-cliques-automaticos.ts";
import { loadProjectEnv } from "./lib/env-loader.ts";
loadProjectEnv();

import {
  existsSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
} from "node:fs";
import { resolve, join, dirname } from "node:path";
import https from "node:https";
import { parseArgs as parseCliArgs, hasFlag, isMainModule, refuseDryRun } from "./lib/cli-args.ts";
import {
  loadHealth,
  computeFailureStreak,
  slugify,
} from "./lib/source-runs.ts";
import type { SourceEntry } from "./lib/source-runs.ts";
import { canonicalize } from "./lib/url-utils.ts";
import { URL_WITH_BALANCED_PARENS_RE_PART } from "./lib/lint-checks/section-item-format.ts";
import { isAprofundeAnchor } from "./lib/ctr-utils.ts";
import type { EnrichmentState } from "./lib/shared/enrichment-state.ts"; // #5153
import { ALL_SECTION_NAMES_PATTERN } from "./lib/section-naming.ts";
import { enumerateEditionDirs } from "./lib/find-current-edition.ts"; // #2463/#3025: layout flat+nested
import { buildTimelineRows } from "./render-overnight-timeline.ts";
import { EPIC_DEFERRED_STATUS } from "./overnight-statusline.ts"; // #3072 (review do #3071)
import { normalizeIssues } from "./lib/plan-issues-normalize.ts"; // #4860: plan.issues também pode ser dict (develop)
import { ehNossoVideo, idsDosNossosVideos } from "./lib/link-ctr-nosso-video.ts"; // #17496
import type {
  DashboardData,
  SourceHealthEntry,
  CtrSummary,
  CtrByCategoryRow,
  OvernightRun,
  StubSection,
  UseMelhorSummary,
  UseMelhorEditionEntry,
  PollEiaSummary,
  TopClickedRecentSummary,
  TopClickedRecentItem,
  AudienceSummary,
  AudienceCtrCategoryRow,
  AudienceSurveyItem,
} from "./lib/shared/diaria-dashboard-types.ts";

// ─── Paths ────────────────────────────────────────────────────────────────────

const ROOT = resolve(process.cwd());
const DATA_DIR = join(ROOT, "data");
const OUT_PATH = join(DATA_DIR, "diaria-dashboard.json");

const SCHEMA_VERSION = 1;

// ─── Stubs ────────────────────────────────────────────────────────────────────

const STUBS: StubSection[] = [
  {
    id: "scorer_vs_ctr",
    description: "Correlaçao entre score do scorer e CTR real -- mostraria se o scorer preve bem o engajamento.",
    tracking_issue: "#1619 (deferido)",
  },
  {
    id: "subscriber_growth",
    description: "Crescimento e engajamento de assinantes Beehiiv (taxa, churn, cohort).",
    tracking_issue: "futuro -- requer API Beehiiv live",
  },
];

// ─── Fonte 1: Saude das fontes ────────────────────────────────────────────────

function buildSourceHealth(): DashboardData["source_health"] {
  const healthPath = join(DATA_DIR, "source-health.json");
  const health = loadHealth(healthPath); // gracioso se nao existir

  const entries: SourceHealthEntry[] = [];

  for (const [sourceName, entry] of Object.entries(health.sources)) {
    const e = entry as SourceEntry;
    const { consecutive_failures } = computeFailureStreak(e);
    const success_rate_pct = e.attempts > 0 ? (e.successes / e.attempts) * 100 : 0;

    let status: "verde" | "amarelo" | "vermelho";
    if (success_rate_pct >= 80 && consecutive_failures === 0) {
      status = "verde";
    // Finding #3: OR → AND — fonte com 10+ falhas consecutivas não deve ser "amarelo"
    // apenas por ter taxa histórica >= 50%. Ambas as condições devem ser atendidas.
    } else if (success_rate_pct >= 50 && consecutive_failures <= 2) {
      status = "amarelo";
    } else {
      status = "vermelho";
    }

    entries.push({
      name: sourceName,
      slug: slugify(sourceName),
      attempts: e.attempts,
      successes: e.successes,
      failures: e.failures,
      timeouts: e.timeouts,
      success_rate_pct,
      consecutive_failures,
      last_success_iso: e.last_success_iso,
      last_failure_iso: e.last_failure_iso,
      last_duration_ms: e.last_duration_ms,
      status,
    });
  }

  const verde = entries.filter((e) => e.status === "verde").length;
  const amarelo = entries.filter((e) => e.status === "amarelo").length;
  const vermelho = entries.filter((e) => e.status === "vermelho").length;

  return {
    entries,
    total: entries.length,
    verde,
    amarelo,
    vermelho,
    generated_at: new Date().toISOString(),
  };
}

// ─── Highlight title resolver (#2556) ────────────────────────────────────────

/** Interface local para um destaque em 01-approved.json */
interface ApprovedHighlight {
  url?: string;
  title?: string;
  titles?: string[];
  article?: { url?: string; title?: string };
  [key: string]: unknown;
}

/**
 * Constrói um índice de título por URL canonicalizada a partir dos highlights de
 * todas as edições, para resolver o título do destaque quando o anchor = "Aprofunde".
 *
 * Join: base_url (CTR CSV) → url/article.url (approved.json highlights).
 * Lossy ~22% esperado (URL de pesquisa ≠ URL publicada).
 *
 * @param editionsDir  caminho para data/editions/
 */
export function buildHighlightTitleIndex(
  editionsDir: string = join(DATA_DIR, "editions"),
): Map<string, string> {
  const index = new Map<string, string>();
  if (!existsSync(editionsDir)) return index;

  // #2463/#3025: enumera AMBOS os layouts (flat legado + nested novo).
  const editionDirsByAammdd = enumerateEditionDirs(editionsDir);
  const dirs = [...editionDirsByAammdd.keys()];

  for (const edition of dirs) {
    const approvedPath = join(editionDirsByAammdd.get(edition)!, "_internal", "01-approved.json");
    if (!existsSync(approvedPath)) continue;

    let approved: { highlights?: ApprovedHighlight[] };
    try {
      approved = JSON.parse(readFileSync(approvedPath, "utf8")) as typeof approved;
    } catch {
      continue;
    }

    const highlights = approved.highlights ?? [];
    for (const h of highlights) {
      // Resolve a URL do destaque (pode estar em url ou article.url)
      const url = (h.url ?? h.article?.url ?? "").trim();
      if (!url) continue;

      // Resolve o título (pode estar em title ou no primeiro de titles[])
      const titleRaw = h.title ?? (Array.isArray(h.titles) ? h.titles[0] : undefined) ?? h.article?.title ?? "";
      const title = (titleRaw as string).trim();
      if (!title) continue;

      const key = canonicalize(url);
      if (!index.has(key)) {
        index.set(key, title);
      }
    }
  }

  return index;
}

// ─── Fonte 2: CTR por categoria ───────────────────────────────────────────────

interface CsvRow {
  date: string;
  post_title: string;
  section_title: string;
  anchor: string;
  base_url: string;
  domain: string;
  unique_opens: string;
  verified_clicks: string;
  unique_verified_clicks: string;
  ctr_pct: string;
  category: string;
  origin: string;
  // #4836 item 3, propagado aqui em #5153: 'never_enriched' sinaliza que
  // verified_clicks/unique_verified_clicks/ctr_pct desta linha são dado
  // AUSENTE (post fora da janela de 7 dias), não um zero medido. Coluna
  // pode estar ausente em CSVs gerados antes do #4836 — `row.enrichment_state`
  // vem `undefined` nesse caso, tratado como "não never_enriched" (comportamento
  // IDÊNTICO ao pré-#5153 pra CSVs antigos — achado comment-analyzer, review
  // do #5153: isto NÃO é o mesmo default de `resolveEnrichmentState`, que
  // resolveria ambiguidade pro lado OPOSTO — aqui não há como recuperar
  // `clicksLength` a partir de uma row de CSV já agregada, então a única
  // opção sã é preservar o comportamento antigo em vez de inventar um). Tipado com o
  // union compartilhado, não `string` solto — um valor gravado errado por um
  // writer futuro do CSV vira erro de compilação aqui, não um `=== "never_
  // enrichd"` que falha em silêncio (achado do type-design-analyzer, review
  // do #5153).
  enrichment_state?: EnrichmentState;
}

/**
 * Parser CSV minimalista (sem dependencia de papaparse em runtime do script).
 * Suporta aspas duplas como escape. Suficiente para o link-ctr-table.csv.
 * Finding #11: exported so tests import this instead of copy-pasting (avoids silent drift).
 */
export function parseCsvLine(line: string): string[] {
  const result: string[] = [];
  let current = "";
  let inQuote = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuote && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuote = !inQuote;
      }
    } else if (ch === "," && !inQuote) {
      result.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  result.push(current);
  return result;
}

/**
 * #5153: agrega `top_categories` a partir das rows já parseadas do CSV —
 * extraído de `buildCtrSummary` pra ser testável sem tocar disco (mesmo
 * padrão de `parseCsvLine`, exportado "pra que testes importem em vez de
 * copiar e colar").
 *
 * **Exclui rows `enrichment_state: never_enriched`** da agregação (clicks E
 * ctr) — post fora da janela de 7 dias tem `unique_verified_clicks="0"` e
 * `ctr_pct=""` no CSV (`build-link-ctr.ts`), mas isso é dado AUSENTE, não
 * zero medido. Sem este filtro, `total_clicks`/`avg_ctr_pct` por categoria
 * ficavam artificialmente puxados pra baixo por edições recentes ainda não
 * enriquecidas — o mesmo `build-link-ctr.ts` já exclui `never_enriched` do
 * seu próprio resumo por categoria (`--full`, console); este consumidor
 * (dashboard) lia o CSV cru e não herdava essa exclusão.
 */
export function buildTopCategoriesFromRows(rows: CsvRow[]): CtrByCategoryRow[] {
  const catMap = new Map<string, { count: number; clicks: number; ctrs: number[] }>();
  const nossosVideos = idsDosNossosVideos(rows); // #17496
  for (const r of rows) {
    if (r.enrichment_state === "never_enriched") continue; // #5153
    if (ehNossoVideo(r.base_url, nossosVideos)) continue; // #17496
    const cat = r.category || "Outro";
    const clicks = parseInt(r.unique_verified_clicks, 10) || 0;
    const ctr = parseFloat(r.ctr_pct) || 0;
    const existing = catMap.get(cat) ?? { count: 0, clicks: 0, ctrs: [] };
    existing.count++;
    existing.clicks += clicks;
    existing.ctrs.push(ctr);
    catMap.set(cat, existing);
  }

  return [...catMap.entries()]
    .map(([category, v]) => ({
      category,
      link_count: v.count,
      total_clicks: v.clicks,
      avg_ctr_pct: v.ctrs.length > 0 ? v.ctrs.reduce((a, b) => a + b, 0) / v.ctrs.length : 0,
      max_ctr_pct: v.ctrs.length > 0 ? Math.max(...v.ctrs) : 0,
    }))
    .sort((a, b) => b.avg_ctr_pct - a.avg_ctr_pct);
}

function buildCtrSummary(
  // #2556: índice de título por URL canônica (highlight title resolver)
  highlightTitleIndex: Map<string, string> = new Map(),
): CtrSummary | null {
  const csvPath = join(DATA_DIR, "link-ctr-table.csv");
  if (!existsSync(csvPath)) return null;

  let raw: string;
  try {
    raw = descontarCsv(readFileSync(csvPath, "utf8"), { dataDir: dirname(csvPath), rotulo: "painel: resumo de CTR" });
  } catch {
    return null;
  }

  // Finding #6: normalize CRLF (Windows line endings) so last column is clean
  const lines = raw.split(/\r?\n/).filter(Boolean);
  if (lines.length < 2) return null;

  const header = parseCsvLine(lines[0]);
  const rows: CsvRow[] = [];

  for (const line of lines.slice(1)) {
    try {
      const cols = parseCsvLine(line);
      if (cols.length < header.length) continue;
      const row: Record<string, string> = {};
      for (let i = 0; i < header.length; i++) {
        row[header[i]] = cols[i] ?? "";
      }
      rows.push(row as unknown as CsvRow);
    } catch {
      // linha malformada -- skip
    }
  }

  if (rows.length === 0) return null;

  const editions = new Set(rows.map((r) => r.date)).size;

  const top_categories = buildTopCategoriesFromRows(rows);

  // Top 10 links por CTR
  const top_links = [...rows]
    .filter((r) => parseFloat(r.ctr_pct) > 0)
    .sort((a, b) => parseFloat(b.ctr_pct) - parseFloat(a.ctr_pct))
    .slice(0, 10)
    .map((r) => {
      // #2556: resolver título do destaque quando anchor = "Aprofunde"
      let highlight_title: string | null = null;
      if (isAprofundeAnchor(r.anchor)) {
        const key = canonicalize(r.base_url);
        highlight_title = highlightTitleIndex.get(key) ?? null;
      }
      return {
        date: r.date,
        post_title: r.post_title,
        anchor: r.anchor,
        highlight_title,
        base_url: r.base_url,
        category: r.category || "Outro",
        ctr_pct: parseFloat(r.ctr_pct) || 0,
        unique_verified_clicks: parseInt(r.unique_verified_clicks, 10) || 0,
      };
    });

  return {
    total_editions: editions,
    total_links: rows.length,
    top_categories,
    top_links,
  };
}

// ─── Fonte 3: Timeline overnight ──────────────────────────────────────────────

interface PlanJsonIssue {
  number: number;
  priority?: string;
  status?: string;
  batch?: string | null;
  pr?: number | null;
  timeline?: Record<string, string | undefined>;
}

interface PlanJson {
  started_at?: string;
  /**
   * Aceita os dois shapes observados na prática (#4817/#4860): array
   * (overnight) ou dict chaveado por número da issue (develop). Ler via
   * `normalizeIssues`, nunca `plan.issues` diretamente.
   */
  issues?: PlanJsonIssue[] | Record<string, Partial<PlanJsonIssue>>;
  [key: string]: unknown;
}

/**
 * Classifica 1 issue do overnight num bucket de resumo do dashboard.
 * Extraído em função pura testável isoladamente (#3072, review do #3071) —
 * evita duplicar a lógica de bucket num teste que reimplementa o loop.
 */
export function bucketOvernightIssue(
  issue: { status?: string; timeline?: Record<string, string | undefined> },
): "merged" | "draft" | "pulada" | "in_progress" {
  // #12170: exclusão pré-despacho é terminal mesmo sem timeline.
  if (issue.status === "fora-da-rodada-por-track") return "pulada";
  const tl = issue.timeline;
  // Finding #7: issues without timeline key had no bucket but were counted in total.
  // Treat missing/empty timeline as in_progress (dispatch not yet recorded) —
  // EXCETO status "elegivel_especial" (EPIC_DEFERRED_STATUS, #3072 review do
  // #3071): nunca chega a ter timeline preenchido (nunca foi de fato
  // despachado) mas não é trabalho pendente real. Sem esse check, o
  // dashboard (fonte "autoritativa" pra decisões, ver CLAUDE.md) contava a
  // rodada como tendo unidade em progresso pra sempre, contradizendo a
  // statusLine (que já trata esse status como terminal). Bucket mais
  // próximo semanticamente é "pulada" (não requer mais ação do editor).
  //
  // EXCETO também status "pulada" literal (achado 260716, dashboard local
  // mostrava a rodada 260706 com "2 em andamento" que já estavam resolvidos):
  // issue bloqueada externamente (ex: #2723, #2483) reavaliada em rodadas
  // subsequentes recebe status "pulada" de novo a cada noite, mas o
  // coordenador nem sempre regrava o timestamp `timeline.pulada` numa
  // reavaliação (só na 1ª vez que a decisão foi tomada). "Pulada" é uma
  // decisão atômica — ao contrário de "mergeada" (processo de várias etapas:
  // PR → CI → merge, que pode genuinamente ficar interrompido no meio),
  // não existe estado "pulada pela metade" que essa exceção mascararia.
  //
  // Restrito a ESSES DOIS status específicos, não ao `isTerminalForBar`
  // genérico (que também casa `mergeada`/`draft-ci-vermelho`): pra qualquer
  // OUTRO status terminal, timeline vazio ainda indica uma rodada
  // interrompida/legada de verdade — tratar esses como "pulada" mascararia
  // um dado real de rodada incompleta.
  if (!tl || Object.keys(tl).length === 0) {
    if (issue.status === EPIC_DEFERRED_STATUS || issue.status === "pulada") return "pulada";
    return "in_progress";
  }
  if (tl.merged) return "merged";
  if (tl.draft) return "draft";
  if (tl.pulada) return "pulada";
  if (tl.dispatch) return "in_progress";
  return "in_progress"; // has timeline keys but none of the known terminal ones
}

function buildOvernightSummary(): DashboardData["overnight"] {
  const overnightDir = join(DATA_DIR, "overnight");
  if (!existsSync(overnightDir)) {
    return { runs: [], total_runs: 0 };
  }

  let dirs: string[];
  try {
    dirs = readdirSync(overnightDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return { runs: [], total_runs: 0 };
  }

  const runs: OvernightRun[] = [];

  for (const edition of dirs) {
    const planPath = join(overnightDir, edition, "plan.json");
    if (!existsSync(planPath)) continue;

    let plan: PlanJson;
    try {
      plan = JSON.parse(readFileSync(planPath, "utf8")) as PlanJson;
    } catch {
      // JSON malformado -- skip gracioso
      continue;
    }

    const issues = normalizeIssues(plan);
    let merged = 0;
    let draft = 0;
    let pulada = 0;
    let in_progress = 0;

    for (const issue of issues) {
      const bucket = bucketOvernightIssue(issue);
      if (bucket === "merged") merged++;
      else if (bucket === "draft") draft++;
      else if (bucket === "pulada") pulada++;
      else in_progress++;
    }

    // Duraçao total: started_at → ultimo timestamp de fim
    let duration_ms: number | null = null;
    const rodadaStart = plan.started_at ? new Date(plan.started_at) : null;
    if (rodadaStart && !isNaN(rodadaStart.getTime())) {
      let latestEndMs = 0;
      for (const issue of issues) {
        const tl = issue.timeline ?? {};
        const endStr = tl.merged ?? tl.draft ?? tl.pulada;
        if (!endStr) continue;
        const d = new Date(endStr);
        if (!isNaN(d.getTime()) && d.getTime() > latestEndMs) {
          latestEndMs = d.getTime();
        }
      }
      if (latestEndMs > 0) {
        duration_ms = latestEndMs - rodadaStart.getTime();
      }
    }

    // Unidade mais lenta via buildTimelineRows (reutiliza logica existente)
    let slowest_unit: OvernightRun["slowest_unit"] = null;
    try {
      const tlRows = buildTimelineRows(plan as Parameters<typeof buildTimelineRows>[0]);
      let maxMs = 0;
      for (const row of tlRows) {
        if (row.durationMs !== null && row.durationMs > maxMs) {
          maxMs = row.durationMs;
          slowest_unit = { label: row.unidade, duration_ms: row.durationMs };
        }
      }
    } catch {
      // buildTimelineRows falhou -- skip slowest_unit
    }

    runs.push({
      edition,
      started_at: plan.started_at ?? null,
      total_issues: issues.length,
      merged,
      draft,
      pulada,
      in_progress,
      duration_ms,
      slowest_unit,
    });
  }

  return { runs, total_runs: runs.length };
}

// ─── Fonte 4: Use Melhor por edição ──────────────────────────────────────────

/** Interface local para o bucket use_melhor em 01-approved.json */
interface ApprovedUseMelhorItem {
  url?: string;
  title?: string;
  [key: string]: unknown;
}

/**
 * Constrói um índice de cliques por URL canônica a partir do CSV.
 * A URL do CSV é a base_url publicada; a URL do approved.json é a de pesquisa —
 * o join é intencalmente lossy (~22%). Surfaçamos a cobertura, não a silenciamos.
 *
 * #2511 self-review (Angle Simplification): chaves já vêm normalizadas via
 * normalizeUrlForJoin (canonicalize) no insert — elimina o segundo Map que o
 * caller construía. O caller usa a mesma normalização no lado do approved.json.
 */
function buildCtrIndexByUrl(csvPath: string): Map<string, { ctr_pct: number; unique_verified_clicks: number }> {
  const index = new Map<string, { ctr_pct: number; unique_verified_clicks: number }>();
  if (!existsSync(csvPath)) return index;
  let raw: string;
  try {
    raw = descontarCsv(readFileSync(csvPath, "utf8"), { dataDir: dirname(csvPath), rotulo: "painel: Use Melhor" });
  } catch {
    return index;
  }
  const lines = raw.split(/\r?\n/).filter(Boolean);
  if (lines.length < 2) return index;
  const header = parseCsvLine(lines[0]);
  const baseUrlIdx = header.indexOf("base_url");
  const ctrIdx = header.indexOf("ctr_pct");
  const clicksIdx = header.indexOf("unique_verified_clicks");
  const catIdx = header.indexOf("category");
  // #2603: section_title é o sinal primário para identificar linhas de Use Melhor.
  // A coluna `category` vem de categorize() que NUNCA retorna "Use Melhor" — a seção
  // tem categoria editorial (Treinamento, Ferramenta, etc.), não o bucket. O sinal
  // correto é o heading da seção na newsletter ("🛠️ USE MELHOR"). Aceitar também
  // category === "Use Melhor" como fallback forward-compat.
  //
  // #3037: o match era EXATO (`/^use melhor$/i`), mas o header real emitido por
  // `renderUseMelhorSection` (stitch-newsletter.ts) é `**🛠️ USE MELHOR**` — o emoji
  // prefixado faz o `<b>` extraído em build-link-ctr.ts carregar "🛠️ USE MELHOR" no
  // section_title, que NUNCA bate no anchor `^...$`. Resultado: buildCtrIndexByUrl
  // nunca indexava NENHUMA linha de Use Melhor (o índice ficava sempre vazio), e o
  // join em buildUseMelhorSummary caía pra 0% de cobertura sempre — não só nos casos
  // de CSV desatualizado. Trocado pra "contains" (como extractPublishedUseMelhorUrls
  // já fazia pro lado do 02-reviewed.md), com a mesma exclusão de "USE MELHOR DO MÊS"
  // (heading da edição mensal, não deve contar como Use Melhor diário).
  const sectionTitleIdx = header.indexOf("section_title");
  if (baseUrlIdx < 0 || ctrIdx < 0 || clicksIdx < 0) return index;
  const USE_MELHOR_SECTION_RE = /use melhor(?! do m)/i;

  for (const line of lines.slice(1)) {
    try {
      const cols = parseCsvLine(line);
      // Identifica linhas de Use Melhor por section_title (primário) ou category (fallback).
      const sectionTitle = sectionTitleIdx >= 0 ? (cols[sectionTitleIdx] ?? "").trim() : "";
      const cat = catIdx >= 0 ? (cols[catIdx] ?? "").trim() : "";
      const isUseMelhor = USE_MELHOR_SECTION_RE.test(sectionTitle) || cat === "Use Melhor";
      if (!isUseMelhor) continue;
      const url = (cols[baseUrlIdx] ?? "").trim();
      if (!url) continue;
      // #2511 self-review (Angles A+D): célula ctr_pct em branco NÃO é 0% medido — é
      // dado ausente. parseFloat("") → NaN; tratar como skip (não inflar coverage com
      // 0.00% falso). Linha sem CTR válido não entra no índice (vira unmatched no join).
      const ctrRaw = (cols[ctrIdx] ?? "").trim();
      const ctr = parseFloat(ctrRaw);
      if (!Number.isFinite(ctr)) continue;
      const clicks = parseInt(cols[clicksIdx] ?? "0", 10) || 0;
      // Keep the highest CTR if the same URL appears multiple times.
      // Chave canônica (normalizeUrlForJoin) — o caller usa a mesma no lado approved.json.
      const key = normalizeUrlForJoin(url);
      const existing = index.get(key);
      if (!existing || ctr > existing.ctr_pct) {
        index.set(key, { ctr_pct: ctr, unique_verified_clicks: clicks });
      }
    } catch {
      // skip malformed line
    }
  }
  return index;
}

/**
 * Normaliza URL para o join CTR↔use_melhor.
 *
 * #2511 self-review (Angle Reuse + Angle E): reusa o `canonicalize` central de
 * lib/url-utils.ts (#523) em vez de reimplementar. Vantagem sobre a versão
 * anterior: também remove tracking params (utm_*, ref) e normaliza arxiv — o que
 * reduz mismatches no join lossy (a URL de pesquisa pode trazer UTM que a publicada
 * não tem). Mantém o nome `normalizeUrlForJoin` por clareza no call site.
 */
export function normalizeUrlForJoin(url: string): string {
  return canonicalize(url);
}

/**
 * Extrai URLs presentes na seção Use Melhor de 02-reviewed.md (fonte publicada).
 * Retorna null quando o arquivo não existe (edição sem Stage 2 completo → usar
 * 01-approved.json sem filtro de gate como antes).
 * #2603: itens removidos no gate do Stage 2 não devem aparecer no dashboard.
 */
export function extractPublishedUseMelhorUrls(reviewedMdPath: string): Set<string> | null {
  if (!existsSync(reviewedMdPath)) return null;
  let raw: string;
  try {
    raw = readFileSync(reviewedMdPath, "utf8");
  } catch {
    return null;
  }
  // Normaliza CRLF para LF (Windows pode gravar 02-reviewed.md com CRLF)
  const content = raw.replace(/\r\n/g, "\n");
  // Encontra seção USE MELHOR (pode ter prefixo emoji como "🛠️ USE MELHOR" ou "**USE MELHOR**")
  // Exclui "USE MELHOR DO MÊS" (heading de edição mensal).
  // Delimita até a próxima linha de separação de seção: "---", heading "#", ou cabeçalho
  // de seção "**emoji NOME**" (distinguido de item "**[Título](URL)**" por não ter "[" após "**").
  // O regex anterior usava (?![*#]) como boundary de linha — mas itens Use Melhor começam
  // com "**[..." (bold + link), então a seção era capturada vazia. (#2627)
  const headerMatch = /(?:^|\n)[^\n]*USE MELHOR(?! DO M)[^\n]*/i.exec(content);
  if (!headerMatch) return null;
  const afterHeader = content.slice(headerMatch.index + headerMatch[0].length);
  // Próximo boundary: --- separator, # heading, ou ** seção (não item link)
  // Require ** section headers to close with ** on the same line (no intervening newline),
  // so that inline bold like "**Importante:** note" doesn't terminate the section early.
  // Section headers: **🛠️ USE MELHOR**  → closes with ** before EOL.
  // Item format:     **[Título](URL)**   → excluded by (?!\[).
  // Inline bold:     **Importante:** ... → ** closes mid-line, trailing text ≠ \s*(EOL).
  // #2634: further require that ** bold lines contain a KNOWN section-name keyword to avoid
  // cutting the section early when the editor writes a bold-only tool name (**Ferramenta X**)
  // followed by its URL on the next line — a valid but non-canonical item format.
  // #2707: the section-name alternatives (LANÇAMENTOS/RADAR/USE MELHOR/VÍDEOS/PESQUISAS/
  // OUTRAS NOTÍCIAS) reuse the canonical `ALL_SECTION_NAMES_PATTERN` from section-naming.ts
  // instead of a hand-duplicated list that had already drifted (missing the `S?`/`\s+` leniency
  // section-naming.ts consolidated in #1737). `NOT[ÍI]CIA` (bare, without the "OUTRAS" prefix
  // section-naming.ts requires) is kept as an extra literal — it's a defensive catch-all for a
  // plain "NOTÍCIAS" header some old edições used, not a name in the SECTIONS registry, so it
  // can't be folded into ALL_SECTION_NAMES_PATTERN without narrowing behavior (regression risk
  // for the #2627 boundary test). DESTAQUE/ERRO INTENCIONAL/SORTEIO aren't secondary sections
  // either — they stay as literals for the same reason.
  const SECTION_END_KEYWORDS = `DESTAQUE\\s+\\d|${ALL_SECTION_NAMES_PATTERN}|NOT[ÍI]CIA|ERRO INTENCIONAL|SORTEIO`;
  const sectionEndMatch = new RegExp(
    `\\n(?:---|#|\\*\\*(?!\\[)[^\\n]*(?:${SECTION_END_KEYWORDS})[^\\n]*\\*\\*\\s*(?=\\n|$))`,
    "i",
  ).exec(afterHeader);
  const sectionText = sectionEndMatch ? afterHeader.slice(0, sectionEndMatch.index) : afterHeader;
  // Extrai todas as URLs do texto da seção, tolerando parênteses balanceados (#2596).
  // Retorna Set vazio (não null) quando seção existe mas editor removeu todos os itens —
  // null é reservado para "arquivo não encontrado" (edição sem Stage 2 completo).
  const urls = new Set<string>();
  const urlRe = new RegExp(URL_WITH_BALANCED_PARENS_RE_PART, "g");
  let m: RegExpExecArray | null;
  while ((m = urlRe.exec(sectionText)) !== null) {
    urls.add(normalizeUrlForJoin(m[0]));
  }
  return urls;
}

/**
 * buildUseMelhorSummary (#2474, publicado corrigido #2603)
 *
 * Varre data/editions/{AAMMDD}/_internal/01-approved.json, extrai o bucket use_melhor,
 * e faz join com o CTR CSV por URL. Quando 02-reviewed.md existe, filtra para mostrar
 * apenas itens que foram efetivamente publicados (itens dropados no gate são excluídos).
 * O join e intencalmente lossy — a URL de pesquisa (approved.json) difere da URL
 * publicada (CTR CSV); surfaçamos a cobertura via coverage em vez de silenciar o gap.
 */
export function buildUseMelhorSummary(
  // #2511 self-review (Angle Altitude): params opcionais p/ isolar testes do DATA_DIR
  // real (junction do Google Drive). Default = produção. Testes injetam dir/csv temporário.
  editionsDir: string = join(DATA_DIR, "editions"),
  csvPath: string = join(DATA_DIR, "link-ctr-table.csv"),
): UseMelhorSummary | null {
  if (!existsSync(editionsDir)) return null;

  // Build CTR index já normalizado por URL (canonicalize aplicado no insert).
  const ctrByNormalized = buildCtrIndexByUrl(csvPath);

  // #2463/#3025: enumera AMBOS os layouts (flat legado + nested novo).
  const editionDirsByAammdd = enumerateEditionDirs(editionsDir);
  const dirs = [...editionDirsByAammdd.keys()].sort();

  const editionEntries: UseMelhorEditionEntry[] = [];
  let totalMatched = 0;
  let totalUnmatched = 0;
  const allTopItems: Array<{ edition: string; url: string; title: string; ctr_pct: number; unique_verified_clicks: number }> = [];

  for (const edition of dirs) {
    const editionDir = editionDirsByAammdd.get(edition)!;
    const approvedPath = join(editionDir, "_internal", "01-approved.json");
    if (!existsSync(approvedPath)) continue;

    let approved: { use_melhor?: ApprovedUseMelhorItem[] };
    try {
      approved = JSON.parse(readFileSync(approvedPath, "utf8")) as typeof approved;
    } catch {
      continue;
    }

    // #2603: usar 02-reviewed.md como filtro de itens publicados (pós-gate).
    // Se o arquivo existe, itens não presentes nele foram dropados no gate e não devem
    // aparecer no dashboard. Se não existe (Stage 2 não rodou), usar todos de 01-approved.json.
    const reviewedMdPath = join(editionDir, "02-reviewed.md");
    const publishedUrls = extractPublishedUseMelhorUrls(reviewedMdPath);

    const allItems = approved.use_melhor ?? [];
    const items = publishedUrls !== null
      ? allItems.filter((item) => {
          const normUrl = normalizeUrlForJoin((item.url ?? "").trim());
          return publishedUrls.has(normUrl);
        })
      : allItems;
    if (items.length === 0) continue;

    let edMatched = 0;
    let edUnmatched = 0;
    const edItems = items.map((item) => {
      const url = (item.url ?? "").trim();
      const title = (item.title ?? "").trim();
      const normUrl = normalizeUrlForJoin(url);
      const ctrData = ctrByNormalized.get(normUrl) ?? null;
      if (ctrData) {
        edMatched++;
        totalMatched++;
        allTopItems.push({ edition, url, title, ctr_pct: ctrData.ctr_pct, unique_verified_clicks: ctrData.unique_verified_clicks });
      } else {
        edUnmatched++;
        totalUnmatched++;
      }
      return {
        url,
        title,
        ctr_pct: ctrData?.ctr_pct ?? null,
        unique_verified_clicks: ctrData?.unique_verified_clicks ?? null,
      };
    });

    editionEntries.push({
      edition,
      items: edItems,
      ctr_matched: edMatched,
      ctr_unmatched: edUnmatched,
    });
  }

  if (editionEntries.length === 0) return null;

  // #2511 self-review (Angles A+Simpl): captura first_edition ANTES do sort (não
  // depende de ordem de statements) — editionEntries foi preenchido em ordem asc
  // (dirs.sort()), então [0] é a 1ª edição cronológica com itens.
  const firstEdition = editionEntries[0]?.edition ?? null;
  // Sort by edition desc for display (most recent first). In-place: editionEntries
  // não é reusado em ordem asc depois daqui.
  editionEntries.sort((a, b) => (b.edition > a.edition ? 1 : -1));

  const topItems = [...allTopItems]
    .sort((a, b) => b.ctr_pct - a.ctr_pct)
    .slice(0, 10);

  const totalItems = totalMatched + totalUnmatched;
  return {
    total_editions_with_use_melhor: editionEntries.length,
    first_edition: firstEdition,
    editions: editionEntries,
    top_items: topItems,
    coverage: {
      total_items: totalItems,
      matched: totalMatched,
      unmatched: totalUnmatched,
      coverage_pct: totalItems > 0 ? Math.round((totalMatched / totalItems) * 100) : 0,
    },
  };
}

// ─── Fonte 4: Poll É IA? (push via build-poll-eia-data.ts) ───────────────────

/**
 * buildPollEiaSummary (#2475)
 *
 * Lê data/poll-eia-summary.json — arquivo gerado por `build-poll-eia-data.ts --push`.
 * Esse script consome endpoints públicos do worker poll (abordagem push/agregador):
 *   - GET /stats?edition=AAMMDD → totais por edição
 *   - GET /leaderboard/top1?period=YYYY-MM → podium mensal (nicknames apenas)
 *
 * Para popular esse arquivo antes de rodar --push aqui:
 *   npx tsx scripts/build-poll-eia-data.ts --push
 *
 * Nota sobre votos de teste do editor (#2475):
 *   O endpoint /stats é agregado — não é possível excluir pixel@memelab.com.br e
 *   vjpixel@gmail.com dos totais por edição via API pública. Rodar /diaria-remover-votos-pixel
 *   antes do build-poll-eia-data.ts --push remove esses votos do KV, refletindo nos dados.
 */
export function buildPollEiaSummary(
  // #2511 self-review (Angle Altitude): param opcional p/ isolar testes do DATA_DIR real.
  summaryPath: string = join(DATA_DIR, "poll-eia-summary.json"),
): PollEiaSummary | null {
  if (!existsSync(summaryPath)) return null;

  try {
    const raw = readFileSync(summaryPath, "utf8");
    const parsed = JSON.parse(raw) as PollEiaSummary;
    // #2511 self-review (Angles A+E): valida editions E leaderboard como arrays.
    // Sem o guard de leaderboard, um JSON com leaderboard não-array (schema drift /
    // arquivo corrompido) passaria e faria renderPollEiaSection crashar no .map().
    if (!Array.isArray(parsed.editions)) return null;
    if (!Array.isArray(parsed.leaderboard)) return null;
    return parsed;
  } catch {
    return null;
  }
}

// ─── Fonte 5: Top links por cliques absolutos — últimas 20 edições (#2558, #2601) ────

/**
 * buildTopClickedRecent (#2558, ampliado para 20 edições em #2601)
 *
 * Identifica as últimas 20 edições distintas no CSV (por data), agrega
 * unique_verified_clicks por link nessa janela, e retorna os top 10.
 * Distinto de top_links (que é por CTR all-time).
 * Degrada graciosamente se houver menos de 20 edições com dados.
 */
export function buildTopClickedRecent(
  csvPath: string = join(DATA_DIR, "link-ctr-table.csv"),
): TopClickedRecentSummary | null {
  if (!existsSync(csvPath)) return null;

  let raw: string;
  try {
    // #17332: mesma janela de 20 datas abaixo.
    raw = descontarCsv(readFileSync(csvPath, "utf8"), { dataDir: dirname(csvPath), rotulo: "painel: mais clicados", ultimas: 20 });
  } catch {
    return null;
  }

  const lines = raw.split(/\r?\n/).filter(Boolean);
  if (lines.length < 2) return null;

  const header = parseCsvLine(lines[0]);
  const dateIdx = header.indexOf("date");
  const postTitleIdx = header.indexOf("post_title");
  const anchorIdx = header.indexOf("anchor");
  const baseUrlIdx = header.indexOf("base_url");
  const categoryIdx = header.indexOf("category");
  // #3145: coluna nova — CSVs antigos não têm `section` (-1 → sempre "").
  const sectionIdx = header.indexOf("section");
  const clicksIdx = header.indexOf("unique_verified_clicks");

  if (dateIdx < 0 || clicksIdx < 0) return null;

  // Collect all distinct editions sorted desc
  const editionDates = new Set<string>();
  for (const line of lines.slice(1)) {
    try {
      const cols = parseCsvLine(line);
      const date = (cols[dateIdx] ?? "").trim();
      if (date) editionDates.add(date);
    } catch {
      // skip
    }
  }

  if (editionDates.size === 0) return null;

  // Sort desc and take last 20 (#2601: ampliado de 5 para 20)
  const sortedDates = [...editionDates].sort((a, b) => (b > a ? 1 : -1));
  const windowSet = new Set(sortedDates.slice(0, 20));

  // Aggregate clicks per link within the window
  // Key: base_url + "||" + anchor (to distinguish same URL with different anchors)
  // maxClicksMap tracks per-key the single-edition click count for max-edition selection
  const linkMap = new Map<string, TopClickedRecentItem>();
  const maxClicksMap = new Map<string, number>(); // key → clicks of the max-clicks edition so far

  for (const line of lines.slice(1)) {
    try {
      const cols = parseCsvLine(line);
      const date = (cols[dateIdx] ?? "").trim();
      if (!windowSet.has(date)) continue;

      const clicks = parseInt(cols[clicksIdx] ?? "0", 10);
      if (!clicks || clicks <= 0) continue;

      const baseUrl = (cols[baseUrlIdx] ?? "").trim();
      const anchor = (cols[anchorIdx] ?? "").trim();
      const key = `${baseUrl}||${anchor}`;

      const section = sectionIdx >= 0 ? (cols[sectionIdx] ?? "").trim() : "";

      const existing = linkMap.get(key);
      if (existing) {
        existing.unique_verified_clicks += clicks;
        // Update edition to the one with the most clicks; on tie, prefer the most recent date
        const prevMax = maxClicksMap.get(key) ?? 0;
        if (clicks > prevMax || (clicks === prevMax && date > existing.edition)) {
          existing.edition = date;
          existing.post_title = (cols[postTitleIdx] ?? "").trim();
          existing.section = section;
          maxClicksMap.set(key, clicks);
        }
      } else {
        linkMap.set(key, {
          edition: date,
          post_title: (cols[postTitleIdx] ?? "").trim(),
          anchor,
          base_url: baseUrl,
          category: (cols[categoryIdx] ?? "Outro").trim() || "Outro",
          section,
          unique_verified_clicks: clicks,
        });
        maxClicksMap.set(key, clicks);
      }
    } catch {
      // skip
    }
  }

  if (linkMap.size === 0) return null;

  const top_items = [...linkMap.values()]
    .sort((a, b) => b.unique_verified_clicks - a.unique_verified_clicks)
    .slice(0, 10);

  return {
    window_editions: [...windowSet].sort((a, b) => (b > a ? 1 : -1)),
    top_items,
  };
}

// ─── Fonte 6: Perfil de audiência (#2560) ────────────────────────────────────

/**
 * buildAudienceSummary (#2560)
 *
 * Parseia context/audience-profile.md para extrair dados estruturados
 * do perfil de audiência. Tolera ausência do arquivo (retorna null).
 *
 * Extrai:
 *   - Metadados: updated_at, subscribers, survey_respondents, links_analyzed
 *   - CTR por categoria (seção 1)
 *   - Preferências de conteúdo, nível de conhecimento (seção 2)
 *   - Setores (seção 3)
 */
export function buildAudienceSummary(
  mdPath: string = join(ROOT, "context", "audience-profile.md"),
): AudienceSummary | null {
  if (!existsSync(mdPath)) return null;

  let raw: string;
  try {
    raw = readFileSync(mdPath, "utf8");
  } catch {
    return null;
  }

  const lines = raw.split(/\r?\n/);

  // --- Metadata ---
  let updated_at: string | null = null;
  let subscribers: number | null = null;
  let survey_respondents: number | null = null;
  let links_analyzed: number | null = null;
  let avg_ctr_pct: number | null = null;

  for (const line of lines) {
    const updatedMatch = line.match(/\*\*updated_at:\*\*\s*(\S+)/);
    if (updatedMatch) updated_at = updatedMatch[1];

    const subsMatch = line.match(/\*\*subscribers\s+ativos:\*\*\s*(\d+)/);
    if (subsMatch) subscribers = parseInt(subsMatch[1], 10);

    const respMatch = line.match(/\*\*respondentes\s+survey:\*\*\s*(\d+)/);
    if (respMatch) survey_respondents = parseInt(respMatch[1], 10);

    const linksMatch = line.match(/\*\*links\s+analisados:\*\*\s*(\d+)/);
    if (linksMatch) links_analyzed = parseInt(linksMatch[1], 10);

    const avgCtrMatch = line.match(/CTR\s+m[eé]dio\s+geral[:\s]+(\d+[\.,]\d+)%/i);
    if (avgCtrMatch) avg_ctr_pct = parseFloat(avgCtrMatch[1].replace(",", "."));
  }

  // --- CTR por categoria ---
  // Lines like: `- **Categoria** — CTR X.XX% | N links`
  // Section-gated (#2582): only capture lines inside "## 1. Engajamento real (CTR por categoria)",
  // stopping at the first `###` or next `##` heading (excludes "Destaques por categoria + origem",
  // "Engajamento por origem", and "CTR por fonte" sub-sections which have the same line format).
  const ctr_by_category: AudienceCtrCategoryRow[] = [];
  let inCtrSection = false;
  for (const line of lines) {
    if (line.startsWith("## ")) {
      // Enter the target section; exit any other ## section
      inCtrSection = /engajamento\s+real/i.test(line);
      continue;
    }
    if (line.startsWith("###")) {
      // Any sub-section ends the direct-category block
      inCtrSection = false;
      continue;
    }
    if (!inCtrSection) continue;
    // #8149: `(?:\s*\([^)]*\))?` tolera o sufixo opcional que
    // update-audience.ts emite desde o #4840 (shrinkage empírico-Bayes) —
    // ex: "CTR 0.9% (encolhida) | 105 links". Sem isso o regex não casava
    // NENHUMA linha real (todas emitidas com o sufixo), e ctr_by_category
    // vinha vazio em silêncio (fail-soft, sem erro nem log).
    const m = line.match(/^-\s+\*\*([^*]+)\*\*\s+(?:—|-{1,2})\s+CTR\s+([\d.,]+)%(?:\s*\([^)]*\))?\s+\|\s+(\d+)\s+links/i);
    if (m) {
      ctr_by_category.push({
        category: m[1].trim(),
        ctr_pct: parseFloat(m[2].replace(",", ".")),
        link_count: parseInt(m[3], 10),
      });
    }
  }

  // --- Survey sections ---
  // Content preferences: inside "### Conteúdo preferido" or "### Seções preferidas" block
  // Knowledge levels: inside "### Nível de conhecimento em IA" block
  // Sectors: inside "### Setores" block
  // Format: `- **Label** — weight X.XXX (N respostas)`
  const content_preferences: AudienceSurveyItem[] = [];
  const knowledge_levels: AudienceSurveyItem[] = [];
  const sectors: AudienceSurveyItem[] = [];

  type SurveySection = "content" | "knowledge" | "sectors" | null;
  let currentSection: SurveySection = null;

  for (const line of lines) {
    const lowerLine = line.toLowerCase();
    if (line.startsWith("###")) {
      // Detect subsection headings (case-insensitive, tolerant of accents stripped in fixtures)
      // "### Conteúdo preferido" (survey antiga) e "### Seções preferidas" (formulário do onboarding v1,
      // #10605) — legado: só aparecem em perfil herdado/antigo. Desde a v2 o formulário não pergunta
      // preferência de conteúdo, então `content_preferences` fica VAZIO num perfil novo (decisão
      // registrada na PR #12471): "### Uso do que lê" e os blocos da v3 (ferramentas, objetivo,
      // dificuldades, produto) caem no reset abaixo, nunca em `content`.
      // `knowledge`: "### Nível de conhecimento em IA" (antigo) e "### Nível de uso de IA" (v3,
      // pergunta `uso_ia`, o sinal de nível desde 09/11/2026).
      // `sectors`: "### Setores" (survey antiga) e "### Áreas de atuação" (formulário).
      if ((lowerLine.includes("conte") || /se[çc][õo]es/.test(lowerLine)) && lowerLine.includes("preferid")) { currentSection = "content"; continue; }
      if (lowerLine.includes("nível") || lowerLine.includes("nivel") || lowerLine.includes("conhecimento")) { currentSection = "knowledge"; continue; }
      if (lowerLine.includes("setor") || /[áa]reas de atua[çc][ãa]o/.test(lowerLine)) { currentSection = "sectors"; continue; }
      // Unknown ### subsection: reset survey tracking
      currentSection = null;
      continue;
    }
    // Top-level ## resets survey tracking
    if (line.startsWith("##")) { currentSection = null; continue; }

    if (currentSection) {
      const m = line.match(/^-\s+\*\*(.+?)\*\*\s+(?:—|-{1,2})\s+weight\s+([\d.]+)\s+\((\d+)\s+respostas?\)/i);
      if (m) {
        const item: AudienceSurveyItem = {
          label: m[1].trim(),
          weight: parseFloat(m[2]),
          count: parseInt(m[3], 10),
        };
        if (currentSection === "content") content_preferences.push(item);
        else if (currentSection === "knowledge") knowledge_levels.push(item);
        else if (currentSection === "sectors") sectors.push(item);
      }
    }
  }

  // Return null only if we got absolutely nothing
  if (!updated_at && !subscribers && ctr_by_category.length === 0) return null;

  return {
    updated_at,
    subscribers,
    survey_respondents,
    links_analyzed,
    avg_ctr_pct,
    ctr_by_category,
    content_preferences,
    knowledge_levels,
    sectors,
  };
}

// ─── Agrega tudo ─────────────────────────────────────────────────────────────

export function buildDashboardData(): DashboardData {
  // #2556: pré-computa o índice de título de destaques (edições → highlights)
  // antes de buildCtrSummary, para que top_links com anchor "Aprofunde" possam
  // ser resolvidos para o título real do destaque.
  const highlightTitleIndex = buildHighlightTitleIndex();
  return {
    generated_at: new Date().toISOString(),
    schema_version: SCHEMA_VERSION,
    source_health: buildSourceHealth(),
    ctr: buildCtrSummary(highlightTitleIndex),
    overnight: buildOvernightSummary(),
    use_melhor: buildUseMelhorSummary(),
    poll_eia: buildPollEiaSummary(),
    top_clicked_recent: buildTopClickedRecent(),
    audience: buildAudienceSummary(),
    stubs: STUBS,
  };
}

// ─── Push pro KV ─────────────────────────────────────────────────────────────

async function pushToKV(
  payload: string,
  accountId: string,
  token: string,
  namespaceId: string,
): Promise<void> {
  const body = Buffer.from(payload, "utf8");
  // Finding #10: removed dead `url` variable — path is used inline in https.request below
  const kvPath = `/client/v4/accounts/${encodeURIComponent(accountId)}/storage/kv/namespaces/${encodeURIComponent(namespaceId)}/values/dashboard`;

  await new Promise<void>((resolve, reject) => {
    const req = https.request(
      {
        hostname: "api.cloudflare.com",
        path: kvPath,
        method: "PUT",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "Content-Length": body.length,
        },
      },
      (res) => {
        let resBody = "";
        res.on("data", (chunk: Buffer) => (resBody += chunk.toString()));
        res.on("end", () => {
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            resolve();
          } else {
            reject(new Error(`KV PUT falhou (${res.statusCode}): ${resBody}`));
          }
        });
      },
    );
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

// ─── CLI ─────────────────────────────────────────────────────────────────────

/**
 * #2132 fix: `--push` é booleano (documentado) e o parser `cli-args.ts` o põe em
 * `flags`, não em `values`. O check antigo `!values["push"]` caía sempre em dry-run
 * com `--push` sozinho. Usa o `hasFlag` compartilhado — que é exatamente o helper
 * que o código deveria ter usado desde o início (a raiz do #2132 foi não usá-lo).
 */
export function isPushRequested(argv: string[]): boolean {
  return hasFlag(argv, "push");
}

async function main() {
  const { values } = parseCliArgs(process.argv.slice(2));
  const isDryRun = !isPushRequested(process.argv.slice(2));
  const kvNamespaceId = (values["kv-namespace-id"] as string | undefined)
    ?? process.env["DASHBOARD_KV_NAMESPACE_ID"];

  console.log(`build-diaria-dashboard-data -- modo: ${isDryRun ? "dry-run" : "push"}`);
  console.log("Agregando fontes...");

  const data = buildDashboardData();
  const json = JSON.stringify(data, null, 2);

  // Sempre escreve local
  mkdirSync(dirname(OUT_PATH), { recursive: true });
  writeFileSync(OUT_PATH, json, "utf8");
  console.log(`✓ JSON local: ${OUT_PATH}`);
  // Finding #9 (typo): vermelho used 'v' same as verde — fixed to 'r'
  console.log(`  • Fontes: ${data.source_health.total} (${data.source_health.verde}v/${data.source_health.amarelo}a/${data.source_health.vermelho}r)`);
  if (data.ctr) {
    console.log(`  • CTR: ${data.ctr.total_editions} ediçoes, ${data.ctr.total_links} links`);
  } else {
    console.log(`  • CTR: nao disponivel (data/link-ctr-table.csv ausente)`);
  }
  console.log(`  • Overnight: ${data.overnight.total_runs} rodadas`);
  if (data.use_melhor) {
    const cov = data.use_melhor.coverage;
    console.log(`  • Use Melhor: ${data.use_melhor.total_editions_with_use_melhor} edicoes (cobertura CTR: ${cov.matched}/${cov.total_items} = ${cov.coverage_pct}%)`);
  } else {
    console.log(`  • Use Melhor: nenhuma edicao com bucket use_melhor encontrada`);
  }
  if (data.poll_eia) {
    console.log(`  • Poll IA?: ${data.poll_eia.editions.length} edicoes, fonte=${data.poll_eia.source}`);
  } else {
    console.log(`  • Poll IA?: nao disponivel (data/poll-eia-summary.json ausente -- requer push do workers/poll)`);
  }
  if (data.top_clicked_recent) {
    console.log(`  • Top clicados recentes: ${data.top_clicked_recent.top_items.length} links (janela: ${data.top_clicked_recent.window_editions.join(", ")})`);
  } else {
    console.log(`  • Top clicados recentes: nao disponivel (data/link-ctr-table.csv ausente)`);
  }
  if (data.audience) {
    console.log(`  • Audiencia: ${data.audience.subscribers ?? "?"} assinantes, ${data.audience.ctr_by_category.length} categorias CTR`);
  } else {
    console.log(`  • Audiencia: nao disponivel (context/audience-profile.md ausente)`);
  }
  console.log(`  • Stubs: ${data.stubs.length}`);

  if (isDryRun) {
    console.log("\n[dry-run] KV nao tocado. Use --push para fazer o upload.");
    return;
  }

  // Push pro KV
  const accountId = process.env["CLOUDFLARE_ACCOUNT_ID"];
  const token = process.env["CLOUDFLARE_WORKERS_TOKEN"];

  if (!accountId || !token || !kvNamespaceId) {
    const missing = [
      !accountId && "CLOUDFLARE_ACCOUNT_ID",
      !token && "CLOUDFLARE_WORKERS_TOKEN",
      !kvNamespaceId && "DASHBOARD_KV_NAMESPACE_ID (env ou --kv-namespace-id)",
    ]
      .filter(Boolean)
      .join(", ");
    console.error(`Erro: variaveis ausentes para push: ${missing}`);
    process.exit(1);
  }

  console.log("\nFazendo push pro KV...");
  try {
    await pushToKV(json, accountId, token, kvNamespaceId);
    console.log("✓ Push bem-sucedido! Dashboard atualizado no Worker.");
    console.log("\nProximos passos (se for o primeiro deploy):");
    console.log("  1. Crie o KV namespace: wrangler kv:namespace create DASHBOARD_DATA");
    console.log("  2. Atualize wrangler.toml com o ID retornado");
    console.log("  3. Deploy: wrangler deploy (em workers/diaria-dashboard/)");
  } catch (err) {
    console.error(`Erro ao fazer push pro KV: ${err}`);
    process.exit(1);
  }
}

if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "build-diaria-dashboard-data.ts", ["push"])) process.exit(2); // #17730
// So roda main() quando invocado diretamente (nao quando importado em testes)
if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
