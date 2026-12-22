/**
 * send-edition-report.ts (#1483)
 *
 * Gera report HTML + JSON summary de uma edicao completa, agregando timing
 * por stage, highlights, status de publicacao e warnings/errors do run-log.
 * Output vai pra stdout (HTML) + stderr (JSON summary).
 *
 * #3714 (decisão do editor, 260720): quando `--out` é passado, o relatório
 * escrito é registrado na superfície de Relatórios do Studio
 * (`scripts/lib/reports-registry.ts::registerReport` via `writeReportFile`
 * — file-based, fail-soft, nunca depende do Studio estar no ar) e a URL sai
 * no summary JSON como `studio_report_url`. **Substitui** o antigo fluxo de
 * o orchestrator repassar o HTML via Gmail MCP `create_draft` — esse call
 * site foi removido de `.claude/agents/orchestrator-stage-6.md` (6b-8).
 *
 * #4478/#7960: `registerReport` (via `writeReportFile`) não dispara mais
 * e-mail de notificação por default (item 4 da #7957: relatório de edição é
 * "Studio /relatorios, sem e-mail") — `--no-email` continua aceita por
 * compat de CLI mas virou no-op, já nunca havia diferença de comportamento
 * a preservar entre passar ou não.
 *
 * Uso:
 *   npx tsx scripts/send-edition-report.ts --edition 260525 --edition-dir data/editions/260525/ [--no-email]
 *
 * Fontes de dados:
 *   1. _internal/stage-status.json — timing por stage
 *   2. _internal/01-approved.json — highlights (titulo + URL)
 *   3. _internal/newsletter-kit-published.json + 05-review-kit.json — status newsletter (#16117); 05-published.json legado como fallback
 *   4. _internal/06-social-published.json — status social
 *   5. data/run-log.jsonl — warnings/errors filtrados pela edicao
 *
 * Outputs:
 *   stdout: HTML (sem --out) ou nada (--out escreve em disco + registra no Studio)
 *   stderr: JSON summary { edition, total_duration_ms, stages, highlights, warnings_count, errors_count, studio_report_url }
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, isMainModule } from "./lib/cli-args.ts";
import { runMain } from "./lib/exit-handler.ts";
import { resolveReadPath } from "./lib/edition-paths.ts";
import { fmtTimeBrt, fmtDuration, escapeHtml } from "./lib/format.ts";
import {
  type StageStatusDoc,
  type StageRow,
  STAGE_LABELS,
  loadDoc,
} from "./update-stage-status.ts";
import { readRunLogLines, runLogExists } from "./lib/run-log-segments.ts";
import { computeBraveCreditStats, type BraveCreditStats } from "./lib/brave-credits.ts"; // #1558
import { registerReport, reportId } from "./lib/reports-registry.ts"; // #3714
import {
  STREAK_GOAL,
  computeEditionManualEdits,
  editionsRootOf,
  trailingSeriesSummary,
  type EditionManualEdits,
  type GateName,
  type SeriesSummary,
} from "./edition-manual-edits.ts"; // #9357, #9641

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// (#3389) Acima disso, uma leitura do header X-RateLimit-Remaining é sinalizada
// como potencialmente obsoleta no relatório — 30h dá folga sobre a cadência de
// 1 edição/dia (24h) sem disparar em variação normal de horário.
const BRAVE_HEADER_STALE_HOURS = 30;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface StageSummary {
  stage: number;
  label: string;
  status: string;
  duration_ms: number;
  pipeline_ms?: number;
  models: string[];
}

export interface HighlightSummary {
  title: string;
  url: string;
}

export interface ReportSummary {
  edition: string;
  total_duration_ms: number;
  stages: StageSummary[];
  highlights: HighlightSummary[];
  newsletter_status: string;
  social_posts: Array<{ platform: string; destaque: string; status: string }>;
  warnings_count: number;
  errors_count: number;
  brave_credits?: BraveCreditStats; // #1558
  /** #3714: URL do relatório na superfície de Relatórios do Studio (porta
   * default 4174, `STUDIO_PORT` overridável) — `null` quando o registro
   * falhou (fail-soft) ou quando `--out` não foi passado (nada foi escrito
   * em disco pra registrar). Substitui o antigo campo implícito de draft de
   * Gmail — o caller (orchestrator-stage-6.md 6b-8) imprime esta URL no
   * resumo final em vez de criar o draft. */
  studio_report_url?: string | null;
}

// ---------------------------------------------------------------------------
// Data loaders
// ---------------------------------------------------------------------------

/**
 * #1586: extrai destaques DIRETO do `02-reviewed.md` final, que reflete
 * a ordem editorial pós-Stage 4 (incluindo reorders manuais do editor).
 *
 * Regex captura blocos `**DESTAQUE N | EMOJI CATEGORIA**` + título inline
 * link na próxima linha não-vazia. Suporta os 2 formatos canônicos:
 *   - `**[Título](URL)**` (bold-wraps-link, fonte canônica do pipeline)
 *   - `[**Título**](URL)` (link-wraps-bold, pós-Drive round-trip pré-#1582)
 *
 * Retorna lista vazia se MD não tem destaques parseáveis — caller faz
 * fallback pra 01-approved.json (pre-Stage 2 ou edição abortada).
 */
