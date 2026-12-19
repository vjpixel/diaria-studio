#!/usr/bin/env npx tsx
/**
 * page-usage-report.ts (#15967, fatia interna) — relatório de uso das páginas
 * do Studio a partir de `data/studio-pageviews.jsonl`: visitas por rota nas
 * janelas de 30/60/90 dias e data da última visita. Rotas sem visita só
 * aparecem com zeros se vierem em `--known` (lista separada por vírgula).
 *
 * Uso: npx tsx scripts/page-usage-report.ts [--api] [--known /a,/b] [--json] [--now ISO]
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, isMainModule } from "./lib/cli-args.ts";
import { pageviewsPath, type PageviewRecord } from "./studio-ui/studio-pageviews.ts";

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
  console.log(args.flags.has("json") ? JSON.stringify(rows, null, 2) : formatReport(rows));
}

if (isMainModule(import.meta.url)) main();
