/** #15967: local + Workers usage, with explicit collection coverage.
 * npx tsx scripts/page-usage-report.ts [--fetch-external] [--external-json FILE]
 * Coverage file: data/page-usage-coverage.json, {"studio":"ISO deployment date", ...}.
 * Dates must be recorded only AFTER verifying collection in that deployment.
 */
import { existsSync, readFileSync, readdirSync, mkdirSync, writeFileSync, renameSync } from "node:fs";
import { join, relative } from "node:path";
import { isMainModule, parseArgs } from "./lib/cli-args.ts";
import { RETROSPECTIVAS_PUBLICADAS } from "./lib/shared/retrospectiva-index.ts";
import type { UsageEvent } from "./lib/shared/page-usage.ts";

export interface UsageRow extends UsageEvent { count?: number; panel?: string; }
export interface Page { surface: string; path: string; kind: UsageEvent["kind"]; }
const DAY = 86400000;
export function usageReport(pages: Page[], events: UsageRow[], starts: Record<string, string>, now = Date.now()) {
  const unique = new Map(pages.map(p => [`${p.surface}\0${p.path}\0${p.kind}`, p]));
  for (const e of events) unique.set(`${e.surface}\0${e.path}\0${e.kind}`, { surface: e.surface, path: e.path, kind: e.kind });
  return [...unique.values()].map(page => {
    const rows = events.filter(e => e.surface === page.surface && e.path === page.path && e.kind === page.kind && Date.parse(e.timestamp) <= now);
    const human = rows.filter(e => e.visitor === "human");
    const count = (days: number, visitor: string) => rows.filter(e => e.visitor === visitor && Date.parse(e.timestamp) >= now - days * DAY).reduce((n, e) => n + (e.count ?? 1), 0);
    const start = Date.parse(starts[page.surface] ?? "");
    const coverageDays = Number.isFinite(start) && start <= now ? Math.floor((now - start) / DAY) : 0;
    const origins: Record<string, number> = {};
    for (const e of human.filter(e => Date.parse(e.timestamp) >= now - 90 * DAY)) origins[e.origin] = (origins[e.origin] ?? 0) + (e.count ?? 1);
    const panels = [...new Set(rows.map(e => e.panel).filter(Boolean))];
    return { ...page, human30: count(30, "human"), human60: count(60, "human"), human90: count(90, "human"), bot90: count(90, "bot"), unknown90: count(90, "unknown"), lastHumanVisit: human.map(e => e.timestamp).sort().at(-1) ?? null, lastVisit: rows.map(e => e.timestamp).sort().at(-1) ?? null, origins, panels, coverageDays, window90Complete: coverageDays >= 90, candidate: page.kind === "page" && (!page.path.includes(":") || (page.surface === "studio" && ["/edicao/:id", "/revisao/:id", "/relatorios/:id"].includes(page.path))) && coverageDays >= 60 && count(60, "human") === 0 && count(60, "unknown") === 0, warning: coverageDays < 60 ? "coleta insuficiente: não decidir remoção" : "candidatura exige validar cobertura, origem e necessidade editorial; nunca remover automaticamente" };
  }).sort((a,b) => a.surface.localeCompare(b.surface) || a.path.localeCompare(b.path));
}

export function pageInventory(root: string): Page[] {
  const pages: Page[] = [];
  const add = (surface: string, path: string) => pages.push({ surface, path, kind: "page" });
  for (const name of readdirSync(join(root, "workers"))) {
    if (["infra-watchdog", "linkedin-cron", "kit-events"].includes(name)) continue;
    if (name === "meta-leads") { pages.push({ surface: name, path: "/webhook", kind: "api" }); continue; }
    if (name === "draft") { add(name, "/:preview"); continue; }
    add(name, "/");
    const dir = join(root, "workers", name, "public");
    function walk(path: string) {
      if (!existsSync(path)) return;
      for (const entry of readdirSync(path, { withFileTypes: true })) {
        const full = join(path, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith(".html")) {
          let route = "/" + relative(dir, full).replaceAll("\\", "/");
          route = route.replace(/\/index\.html$/, "").replace(/\.html$/, "").replace(/\/$/, "");
          add(name, route || "/");
        }
      }
    }
    walk(dir);
  }
  for (const path of ["/jogar", "/jogar/arquivo", "/jogar/quiz", "/jogar/gate", "/embed", "/leaderboard", "/vote", "/set-name", "/confirm-merge"]) add("poll", path);
  for (const path of ["/gate"]) add("cursos", path);
  add("diaria-dashboard", "/studio");
  for (const slug of RETROSPECTIVAS_PUBLICADAS) add("retrospectiva", "/" + slug);
  for (const entry of readdirSync(join(root, "scripts/studio-ui/public"))) {
    if (!entry.endsWith(".html")) continue;
    if (!["edicao.html", "revisao.html"].includes(entry)) add("studio", entry === "index.html" ? "/" : "/" + entry.slice(0,-5));
  }
  for (const path of ["/edicao/:id", "/revisao/:id", "/relatorios/:id", "/painel/diaria", "/painel/clarice", "/painel/tokens", "/painel/anuncios", "/painel/anuncios/inscritos"]) add("studio", path);
  return pages;
}
/** Weighted counts preserve Analytics Engine sampling weights. Query groups by
 * hour to retain 30/60/90 boundaries and latest event timestamps. */