export function extractHighlightsFromMd(md: string): HighlightSummary[] {
  const out: HighlightSummary[] = [];
  const blockRe =
    /^\*\*DESTAQUE\s+(\d+)\s*\|[^*\n]*\*\*\s*\n+\s*(?:\*\*)?\[(?:\*\*)?([^\]\n]+?)(?:\*\*)?\]\((https?:\/\/[^)\s]+)\)/gm;
  let m: RegExpExecArray | null;
  while ((m = blockRe.exec(md)) !== null) {
    const title = m[2].trim();
    const url = m[3].trim();
    if (title && url) out.push({ title, url });
  }
  return out.slice(0, 3);
}

function loadHighlights(editionDir: string): HighlightSummary[] {
  // #1586: preferir 02-reviewed.md final (reflete reorder editorial mid-Stage 4).
  // Fallback pra 01-approved.json quando MD ausente (pre-Stage 2 ou edição abortada).
  const mdPath = resolve(editionDir, "02-reviewed.md");
  if (existsSync(mdPath)) {
    try {
      const md = readFileSync(mdPath, "utf8");
      const fromMd = extractHighlightsFromMd(md);
      if (fromMd.length > 0) return fromMd;
    } catch {
      // fall through
    }
  }
  const approvedPath = resolve(editionDir, "_internal", "01-approved.json");
  if (!existsSync(approvedPath)) return [];
  try {
    const data = JSON.parse(readFileSync(approvedPath, "utf8"));
    const highlights: HighlightSummary[] = [];
    for (const h of data.highlights ?? []) {
      // Suporta flat shape (url direto) e nested (article.url) — #229
      const url = h.url ?? h.article?.url ?? "";
      const title = h.title ?? h.article?.title ?? "(sem titulo)";
      if (url) highlights.push({ title, url });
    }
    return highlights.slice(0, 3);
  } catch {
    return [];
  }
}

interface PublishedNewsletter {
  draft_url?: string;
  status?: string;
  title?: string;
  review_status?: string;
  review_completed?: boolean;
  template_used?: string;
  /** #16117: horário do Schedule no Kit (`newsletter-kit-published.json`). */
  scheduled_at?: string;
}

/** Status que o relatório mostra quando o artefato do Kit existe mas não parseia (#16117). */
export const KIT_STATE_UNREADABLE = "unreadable";

function readJsonObject(path: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(readFileSync(path, "utf8"));
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

/**
 * #16117: o envio é só Kit desde o #11225 e o Kit não escreve `05-published.json`.
 * Prefere `_internal/newsletter-kit-published.json` (status, assunto,
 * `scheduled_at`) + `_internal/05-review-kit.json` (status do review) e cai no
 * `05-published.json` legado (Beehiiv) só quando não há estado do Kit. Arquivo
 * do Kit que existe mas não parseia vira `status: "unreadable"` (com warning),
 * nunca `null`/"not_available".
 */
export function loadPublished(editionDir: string): PublishedNewsletter | null {
  const kitPath = resolve(editionDir, "_internal", "newsletter-kit-published.json");
  if (existsSync(kitPath)) {
    const kit = readJsonObject(kitPath);
    if (!kit) {
      console.warn(`[send-edition-report] ${kitPath} existe mas não é JSON objeto legível (#16117)`);
      return { status: KIT_STATE_UNREADABLE };
    }
    const out: PublishedNewsletter = {
      status: str(kit.status) ?? "unknown",
      title: str(kit.subject),
      scheduled_at: str(kit.scheduled_at),
      draft_url: str(kit.ui_test_url),
    };
    const reviewPath = resolve(editionDir, "_internal", "05-review-kit.json");
    if (existsSync(reviewPath)) {
      const review = readJsonObject(reviewPath);
      if (review) {
        out.review_status = str(review.review_status);
      } else {
        console.warn(`[send-edition-report] ${reviewPath} existe mas não é JSON objeto legível (#16117)`);
        out.review_status = KIT_STATE_UNREADABLE;
      }
    }
    return out;
  }
  const path = resolveReadPath(editionDir, "05-published.json");
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as PublishedNewsletter;
  } catch {
    return null;
  }
}

interface SocialPost {
  platform?: string;
  destaque?: string;
  status?: string;
  url?: string;
  scheduled_at?: string;
}

interface PublishedSocial {
  posts?: SocialPost[];
}

function loadSocial(editionDir: string): PublishedSocial | null {
  const path = resolveReadPath(editionDir, "06-social-published.json");
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as PublishedSocial;
  } catch {
    return null;
  }
}

/**
 * #1739: URL do social preview, persistida em `.../05-social-preview.json`
 * campo `social_preview_url` no Stage 4 (#1734), hospedada no draft worker
 * Cloudflare via `upload-html-public.ts --persist-to`. (#3214 migrou pra
 * Claude Artifact, mas #3420 reverteu pro Worker-hosted — Artifacts rodam sob
 * CSP que bloqueava imagem remota. O campo/arquivo de persistência nunca
 * mudou.) Retorna null se não persistida (edição sem preview social).
 */
function loadSocialPreviewUrl(editionDir: string): string | null {
  const path = resolveReadPath(editionDir, "05-social-preview.json");
  if (!existsSync(path)) return null;
  try {
    const j = JSON.parse(readFileSync(path, "utf8")) as { social_preview_url?: unknown };
    return typeof j.social_preview_url === "string" ? j.social_preview_url : null;
  } catch {
    return null;
  }
}

