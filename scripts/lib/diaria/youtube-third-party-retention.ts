/**
 * youtube-third-party-retention.ts (#15280, item d) — miolo puro da expiração
 * do dado de vídeos de OUTROS canais que o projeto lê pela YouTube Data API.
 *
 * As Developer Policies do YouTube API Services (III.E.4.d, "Non-Authorized
 * Data") não deixam guardar dado de terceiros por mais de 30 dias. Decisão do
 * editor no briefing de 11/12/2026: expirar em 30 dias, apagando ou reduzindo
 * a agregados sem título nem ID de vídeo.
 *
 * O que expira:
 *   - `_internal/youtube-title-research.json` e
 *     `_internal/youtube-title-research-roteiro.json` de cada edição
 *     (`scripts/youtube-title-research.ts`): REDUZIDOS a agregados (contagem,
 *     views somadas e medianas, canais distintos, termos do topo). Saem os
 *     vídeos (ID, título, canal). O arquivo fica com `status: "expired"`.
 *   - `data/youtube-capa-benchmark/{AAAA-MM-DD}/` (`scripts/youtube-capa-benchmark.ts`):
 *     APAGADO inteiro, porque guarda as miniaturas de terceiros (`thumbs/`,
 *     `sheets/`) além do JSON com títulos e IDs.
 *
 * A idade conta a partir da COLETA: `generated_at` do próprio arquivo; no
 * benchmark, o nome da pasta (data UTC da coleta) e depois o `generated_at`
 * do `benchmark.json`. Sem data legível, o chamador cai na data de
 * modificação do arquivo (nunca "não expira").
 *
 * I/O (varredura de `data/`, gravação, remoção) fica em
 * `scripts/expire-youtube-third-party-data.ts`.
 */

/** Janela de retenção das Developer Policies (III.E.4.d). */
export const THIRD_PARTY_RETENTION_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Data da coleta a partir de um ISO (`generated_at`) ou `AAAA-MM-DD`; `null` se ilegível. */
export function parseCollectedAt(raw: unknown): Date | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const s = raw.trim();
  // Só data (nome da pasta do benchmark): meia-noite UTC daquele dia.
  const isoDay = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  const d = isoDay ? new Date(`${s}T00:00:00Z`) : /^\d{4}-\d{2}-\d{2}T/.test(s) ? new Date(s) : null;
  if (!d || Number.isNaN(d.getTime())) return null;
  // `new Date("2026-02-31T00:00:00Z")` rola para março; recusa a data inexistente.
  if (isoDay && d.toISOString().slice(0, 10) !== s) return null;
  return d;
}

/**
 * Expirado quando passaram MAIS de `days` dias desde a coleta. Coleta no
 * futuro (relógio torto) nunca expira.
 */
export function isExpired(collectedAt: Date, now: Date, days = THIRD_PARTY_RETENTION_DAYS): boolean {
  return now.getTime() - collectedAt.getTime() > days * DAY_MS;
}

function median(nums: readonly number[]): number | null {
  if (!nums.length) return null;
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

export interface TitleResearchAggregates {
  videos: number;
  videos_pt: number;
  channels: number;
  views_total: number;
  views_median: number | null;
  duration_median_sec: number | null;
}

/** Agregados da pesquisa de títulos, sem título, ID nem nome de canal. */
export function aggregateTitleResearchVideos(videos: unknown): TitleResearchAggregates {
  const list = Array.isArray(videos) ? (videos as Record<string, unknown>[]).filter((v) => v && typeof v === "object") : [];
  const views = list.map((v) => v.views).filter((n): n is number => typeof n === "number" && Number.isFinite(n));
  const durations = list.map((v) => v.durationSec).filter((n): n is number => typeof n === "number" && Number.isFinite(n));
  const channels = new Set(list.map((v) => v.channel).filter((c): c is string => typeof c === "string" && c.length > 0));
  return {
    videos: list.length,
    videos_pt: list.filter((v) => typeof v.language === "string" && /^pt/i.test(v.language)).length,
    channels: channels.size,
    views_total: views.reduce((a, b) => a + b, 0),
    views_median: median(views),
    duration_median_sec: median(durations),
  };
}

/**
 * Versão reduzida de um arquivo de pesquisa de títulos: mantém o que é nosso
 * (edição, D1, queries, datas, status original) e os termos do topo, troca os
 * vídeos por agregados. Idempotente: arquivo já expirado volta igual.
 */
export function reduceTitleResearch(research: Record<string, unknown>, now: Date): Record<string, unknown> {
  if (research.status === "expired") return research;
  return {
    schema_version: research.schema_version ?? null,
    edition: research.edition ?? null,
    generated_at: research.generated_at ?? null,
    status: "expired",
    reason: `dado de vídeos de outros canais reduzido a agregados depois de ${THIRD_PARTY_RETENTION_DAYS} dias (YouTube API Services III.E.4.d, #15280)`,
    expired_at: now.toISOString(),
    original_status: research.status ?? null,
    d1: research.d1 ?? null,
    queries: Array.isArray(research.queries) ? research.queries : [],
    published_after: research.published_after ?? null,
    videos: [],
    aggregates: aggregateTitleResearchVideos(research.videos),
    top_terms: Array.isArray(research.top_terms) ? research.top_terms : [],
    warnings: [],
  };
}
