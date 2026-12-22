/**
 * page-usage-external.ts (#15967, fatia externa) — lê e agrega a exportação do
 * Analytics Engine dos Workers públicos (dataset `page_usage`, gravado por
 * `scripts/lib/shared/page-usage.ts`) para o `scripts/page-usage-report.ts`.
 *
 * Entrada: JSON (array, ou `{ data: [...] }` como devolve a SQL API) com uma
 * linha por superfície/path/classe/origem/dia. A consulta que gera isso está em
 * `docs/page-usage-tracking.md`. Sem chamada de rede aqui: o relatório nunca
 * consulta API paga nem exige credencial.
 */

export interface ExternalRow {
  surface: string;
  path: string;
  visitor: string;
  origin: string;
  /** Instante do início do dia (ISO). */
  day: string;
  visits: number;
}

export interface ExternalUsage {
  surface: string;
  path: string;
  d30: number;
  d60: number;
  d90: number;
  /** Visitas de classe `unknown` na janela de 90d (não contam como uso humano). */
  unclassified90: number;
  last: string | null;
  /** Origem mais frequente das visitas humanas (evita falso positivo de página só de e-mail/ads). */
  topOrigin: string | null;
  /** `sim`/`nao`; `indeterminado` enquanto a coleta tem menos de 60 dias. */
  removalCandidate: "sim" | "nao" | "indeterminado";
}

const DAY = 86_400_000;
const MIN_COLLECTION_DAYS = 60;

/** O AE devolve `YYYY-MM-DD HH:MM:SS` (UTC) sem `T`/`Z`; aceita também ISO. */
export function parseDay(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(raw) ? raw.replace(" ", "T") + "Z" : raw;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
}

/** Valida linha a linha; linha inválida é descartada e contada, nunca derruba o relatório. */
export function parseExternal(input: unknown): { rows: ExternalRow[]; skipped: number } {
  const list = Array.isArray(input)
    ? input
    : input && typeof input === "object" && Array.isArray((input as { data?: unknown }).data)
      ? (input as { data: unknown[] }).data
      : null;
  if (!list) throw new Error("Formato inválido: esperado array ou { data: [...] }");
  const rows: ExternalRow[] = [];
  let skipped = 0;
  for (const raw of list) {
    const r = (raw ?? {}) as Record<string, unknown>;
    const t = parseDay(r.day);
    const visits = Number(r.visits);
    if (
      typeof r.surface !== "string" ||
      typeof r.path !== "string" ||
      typeof r.visitor !== "string" ||
      t === null ||
      !Number.isFinite(visits) ||
      visits < 0
    ) {
      skipped++;
      continue;
    }
    rows.push({
      surface: r.surface,
      path: r.path,
      visitor: r.visitor,
      origin: typeof r.origin === "string" ? r.origin : "direct-or-unattributed",
      day: new Date(t).toISOString(),
      visits,
    });
  }
  return { rows, skipped };
}

export function buildExternalReport(
  rows: ExternalRow[],
  now: Date,
  opts: { coverageSince?: Date | null } = {},
): ExternalUsage[] {
  const map = new Map<string, ExternalUsage & { origins: Map<string, number> }>();
  const enough =
    opts.coverageSince != null && now.getTime() - opts.coverageSince.getTime() >= MIN_COLLECTION_DAYS * DAY;
  for (const r of rows) {
    const t = Date.parse(r.day);
    const age = now.getTime() - t;
    if (age < 0 || age > 90 * DAY) continue;
    const key = `${r.surface}\t${r.path}`;
    const u =
      map.get(key) ??
      ({
        surface: r.surface,
        path: r.path,
        d30: 0,
        d60: 0,
        d90: 0,
        unclassified90: 0,
        last: null,
        topOrigin: null,
        removalCandidate: "indeterminado",
        origins: new Map<string, number>(),
      } as ExternalUsage & { origins: Map<string, number> });
    map.set(key, u);
    if (r.visitor !== "human") {
      if (r.visitor === "unknown") u.unclassified90 += r.visits;
      continue;
    }
    u.d90 += r.visits;
    if (age <= 60 * DAY) u.d60 += r.visits;
    if (age <= 30 * DAY) u.d30 += r.visits;
    u.origins.set(r.origin, (u.origins.get(r.origin) ?? 0) + r.visits);
    if (r.visits > 0 && (!u.last || t > Date.parse(u.last))) u.last = r.day;
  }
  const out: ExternalUsage[] = [];
  for (const { origins, ...u } of map.values()) {
    const top = [...origins.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
    out.push({
      ...u,
      topOrigin: top ? top[0] : null,
      // Visita não classificada pode ser pessoa: nunca fechar "sim" com unclassified90 > 0 (#16006).
      removalCandidate: !enough ? "indeterminado" : u.d60 > 0 ? "nao" : u.unclassified90 > 0 ? "indeterminado" : "sim",
    });
  }
  return out.sort((a, b) => b.d30 - a.d30 || b.d90 - a.d90 || a.surface.localeCompare(b.surface) || a.path.localeCompare(b.path));
}

export function formatExternal(rows: ExternalUsage[]): string {
  const lines = ["superficie\tpath\t30d\t60d\t90d\tnao_classificado\tultima_visita\torigem\tcandidata_remocao"];
  for (const r of rows) {
    lines.push(
      [r.surface, r.path, r.d30, r.d60, r.d90, r.unclassified90, r.last ? r.last.slice(0, 10) : "nunca", r.topOrigin ?? "-", r.removalCandidate].join("\t"),
    );
  }
  return lines.join("\n");
}
