/**
 * scripts/lib/social-scoreboard.ts (#16966, épica #16841) — placar mensal de
 * seguidores (7 redes) e de assinantes ativos do Kit. Núcleo puro: quem lê os
 * arquivos é `scripts/studio-ui/studio-ads.ts`.
 *
 * Base do mês M = leitura do último dia de M-1; fechamento = a do último dia de
 * M. Aceita leitura até `CLOSING_TOLERANCE_DAYS` antes (a data sai na linha).
 * Sem leitura, o campo é `null`, nunca 0, e o total das redes também.
 */

import { followerSamplePage, DEFAULT_FOLLOWER_PAGE, type SocialFollowerSample, type SocialPlatform } from "./social-followers.ts";

/** 1ª base é 31/12/2026, então dezembro é o 1º mês que o placar lista. */
export const SCOREBOARD_FIRST_MONTH = "2026-12";
export const CLOSING_TOLERANCE_DAYS = 3;
/** Metas da épica #16841 (24/12/2026), em pontos percentuais por mês. */
export const SOCIAL_GOAL_PCT = 10;
export const SOCIAL_FLOOR_PCT = 5;
export const SOCIAL_FLOOR_MIN = 10;
export const NEWSLETTER_GOAL_PCT = 5;

export const SCOREBOARD_LABELS: Record<SocialPlatform, string> = {
  linkedin: "LinkedIn",
  instagram: "Instagram",
  tiktok: "TikTok",
  youtube: "YouTube",
  facebook: "Facebook",
  threads: "Threads",
  x: "X",
};

export interface ScoreboardReading {
  date: string;
  count: number;
  /** De onde saiu o número (`API`, `manual: …`). */
  origin: string;
}

export type ScoreboardSeries = Partial<Record<SocialPlatform, ScoreboardReading[]>>;

export interface ScoreboardRow {
  channel: string;
  label: string;
  base: ScoreboardReading | null;
  current: ScoreboardReading | null;
  growth: number | null;
  /** Ganho pedido no mês; `null` sem base. */
  goal: number | null;
  /** `null` sem base, e sempre na newsletter e no total (piso é por rede). */
  floor: number | null;
}

export interface ScoreboardMonth {
  month: string;
  /** `false` enquanto o mês não acabou: `current` é a última leitura, não o fechamento. */
  closed: boolean;
  rows: ScoreboardRow[];
  /** Soma das redes; campo `null` quando falta a leitura de alguma (`missing`). */
  total: { base: number | null; current: number | null; growth: number | null; goal: number | null; missing: string[] };
  newsletter: ScoreboardRow;
}

/** Leituras de cada rede no JSONL de seguidores (Facebook: só a página `diaria`). @pure */
export function seriesFromSamples(samples: readonly SocialFollowerSample[]): ScoreboardSeries {
  const out: ScoreboardSeries = {};
  for (const s of samples) {
    if (followerSamplePage(s) !== DEFAULT_FOLLOWER_PAGE) continue;
    (out[s.platform] ??= []).push({
      date: s.date,
      count: s.followersCount,
      origin: s.source === "manual" ? `manual: ${s.origin}` : "API",
    });
  }
  return out;
}

/** Linhas de `data/youtube-analytics/channel.jsonl`; dia sem `subscriberCount` não conta (e não é erro). @pure */
export function youtubeReadingsFromJsonl(content: string): { readings: ScoreboardReading[]; invalidLines: number[] } {
  const readings: ScoreboardReading[] = [];
  const invalidLines: number[] = [];
  content.split("\n").forEach((line, i) => {
    if (!line.trim()) return;
    let o: { date?: unknown; subscriberCount?: unknown } | null = null;
    try {
      o = JSON.parse(line);
    } catch {
      // cai no `invalidLines` abaixo
    }
    if (typeof o?.date !== "string") invalidLines.push(i + 1);
    else if (typeof o.subscriberCount === "number") readings.push({ date: o.date, count: o.subscriberCount, origin: "API" });
  });
  return { readings, invalidLines };
}

function addDaysIso(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function lastDayOfMonth(month: string): string {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}

function nextMonth(month: string): string {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 7);
}

/** Última leitura em `[from, to]`; empate no dia: a última gravada vence. */
function latestIn(readings: readonly ScoreboardReading[], from: string, to: string): ScoreboardReading | null {
  let best: ScoreboardReading | null = null;
  for (const r of readings) {
    if (r.date >= from && r.date <= to && (!best || r.date >= best.date)) best = r;
  }
  return best;
}

/** Inteiro antes de dividir: `200 * 0.1` em float não pode virar um `ceil` a mais. */
const pctCeil = (base: number, pct: number): number => Math.ceil((base * pct) / 100);

function buildRow(
  channel: string,
  label: string,
  readings: readonly ScoreboardReading[],
  month: string,
  closed: boolean,
  goalPct: number,
  withFloor: boolean,
): ScoreboardRow {
  const end = lastDayOfMonth(month);
  const baseDay = addDaysIso(`${month}-01`, -1);
  const base = latestIn(readings, addDaysIso(baseDay, -CLOSING_TOLERANCE_DAYS), baseDay);
  const from = closed ? addDaysIso(end, -CLOSING_TOLERANCE_DAYS) : `${month}-01`;
  const current = latestIn(readings, from, end);
  return {
    channel,
    label,
    base,
    current,
    growth: base && current ? current.count - base.count : null,
    goal: base ? pctCeil(base.count, goalPct) : null,
    floor: base && withFloor ? Math.max(pctCeil(base.count, SOCIAL_FLOOR_PCT), SOCIAL_FLOOR_MIN) : null,
  };
}

export function buildScoreboardMonth(
  series: ScoreboardSeries,
  newsletter: readonly ScoreboardReading[],
  month: string,
  today: string,
): ScoreboardMonth {
  const closed = today > lastDayOfMonth(month);
  const rows = (Object.keys(SCOREBOARD_LABELS) as SocialPlatform[]).map((p) =>
    buildRow(p, SCOREBOARD_LABELS[p], series[p] ?? [], month, closed, SOCIAL_GOAL_PCT, true),
  );
  const sum = (pick: (r: ScoreboardRow) => number | null): number | null =>
    rows.every((r) => pick(r) != null) ? rows.reduce((a, r) => a + (pick(r) as number), 0) : null;
  const base = sum((r) => r.base?.count ?? null);
  return {
    month,
    closed,
    rows,
    total: {
      base,
      current: sum((r) => r.current?.count ?? null),
      growth: sum((r) => r.growth),
      goal: base == null ? null : pctCeil(base, SOCIAL_GOAL_PCT),
      missing: rows.filter((r) => r.growth == null).map((r) => r.label),
    },
    newsletter: buildRow("newsletter", "Newsletter (ativos no Kit)", newsletter, month, closed, NEWSLETTER_GOAL_PCT, false),
  };
}

/** Do mês corrente até `SCOREBOARD_FIRST_MONTH`, mais recente primeiro. @pure */
export function buildScoreboard(series: ScoreboardSeries, newsletter: readonly ScoreboardReading[], today: string): ScoreboardMonth[] {
  const months: ScoreboardMonth[] = [];
  for (let m = SCOREBOARD_FIRST_MONTH; m <= today.slice(0, 7); m = nextMonth(m)) {
    months.push(buildScoreboardMonth(series, newsletter, m, today));
  }
  return months.reverse();
}