/**
 * #3466: URL do preview da newsletter (Worker-hosted, com hash de conteúdo),
 * persistida em `_internal/04-newsletter-url.json` campo `newsletter_url`
 * pelo `upload-html-public.ts --persist-to` no Stage 4 (§4b/§4c do
 * orchestrator-stage-4.md). ANTES do fix, este script lia
 * `published.draft_preview_url` de `05-published.json` — um campo que NENHUM
 * script do pipeline escreve (nunca existiu nesse arquivo); o relatório
 * sempre caía no fallback "(preview indisponível)". `04-newsletter-url.json`
 * é o arquivo correto — não usa dual-path (`resolveReadPath`) porque é um
 * arquivo novo (#3420-era), sempre em `_internal/`, sem edições legadas na
 * raiz. Retorna null se ausente/corrompido/campo não-string (best-effort,
 * nunca lança) — mesmo comportamento de degradação de `loadSocialPreviewUrl`.
 */
export function loadNewsletterUrl(editionDir: string): string | null {
  const path = resolve(editionDir, "_internal", "04-newsletter-url.json");
  if (!existsSync(path)) return null;
  try {
    const j = JSON.parse(readFileSync(path, "utf8")) as { newsletter_url?: unknown };
    return typeof j.newsletter_url === "string" ? j.newsletter_url : null;
  } catch {
    return null;
  }
}

interface LogEntry {
  timestamp?: string;
  edition?: string | null;
  level?: string;
  message?: string;
  agent?: string;
  stage?: number;
}

function loadRunLogEntries(
  edition: string,
  runStartedAt: string | undefined,
): { warnings: LogEntry[]; errors: LogEntry[] } {
  const logPath = resolve(ROOT, "data", "run-log.jsonl");
  if (!runLogExists(logPath)) return { warnings: [], errors: [] };

  const sinceMs = runStartedAt ? new Date(runStartedAt).getTime() : 0;
  const warnings: LogEntry[] = [];
  const errors: LogEntry[] = [];

  try {
    const lines = readRunLogLines(logPath);
    for (const line of lines) {
      if (!line.trim()) continue;
      let entry: LogEntry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (entry.edition !== edition) continue;
      if (
        sinceMs > 0 &&
        typeof entry.timestamp === "string"
      ) {
        const ts = new Date(entry.timestamp).getTime();
        if (Number.isFinite(ts) && ts < sinceMs) continue;
      }
      if (entry.level === "warn") warnings.push(entry);
      else if (entry.level === "error") errors.push(entry);
    }
  } catch {
    // ignore
  }
  return { warnings, errors };
}

// ---------------------------------------------------------------------------
// HTML render
// ---------------------------------------------------------------------------

// #1823: stages com gate humano (a espera não conta como trabalho do pipeline).
// Stage 0 (preflight) não tem gate → seu duration_ms já é gate-excluded.
const GATE_STAGES = new Set([1, 2, 3, 4]);

/**
 * #1823: duração SEMPRE gate-excluded (só o trabalho do pipeline, sem a espera
 * humana). Fonte primária: `pipeline_ms` (= gate_at - start). Sem ele:
 *  - stage SEM gate (0) → `duration_ms` já é gate-excluded;
 *  - stage COM gate sem gate_at carimbado → `duration_ms` inclui a espera; não
 *    dá pra excluir com certeza, então mostra com label honesto "(inclui gate)"
 *    em vez de fingir que é tempo de trabalho.
 * "(não medido)" só quando não há NENHUM timestamp.
 */
export function renderDurationCell(row: StageRow): string {
  if ((row.pipeline_ms ?? 0) > 0) {
    return escapeHtml(fmtDuration(row.pipeline_ms));
  }
  if ((row.duration_ms ?? 0) > 0) {
    const total = escapeHtml(fmtDuration(row.duration_ms));
    return GATE_STAGES.has(row.stage)
      ? `${total} <span style="color:#999;">(inclui gate)</span>`
      : total;
  }
  return `<span style="color:#999;">(não medido)</span>`;
}

function renderStageRow(row: StageRow): string {
  const label = STAGE_LABELS[row.stage] ?? `Stage ${row.stage}`;
  const models = row.models?.join(", ") ?? "-";
  const durationCell = renderDurationCell(row);
  const statusEmoji =
    row.status === "done"
      ? "&#9989;"
      : row.status === "failed"
        ? "&#10060;"
        : row.status === "running"
          ? "&#9203;"
          : "&#9898;";
  return `<tr>
    <td>${row.stage}</td>
    <td>${escapeHtml(label)}</td>
    <td>${statusEmoji} ${escapeHtml(row.status)}</td>
    <td>${escapeHtml(fmtTimeBrt(row.start))}</td>
    <td>${escapeHtml(fmtTimeBrt(row.end))}</td>
    <td>${durationCell}</td>
    <td>${escapeHtml(models)}</td>
  </tr>`;
}

/**
 * Tempo de pipeline de um stage = trabalho determinístico (scripts/agents/MCP),
 * SEM o aguardo no gate humano. `pipeline_ms` (#1517) já exclui o gate; cai pra
 * `duration_ms` (= end - start, inclui gate) em edições antigas pré-#1517.
 */
function rowPipelineMs(r: { pipeline_ms?: number; duration_ms?: number }): number {
  return r.pipeline_ms ?? r.duration_ms ?? 0;
}