export const EXTERNAL_SQL = `SELECT blob1 AS surface, blob2 AS path, blob3 AS visitor, blob4 AS origin, blob5 AS kind, toStartOfInterval(timestamp, INTERVAL '1' HOUR) AS hour, max(timestamp) AS timestamp, SUM(_sample_interval) AS count FROM page_usage WHERE timestamp >= NOW() - INTERVAL '90' DAY GROUP BY surface, path, visitor, origin, kind, hour LIMIT ALL FORMAT JSON`;
export async function fetchExternal(fetchImpl = fetch): Promise<UsageRow[]> {
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = process.env.CLOUDFLARE_ANALYTICS_TOKEN;
  if (!account || !token) throw new Error("CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_ANALYTICS_TOKEN (Account Analytics Read) required");
  const response = await fetchImpl(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}/analytics_engine/sql`, { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: EXTERNAL_SQL, signal: AbortSignal.timeout(30000) });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Analytics query failed: HTTP ${response.status}; external coverage unavailable`);
  }
  return parseExternal(await response.json());
}
export function parseExternal(raw: unknown): UsageRow[] {
  const data = (raw as { data?: unknown }).data;
  if (!Array.isArray(data)) throw new Error("Invalid Analytics Engine response; refusing empty external report");
  return data.map((e: any) => {
    if (typeof e.surface !== "string" || typeof e.path !== "string" || !["human", "bot", "unknown"].includes(e.visitor) || !["page", "api", "tab"].includes(e.kind) || !Number.isFinite(Number(e.count)) || Number(e.count) < 0) throw new Error("Invalid analytics row");
    const timestamp = new Date(e.timestamp.replace(" ", "T") + (/[zZ]|[+-]\d\d:\d\d$/.test(e.timestamp) ? "" : "Z")).toISOString();
    return { surface: e.surface, path: e.path, visitor: e.visitor, origin: e.origin, kind: e.kind, timestamp, count: Number(e.count) };
  });
}
export function mergeExternal(previous: UsageRow[], fresh: UsageRow[], now = Date.now()): UsageRow[] {
  const rows = new Map<string, UsageRow>();
  for (const e of [...previous, ...fresh]) {
    if (Date.parse(e.timestamp) < now - 91 * DAY) continue;
    const hour = new Date(e.timestamp).toISOString().slice(0, 13);
    rows.set(JSON.stringify([e.surface, e.path, e.visitor, e.origin, e.kind, hour]), e);
  }
  return [...rows.values()];
}
export async function main() {
  const { values, flags } = parseArgs(process.argv.slice(2));
  const root = process.cwd();
  const log = join(root, "data/studio-pageviews.jsonl");
  const events: UsageRow[] = [];
  if (existsSync(log)) for (const line of readFileSync(log, "utf8").split("\n").filter(Boolean)) {
    try { events.push(JSON.parse(line)); } catch { throw new Error("Malformed local log: coverage cannot be trusted"); }
  }
  const archive = join(root, "data/page-usage-external.json");
  let external: UsageRow[] = existsSync(archive) ? JSON.parse(readFileSync(archive, "utf8")) : [];
  let externalAvailable = false;
  if (flags.has("fetch-external")) { external = mergeExternal(external, await fetchExternal()); externalAvailable = true; }
  if (values["external-json"]) { external = mergeExternal(external, parseExternal(JSON.parse(readFileSync(values["external-json"], "utf8")))); externalAvailable = true; }
  if (externalAvailable) {
    mkdirSync(join(root, "data"), { recursive: true });
    writeFileSync(archive + ".tmp", JSON.stringify(external)); renameSync(archive + ".tmp", archive);
  }
  events.push(...external);
  const coveragePath = join(root, "data/page-usage-coverage.json");
  const starts = existsSync(coveragePath) ? JSON.parse(readFileSync(coveragePath, "utf8")) : {};
  if (!externalAvailable) for (const key of Object.keys(starts)) if (key !== "studio") delete starts[key];
  if (!existsSync(log)) delete starts.studio;
  console.log(JSON.stringify({ generatedAt: new Date().toISOString(), externalAvailable, notes: ["human = browser heuristic, not verified identity; bots may spoof browsers", "API counts include automatic polling", "inventory of dynamic/KV-only pages must be checked before removal", "90-day external history limited to Analytics Engine three-month retention", "zero traffic without verified collection coverage never proves disuse"], pages: usageReport(pageInventory(root), events, starts) }, null, 2));
}
if (isMainModule(import.meta.url)) main().catch(e => { console.error(e.message); process.exitCode = 1; });
