#!/usr/bin/env npx tsx
/**
 * page-usage-report.ts (#15967, fatia interna) — relatório de uso das páginas
 * do Studio a partir de `data/studio-pageviews.jsonl`: visitas por rota nas
 * janelas de 30/60/90 dias e data da última visita. Rotas sem visita só
 * aparecem com zeros se vierem em `--known` (lista separada por vírgula).
 *
 * Fatia externa (#15967): `--external export.json` soma os Workers públicos a
 * partir da exportação do Analytics Engine (consulta em docs/page-usage-tracking.md).
 * Só visita humana conta; `--since AAAA-MM-DD` é o início da coleta e, sem 60 dias
 * de coleta, o marcador de remoção fica `indeterminado`.
 *
 * Uso: npx tsx scripts/page-usage-report.ts [--api] [--known /a,/b] [--json] [--now ISO]
 *        [--external export.json] [--since AAAA-MM-DD]
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, isMainModule } from "./lib/cli-args.ts";
import { pageviewsPath, type PageviewRecord } from "./lib/studio-pageviews.ts";
import { buildExternalReport, formatExternal, parseExternal } from "./lib/page-usage-external.ts";

export interface RouteUsage {
  route: string;
  d30: number;
  d60: number;
  d90: number;
  total: number;
  last: string | null;
}

const DAY = 86_400_000;

/** Lê o log; linhas inválidas são ignoradas. Arquivo ausente = lista vazia. */
export function readPageviews(file: string): PageviewRecord[] {
  if (!existsSync(file)) return [];
  const out: PageviewRecord[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line) as PageviewRecord;
      if (typeof r.route === "string" && typeof r.ts === "string" && !Number.isNaN(Date.parse(r.ts))) out.push(r);
    } catch {
      /* linha truncada/corrompida */
    }
  }
  return out;
}

export function buildReport(
  records: PageviewRecord[],
  now: Date,
  opts: { includeApi?: boolean; known?: string[] } = {},
): RouteUsage[] {
  const map = new Map<string, RouteUsage>();
  for (const k of opts.known ?? []) map.set(k, { route: k, d30: 0, d60: 0, d90: 0, total: 0, last: null });
  for (const r of records) {
    if (r.kind === "api" && !opts.includeApi) continue;
    const t = Date.parse(r.ts);
    const age = now.getTime() - t;
    if (age < 0) continue;
    const u = map.get(r.route) ?? { route: r.route, d30: 0, d60: 0, d90: 0, total: 0, last: null };
    u.total++;
    if (age <= 30 * DAY) u.d30++;
    if (age <= 60 * DAY) u.d60++;
    if (age <= 90 * DAY) u.d90++;
    if (!u.last || t > Date.parse(u.last)) u.last = new Date(t).toISOString();
    map.set(r.route, u);
  }
  return [...map.values()].sort((a, b) => b.d30 - a.d30 || b.total - a.total || a.route.localeCompare(b.route));
}

export function formatReport(rows: RouteUsage[]): string {
  const lines = ["rota\t30d\t60d\t90d\tultima_visita"];
  for (const r of rows) lines.push(`${r.route}\t${r.d30}\t${r.d60}\t${r.d90}\t${r.last ? r.last.slice(0, 10) : "nunca"}`);
  return lines.join("\n");
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const now = args.values["now"] ? new Date(args.values["now"]) : new Date();
  const known = args.values["known"] ? args.values["known"].split(",").filter(Boolean) : [];
  const rows = buildReport(readPageviews(pageviewsPath(root)), now, { includeApi: args.flags.has("api"), known });
  const extFile = args.values["external"];
  if (!extFile) {
    console.log(args.flags.has("json") ? JSON.stringify(rows, null, 2) : formatReport(rows));
    return;
  }
  const since = args.values["since"] ? new Date(args.values["since"]) : null;
  if (since && Number.isNaN(since.getTime())) throw new Error(`--since inválido: ${args.values["since"]}`);
  const parsed = parseExternal(JSON.parse(readFileSync(resolve(extFile), "utf8")));
  const external = buildExternalReport(parsed.rows, now, { coverageSince: since });
  if (args.flags.has("json")) {
    console.log(JSON.stringify({ internal: rows, external, skippedExternalRows: parsed.skipped }, null, 2));
    return;
  }
  console.log("## Studio (interno)\n" + formatReport(rows));
  console.log("\n## Workers publicos (externo, so visita humana)\n" + formatExternal(external));
  if (parsed.skipped) console.log(`\naviso: ${parsed.skipped} linha(s) da exportacao descartada(s) por formato invalido`);
}

if (isMainModule(import.meta.url)) main();