export function renderHtmlReport(
  edition: string,
  stageDoc: StageStatusDoc,
  published: PublishedNewsletter | null,
  social: PublishedSocial | null,
  warnings: LogEntry[],
  errors: LogEntry[],
  braveCredits: BraveCreditStats | null = null, // #1558
  socialPreviewUrl: string | null = null, // #1739
  newsletterUrl: string | null = null, // #3466
  manualEdits: EditionManualEdits | null = null, // #9357
  manualEditsSeries: SeriesSummary | null = null, // #9641
): string {
  // #1609: total = soma do tempo de pipeline (sem aguardo de gate). Marca
  // visualmente quando algum stage caiu no fallback duration_ms (inclui gate).
  const totalMs = stageDoc.rows.reduce((a, r) => a + rowPipelineMs(r), 0);
  const anyGateFallback = stageDoc.rows.some(
    (r) => r.pipeline_ms == null && (r.duration_ms ?? 0) > 0,
  );
  const mode = stageDoc.rows.every((r) => r.status === "done")
    ? "completa"
    : "parcial";

  // Stage table rows
  const stageRows = stageDoc.rows.map(renderStageRow).join("\n");

  // Newsletter status
  const nlStatus = published
    ? `${escapeHtml(published.status ?? "unknown")}${published.scheduled_at ? ` (${escapeHtml(fmtTimeBrt(published.scheduled_at))} BRT)` : ""} | Review: ${escapeHtml(published.review_status ?? "n/a")}${published.template_used ? ` | Template: ${escapeHtml(published.template_used)}` : ""}${published.title ? ` | Assunto: ${escapeHtml(published.title)}` : ""}`
    : "nao disponivel";
  const draftUrl = published?.draft_url
    ? `<a href="${escapeHtml(published.draft_url)}">${escapeHtml(published.draft_url)}</a>`
    : "-";

  // Social status
  const socialRows = (social?.posts ?? [])
    .map(
      (p) =>
        `<tr>
          <td>${escapeHtml(p.platform ?? "-")}</td>
          <td>${escapeHtml(p.destaque ?? "-")}</td>
          <td>${escapeHtml(p.status ?? "-")}</td>
          <td>${p.scheduled_at ? escapeHtml(fmtTimeBrt(p.scheduled_at)) + " BRT" : "-"}</td>
        </tr>`,
    )
    .join("\n");

  // Preview link. #3466: usar SÓ o `newsletterUrl` (lido de
  // `_internal/04-newsletter-url.json` campo `newsletter_url` pelo caller —
  // ver `loadNewsletterUrl`). ANTES lia `published.draft_preview_url`, campo
  // que nenhum script do pipeline escreve em `05-published.json` — o preview
  // nunca aparecia no relatório (#3466).
  // #1824: sem URL persistida, deixar null → o render mostra
  // "(preview indisponível)" em vez de um link quebrado.
  // #3214 migrou a URL pra Claude Artifact; #3420 reverteu pro draft worker
  // Cloudflare (Worker-hosted) — o campo/contrato de persistência não mudou.
  const previewUrl =
    typeof newsletterUrl === "string" && newsletterUrl.length > 0
      ? newsletterUrl
      : null;

  // Warnings/errors summary
  const warningsHtml = warnings.length > 0
    ? warnings
        .slice(0, 10)
        .map(
          (w) =>
            `<li><code>${escapeHtml(w.agent ?? "?")}</code> (stage ${w.stage ?? "?"}): ${escapeHtml(w.message ?? "")}</li>`,
        )
        .join("\n") + (warnings.length > 10 ? `<li>... +${warnings.length - 10} mais</li>` : "")
    : "";
  const errorsHtml = errors.length > 0
    ? errors
        .slice(0, 10)
        .map(
          (e) =>
            `<li><code>${escapeHtml(e.agent ?? "?")}</code> (stage ${e.stage ?? "?"}): ${escapeHtml(e.message ?? "")}</li>`,
        )
        .join("\n") + (errors.length > 10 ? `<li>... +${errors.length - 10} mais</li>` : "")
    : "";

  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8">
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 700px; margin: 0 auto; padding: 20px; color: #333; }
    h1 { font-size: 20px; border-bottom: 2px solid #2563eb; padding-bottom: 8px; }
    h2 { font-size: 16px; margin-top: 24px; color: #1e40af; }
    table { border-collapse: collapse; width: 100%; margin: 12px 0; font-size: 13px; }
    th, td { border: 1px solid #ddd; padding: 6px 10px; text-align: left; }
    th { background: #f1f5f9; font-weight: 600; }
    .metric { display: inline-block; background: #f1f5f9; border-radius: 6px; padding: 8px 14px; margin: 4px; font-size: 14px; }
    .metric strong { color: #1e40af; }
    a { color: #2563eb; }
    ul { padding-left: 20px; }
    .warn { color: #b45309; }
    .err { color: #dc2626; }
    .footer { margin-top: 32px; font-size: 11px; color: #999; border-top: 1px solid #eee; padding-top: 8px; }
  </style>
</head>
<body>
  <h1>diar.ia.br &mdash; Report edicao ${escapeHtml(edition)}</h1>

  <div>
    <span class="metric"><strong>Edicao:</strong> ${escapeHtml(edition)}</span>
    <span class="metric"><strong>Modo:</strong> ${escapeHtml(mode)}</span>
    <span class="metric"><strong>Duracao total:</strong> ${escapeHtml(fmtDuration(totalMs))}${anyGateFallback ? ` <span style="color:#999;">(inclui aguardo gate em stages pre-#1517)</span>` : ""}</span>
  </div>

  <h2>Tempo por stage</h2>
  <table>
    <thead>
      <tr><th>#</th><th>Stage</th><th>Status</th><th>Inicio (BRT)</th><th>Fim (BRT)</th><th>Duracao</th><th>Modelos</th></tr>
    </thead>
    <tbody>
      ${stageRows}
    </tbody>
  </table>

  <h2>Publicacao</h2>
  <h3 style="font-size:14px;">Newsletter</h3>
  <p>${nlStatus}</p>
  <p>📄 Preview newsletter (Worker): ${
    previewUrl
      ? `<a href="${escapeHtml(previewUrl)}">${escapeHtml(previewUrl)}</a>`
      : `<span style="color:#999;">(preview indisponível — newsletter_url não persistido)</span>`
  }</p>
  <p>📱 Preview social (Worker): ${
    socialPreviewUrl
      ? `<a href="${escapeHtml(socialPreviewUrl)}">${escapeHtml(socialPreviewUrl)}</a>`
      : `<span style="color:#999;">(social preview não gerado)</span>`
  }</p>
  <p>✏️ Editar no Beehiiv: ${draftUrl}</p>

  ${(social?.posts ?? []).length > 0 ? `
  <h3 style="font-size:14px;">Social</h3>
  <table>
    <thead><tr><th>Plataforma</th><th>Destaque</th><th>Status</th><th>Agendamento</th></tr></thead>
    <tbody>${socialRows}</tbody>
  </table>
  ` : ""}

  ${warnings.length > 0 ? `
  <h2 class="warn">Warnings (${warnings.length})</h2>
  <ul class="warn">${warningsHtml}</ul>
  ` : ""}

  ${errors.length > 0 ? `
  <h2 class="err">Errors (${errors.length})</h2>
  <ul class="err">${errorsHtml}</ul>
  ` : ""}

  ${warnings.length === 0 && errors.length === 0 ? "<p>Nenhum warning ou error registrado.</p>" : ""}

  ${manualEdits ? renderManualEditsSection(manualEdits, manualEditsSeries) : ""}

  ${braveCredits && braveCredits.queries_this_month > 0 ? `
  <h2>Brave Search API (#1558)</h2>
  <table>
    <tbody>
      <tr><td>Queries esta edicao</td><td><strong>${braveCredits.queries_this_edition}</strong>${braveCredits.queries_this_edition_estimated > 0 ? ` (${braveCredits.queries_this_edition_real} reais + ${braveCredits.queries_this_edition_estimated} estimadas)` : ""}</td></tr>
      <tr><td>Uso este mes${braveCredits.alert_basis === "brave_header" ? " (header Brave — autoritativo)" : ""}</td><td><strong>${braveCredits.effective_used}</strong> / ${braveCredits.free_tier_limit} queries (${braveCredits.percent_used}%) — ~$${braveCredits.cost_this_month_usd.toFixed(2)} de $${braveCredits.monthly_free_credit_usd.toFixed(2)} crédito grátis mensal${braveCredits.alert_basis === "brave_header" ? ` <span class="warn">(contador local conta só ${braveCredits.queries_this_month} — subnotifica o Path B)</span>` : braveCredits.queries_this_month_estimated > 0 ? ` <em>${braveCredits.queries_this_month_real} reais + ${braveCredits.queries_this_month_estimated} estimadas (Path B)</em>` : ""}</td></tr>
      ${braveCredits.projected_month_end !== null ? `<tr><td>Projecao fim do mes</td><td>~${braveCredits.projected_month_end} queries (~$${braveCredits.projected_cost_month_end_usd?.toFixed(2)})</td></tr>` : ""}
      ${typeof braveCredits.delta_untracked === "number" && braveCredits.delta_untracked !== 0 ? `<tr><td>Gap real vs. estimativa (Brave − local)</td><td>${braveCredits.delta_untracked > 0 ? `<span class="warn">+${braveCredits.delta_untracked}</span>` : braveCredits.delta_untracked}</td></tr>` : ""}
      ${braveCredits.header_discarded ? `<tr><td>Header Brave (X-RateLimit-Remaining)</td><td><em>descartado — diverge implausivelmente da contagem local (ciclo de rate-limit desalinhado do mês-calendário, #3002)</em></td></tr>` : ""}
      ${braveCredits.monthly_quota_unmeasurable ? `<tr><td>Header Brave (X-RateLimit-Remaining)</td><td><em>sem sinal mensal — conta Postpaid, sem cota mensal a decrescer (#7943)</em></td></tr>` : ""}
      ${braveCredits.alert_basis === "brave_header" && typeof braveCredits.quota_remaining_age_hours === "number" ? `<tr><td>Leitura do header</td><td>${braveCredits.quota_remaining_age_hours > BRAVE_HEADER_STALE_HOURS ? `<span class="warn">há ${braveCredits.quota_remaining_age_hours}h — sem confirmação recente, pode estar obsoleta (#3389)</span>` : `há ${braveCredits.quota_remaining_age_hours}h (fresca)`}</td></tr>` : ""}
      <tr><td>Status</td><td class="${braveCredits.alert_level === "critical" ? "err" : braveCredits.alert_level === "warn" ? "warn" : ""}">${braveCredits.alert_level === "critical" ? "&#9888; Custo acima do esperado (&gt;95% do crédito grátis mensal — plano Postpaid, não bloqueia, só fatura)" : braveCredits.alert_level === "warn" ? "&#9888; Atenção (&gt;80% do crédito grátis mensal)" : "&#10003; OK"}</td></tr>
    </tbody>
  </table>
  ` : ""}

  <div class="footer">
    Gerado em ${new Date().toISOString()} por send-edition-report.ts
  </div>
</body>
</html>`;
}

/**
 * Seção "Modificações manuais" (#9357) — veredito da métrica da épica #7972
 * pra esta edição. `null` em `zero_manual_edits` = algum gate sem baseline
 * confiável (ver `scripts/edition-manual-edits.ts`).
 */
export function renderManualEditsSection(m: EditionManualEdits, series: SeriesSummary | null = null): string {
  const verdict =
    m.zero_manual_edits === true
      ? "&#10003; Nenhuma modificação manual"
      : m.zero_manual_edits === false
        ? `${m.manual_edit_count} modificação(ões) manual(is)`
        : "Indeterminado (gate sem baseline confiável)";
  const rows = (Object.entries(m.gates) as Array<[GateName, EditionManualEdits["gates"][GateName]]>)
    .map(([name, g]) => {
      const status =
        g.status === "unmeasured"
          ? `<em>não medido — ${escapeHtml(g.note ?? "")}</em>`
          : g.changes.length === 0
            ? "0"
            : `${g.changes.length}<ul>${g.changes
                .slice(0, 8)
                .map((c) => `<li>${escapeHtml(c.kind)}: ${escapeHtml(c.detail)}</li>`)
                .join("")}</ul>`;
      // #9647: título/arte de destaque trocado ou reposicionado — consequência, não conta.
      const cascades = g.cascades?.length ? ` <small>(+${g.cascades.length} em cascata, não contam)</small>` : "";
      return `<tr><td>${escapeHtml(name)}${g.baseline ? ` <small>(${escapeHtml(g.baseline)})</small>` : ""}</td><td>${status}${cascades}</td></tr>`;
    })
    .join("\n");
  // #9641: sequência da meta da #7972 + inclusões (meta intermediária) + cortes (fora da contagem).
  const streakLine = series
    ? `<p>Sequência sem modificação: <strong>${series.consecutive_zero}/${STREAK_GOAL}</strong> · sem inclusão: ${series.consecutive_zero_inclusions} · média de inclusões (últimas 10): ${
        series.avg_inclusions_last_10 === null ? "n/d" : series.avg_inclusions_last_10.toFixed(1).replace(".", ",")
      }</p>`
    : "";
  const ITEM_LIST_MAX = 12;
  const itemList = (items: readonly { section: string; title: string }[]) =>
    `<ul>${items
      .slice(0, ITEM_LIST_MAX)
      .map((it) => `<li>${escapeHtml(it.section)}: ${escapeHtml(it.title)}</li>`)
      .join("")}${items.length > ITEM_LIST_MAX ? `<li>+${items.length - ITEM_LIST_MAX}</li>` : ""}</ul>`;
  const inclusions =
    m.inclusions === null
      ? `<p>Inclusões: <em>não medidas (newsletter sem baseline)</em></p>`
      : m.inclusions.length === 0
        ? `<p>Inclusões: 0</p>`
        : `<p>Inclusões: <strong>${m.inclusions.length}</strong></p>${itemList(m.inclusions)}`;
  const cuts = `<p>Cortes ${m.cuts_counted ? "(contados como modificação)" : "(não contam — decisão de 01/10/2026, #7972)"}: ${m.cuts.length}</p>`;
  return `
  <h2>Modificações manuais (#9357)</h2>
  <p><strong>${verdict}</strong> — baseline: ${escapeHtml(m.baseline_status)}</p>
  ${streakLine}
  ${inclusions}
  ${cuts}
  <table><tbody>${rows}</tbody></table>`;
}

/**
 * Fail-soft: a métrica nunca derruba o relatório. A série (#9641) é medida à
 * parte — falhar nela só tira a linha de sequência, não a seção da edição.
 */
function loadManualEdits(editionDir: string, edition: string): { edits: EditionManualEdits; series: SeriesSummary | null } | null {
  let edits: EditionManualEdits;
  try {
    edits = computeEditionManualEdits(editionDir, edition);
  } catch (err) {
    console.warn(`[send-edition-report] métrica de modificações manuais falhou (#9357): ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
  try {
    return { edits, series: trailingSeriesSummary(editionsRootOf(editionDir), edits) };
  } catch (err) {
    console.warn(`[send-edition-report] série de modificações manuais falhou (#9641): ${err instanceof Error ? err.message : String(err)}`);
    return { edits, series: null };
  }
}

// ---------------------------------------------------------------------------
// JSON summary builder
// ---------------------------------------------------------------------------

export function buildSummary(
  edition: string,
  stageDoc: StageStatusDoc,
  highlights: HighlightSummary[],
  published: PublishedNewsletter | null,
  social: PublishedSocial | null,
  warningsCount: number,
  errorsCount: number,
  studioReportUrl: string | null = null, // #3714
): ReportSummary {
  const stages: StageSummary[] = stageDoc.rows.map((r) => ({
    stage: r.stage,
    label: STAGE_LABELS[r.stage] ?? `Stage ${r.stage}`,
    status: r.status,
    duration_ms: r.duration_ms ?? 0,
    ...(r.pipeline_ms ? { pipeline_ms: r.pipeline_ms } : {}),
    models: r.models ?? [],
  }));
  // #1609: total reflete tempo de pipeline (sem aguardo de gate), consistente
  // com o HTML report. Fallback pra duration_ms em edições pré-#1517.
  const totalMs = stages.reduce((a, s) => a + rowPipelineMs(s), 0);

  return {
    edition,
    total_duration_ms: totalMs,
    stages,
    highlights,
    newsletter_status: published?.status ?? "not_available",
    social_posts: (social?.posts ?? []).map((p) => ({
      platform: p.platform ?? "unknown",
      destaque: p.destaque ?? "unknown",
      status: p.status ?? "unknown",
    })),
    warnings_count: warningsCount,
    errors_count: errorsCount,
    brave_credits: computeBraveCreditStats(edition), // #1558
    studio_report_url: studioReportUrl, // #3714
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

/** Converte um path absoluto pra relativo a `ROOT`, sempre "/"-separado —
 * formato exigido por `ReportRegistryInput.htmlPath` (#3714, portável entre
 * OSes/máquinas via o junction `data/` do OneDrive). */
function toRepoRelativePosix(absPath: string): string {
  const rel = absPath.startsWith(ROOT) ? absPath.slice(ROOT.length) : absPath;
  return rel.replace(/^[\\/]+/, "").split("\\").join("/");
}

/**
 * #1950: escreve o HTML do relatório + o manifest md5 (.edition-report-md5.txt).
 * Ponto ÚNICO desse contrato (#1579 edition-report-not-rewritten) — usado tanto
 * pelo `main()` (caminho --out) quanto por `writeEditionReport` (refresh-dedup),
 * pra os dois nunca divergirem nos bytes/manifest.
 *
 * #3714: também registra o relatório na superfície de Relatórios do Studio
 * (`registerReport`, file-based, fail-soft) sempre que `edition` é passado —
 * ambos os call sites (`main()` e `writeEditionReport`) sempre têm a edição
 * disponível, então o registro cobre incondicionalmente todo caminho que
 * produz `edition-report.html`. Substitui o antigo draft de e-mail (#3714,
 * decisão do editor 260720) — este script nunca criou o draft diretamente
 * (isso é `orchestrator-stage-6.md` 6b-8), então aqui só cabia adicionar o
 * registro; a remoção do `create_draft` é no agent prompt.
 *
 * **#4478: `notify` propaga pro `registerReport`.** O Stage 6 chama este
 * script 2× pro MESMO id (`edicao-{AAMMDD}`): 6b-6 gera o HTML só pra
 * satisfazer o invariante de conclusão do stage ("descartável" no doc do
 * orchestrator, não é o que o editor lê) e 6b-8 regenera de novo como
 * ÚLTIMO passo do pipeline. `orchestrator-stage-6.md` 6b-6 passa `notify:
 * false` (via `--no-email` no CLI) — redundante desde o #7960 abaixo, mas
 * inofensivo.
 *
 * **#7960 (item 4 da #7957): default virou `false`.** Antes, default `true`
 * preservava o comportamento de #4475 (todo registro dispara e-mail) — a
 * tabela de severidade do editor (#7957) reclassificou o relatório de
 * edição como "Studio /relatorios, sem e-mail". Nem 6b-6 nem 6b-8 passam
 * `notify` explicitamente hoje, então nenhum dos dois notifica mais.
 */
export function writeReportFile(
  editionDir: string,
  outPath: string,
  html: string,
  edition?: string,
  notify = false,
): { md5: string; absOut: string; registered: boolean } {
  const absOut = resolve(ROOT, outPath);
  mkdirSync(dirname(absOut), { recursive: true });
  writeFileSync(absOut, html, "utf8");
  const md5 = createHash("md5").update(html).digest("hex");
  const manifestPath = resolve(editionDir, "_internal", ".edition-report-md5.txt");
  mkdirSync(dirname(manifestPath), { recursive: true });
  writeFileSync(manifestPath, md5 + "\n", "utf8");
  let registered = true;
  if (edition) {
    const result = registerReport(
      ROOT,
      {
        kind: "edicao",
        sessionId: edition,
        title: `diar.ia.br — relatório de edição ${edition}`,
        htmlPath: toRepoRelativePosix(absOut),
      },
      undefined,
      notify,
    );
    registered = result.ok;
    if (!result.ok) {
      process.stderr.write(`[send-edition-report] warn: registro no Studio falhou (#3714): ${result.error}\n`);
    }
  }
  return { md5, absOut, registered };
}

/**
 * #1950: gera + escreve o edition-report.html (+ manifest md5), reutilizável
 * fora do CLI. Usado pelo `refresh-dedup` pra garantir o relatório quando a
 * edição foi publicada manualmente / Stage 4 interrompido (o relatório é o
 * último passo do Stage 4 e era pulado nesses casos — caso 260608).
 * Retorna o md5 do HTML escrito. Lança se o editionDir não existir.
 *
 * **#4478 achado 1 (defesa em profundidade): `notify` propaga pro
 * `writeReportFile`/`registerReport`.** Testes que exercitam este caminho
 * com um `rootDir`/`editionDir` fake podem passar `notify: false`
 * explicitamente — relevante quando `notify` disparava e-mail via Gmail por
 * default; desde o #7960 `registerReport` delega a
 * `notifyEditor({severity: "info"})`, que nunca toca Gmail/credenciais.
 *
 * **#7960 (item 4 da #7957): default virou `false`** — mesma mudança de
 * `writeReportFile` acima. `refresh-dedup.ts::ensureEditionReport` (único
 * caller de produção) não passa `notify`, então também para de notificar;
 * o relatório de edição publicada manualmente continua gerado e visível em
 * `/relatorios`, só o e-mail que some (tabela de severidade do #7957).
 */
export function writeEditionReport(
  edition: string,
  editionDir: string,
  outPath: string,
  notify = false,
): { md5: string; outPath: string; registered: boolean } {
  if (!existsSync(editionDir)) {
    throw new Error(`edition dir não encontrado: ${editionDir}`);
  }
  const stageDoc = loadDoc(editionDir, edition);
  const published = loadPublished(editionDir);
  const social = loadSocial(editionDir);
  const { warnings, errors } = loadRunLogEntries(edition, stageDoc.run_started_at);
  const braveCredits = computeBraveCreditStats(edition);
  const manualEdits = loadManualEdits(editionDir, edition);
  const html = renderHtmlReport(
    edition,
    stageDoc,
    published,
    social,
    warnings,
    errors,
    braveCredits,
    loadSocialPreviewUrl(editionDir),
    loadNewsletterUrl(editionDir), // #3466
    manualEdits?.edits ?? null, // #9357
    manualEdits?.series ?? null, // #9641
  );
  const { md5, absOut, registered } = writeReportFile(editionDir, outPath, html, edition, notify);
  return { md5, outPath: absOut, registered };
}

async function main(): Promise<void> {
  const { values } = parseArgs(process.argv.slice(2));
  const edition = values["edition"];
  const editionDirRaw = values["edition-dir"];
  const outPath = values["out"]; // #1579: opcional, default = stdout
  // #4478/#7960: `--no-email` continua ACEITA (compat de CLI — chamadores
  // existentes, ex: orchestrator-stage-6.md 6b-6, ainda a passam) mas virou
  // NO-OP desde o #7960 (item 4 da #7957): `writeReportFile` já nunca
  // notifica por e-mail por default (tabela de severidade do editor
  // classifica o relatório de edição como "Studio /relatorios, sem e-mail")
  // — não há mais distinção de comportamento entre passar ou não a flag.

  if (!edition || !editionDirRaw) {
    console.error(
      "Uso: send-edition-report.ts --edition AAMMDD --edition-dir data/editions/AAMMDD/ [--out _internal/edition-report.html] [--no-email]",
    );
    process.exit(2);
  }

  const editionDir = resolve(ROOT, editionDirRaw);
  if (!existsSync(editionDir)) {
    console.error(`[send-edition-report] edition dir nao encontrado: ${editionDir}`);
    process.exit(1);
  }

  // Load all data
  const stageDoc = loadDoc(editionDir, edition);
  const highlights = loadHighlights(editionDir);
  const published = loadPublished(editionDir);
  const social = loadSocial(editionDir);
  const { warnings, errors } = loadRunLogEntries(
    edition,
    stageDoc.run_started_at,
  );

  const braveCredits = computeBraveCreditStats(edition); // #1558
  const manualEdits = loadManualEdits(editionDir, edition); // #9357
  const html = renderHtmlReport(
    edition,
    stageDoc,
    published,
    social,
    warnings,
    errors,
    braveCredits,
    loadSocialPreviewUrl(editionDir), // #1739
    loadNewsletterUrl(editionDir), // #3466
    manualEdits?.edits ?? null, // #9357
    manualEdits?.series ?? null, // #9641
  );

  // #1579: quando --out passado, escreve arquivo + grava manifest com md5
  // pra invariant edition-report-not-rewritten poder verificar que quem
  // consome o arquivo downstream (#3714: o registro na superfície de
  // Relatórios do Studio — antes era o draft de Gmail, caso 260529:
  // orchestrator reescreveu htmlBody com narrativa custom em vez de ler o
  // arquivo) usa os mesmos bytes gerados aqui.
  // #3714: writeReportFile já registra na superfície do Studio (fail-soft,
  // file-based) quando `edition` é passado — a URL sai também no summary
  // JSON (stderr) como `studio_report_url`, pro caller (orchestrator-stage-6)
  // imprimir no resumo final em vez do antigo draft de Gmail.
  let registered = false;
  if (outPath) {
    // #7960: `notify` fixo em `false` — ver nota acima sobre `--no-email`
    // ter virado no-op (o default de `writeReportFile` já é `false`; passar
    // explícito aqui documenta a intenção em vez de depender do default).
    const result = writeReportFile(editionDir, outPath, html, edition, false);
    registered = result.registered;
    process.stderr.write(`[send-edition-report] wrote ${result.absOut} (md5: ${result.md5.slice(0, 8)})\n`);
  } else {
    process.stdout.write(html);
  }

  // #3714: URL só existe quando o arquivo foi de fato escrito E registrado
  // (`--out` passado + `registerReport` retornou `ok`) — sem `--out`, nada
  // foi persistido em disco; com `--out` mas registro falho, a URL levaria
  // a um 404 no Studio (achado do self-review, #573: nunca afirmar estado
  // externo sem checar o resultado real da operação).
  const studioReportUrl = registered
    ? `http://127.0.0.1:${process.env.STUDIO_PORT ?? "4174"}/relatorios/${reportId("edicao", edition)}`
    : null;

  // JSON summary to stderr
  const summary = buildSummary(
    edition,
    stageDoc,
    highlights,
    published,
    social,
    warnings.length,
    errors.length,
    studioReportUrl,
  );
  process.stderr.write(JSON.stringify(summary, null, 2) + "\n");
}

if (isMainModule(import.meta.url)) {
  runMain(main);
}
