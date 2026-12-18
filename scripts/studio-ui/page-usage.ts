/** Local append-only telemetry. Never inspect bodies, cookies or subscriber IDs. */
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { hostname } from "node:os";
import type { IncomingMessage, ServerResponse } from "node:http";
import { classifyVisitor, usageOrigin, type UsageEvent } from "../lib/shared/page-usage.ts";

const PAGES = new Set(["/", "/index.html", "/edicao", "/revisao", "/triagem", "/rodada", "/apoios", "/caixas", "/utms", "/skills", "/tarefas", "/ads", "/assinantes", "/metricas", "/integracoes", "/relatorios", "/painel"]);
const TABS = new Set(["preview", "diff", "lint", "editor", "reviewed", "social", "newsletter", "html-final", "pesquisa", "aprovado", "categorized", "html-final-patronos"]);
export function studioUsagePath(path: string, vocabulary: ReadonlySet<string>): string | null {
  if (path === "/index.html") return "/";
  const parts = path.split("/").filter(Boolean);
  if (parts[0] === "api") return "/" + parts.map(p => vocabulary.has(p) ? p : ":id").join("/");
  if (!PAGES.has("/" + (parts[0] ?? "").replace(/\.html$/, "")) && path !== "/index.html") return null;
  return "/" + parts.map(p => vocabulary.has(p.replace(/\.html$/, "")) ? p.replace(/\.html$/, "") : ":id").join("/");
}
export function createStudioUsage(root: string, source: string) {
  // Only literal code tokens enter the vocabulary, never request input.
  const vocabulary = new Set(["api", ...[...PAGES].map(p => p.slice(1)), "index.html"]);
  for (const match of source.matchAll(/["'](\/(?:api|painel)\/[a-z0-9/_-]+)["']/g)) {
    for (const part of match[1].split("/")) if (part) vocabulary.add(part);
  }
  for (const match of source.replaceAll("\\/", "/").matchAll(/\/([a-z][a-z0-9-]*)(?=\/|\$)/g)) vocabulary.add(match[1]);
  const machine = createHash("sha256").update(hostname()).digest("hex").slice(0, 16);
  let warned = false;
  function write(event: UsageEvent & { panel?: string }) {
    try {
      mkdirSync(join(root, "data"), { recursive: true });
      appendFileSync(join(root, "data/studio-pageviews.jsonl"), JSON.stringify({ ...event, machine }) + "\n");
    } catch {
      if (!warned) { console.warn("[page-usage] local log unavailable; coverage incomplete"); warned = true; }
    }
  }
  return (req: IncomingMessage, res: ServerResponse): boolean => {
    let url: URL;
    try { url = new URL(req.url ?? "/", `http://${req.headers.host ?? "studio.local"}`); } catch { return false; }
    const base = { surface: "studio", timestamp: new Date().toISOString(), visitor: classifyVisitor(typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : null), origin: usageOrigin(url, req.headers.referer ?? null) };
    if (url.pathname === "/api/page-usage/tab" && req.method === "POST") {
      const tab = url.searchParams.get("tab");
      let page: string | null = null;
      try {
        const ref = new URL(req.headers.referer ?? "");
        if (ref.host === url.host) page = studioUsagePath(ref.pathname, vocabulary);
      } catch { /* no referer, no attribution */ }
      if (tab && TABS.has(tab) && page) write({ ...base, path: `${page}#${tab}`, kind: "tab" });
      res.writeHead(204); res.end(); return true;
    }
    let panel: string | undefined;
    try { panel = studioUsagePath(new URL(req.headers.referer ?? "").pathname, vocabulary) ?? undefined; } catch { /* no referrer */ }
    const path = studioUsagePath(url.pathname, vocabulary);
    if (path && !url.pathname.startsWith("/api/page-usage/")) {
      let recorded = false;
      const record = () => {
        if (recorded) return;
        recorded = true;
        if (res.statusCode < 400 && req.method !== "OPTIONS") write({ ...base, path, panel, kind: url.pathname.startsWith("/api/") ? "api" : "page" });
      };
      res.once("finish", record);
      // SSE streams often close without finish; still count their endpoint.
      res.once("close", record);
    }
    return false;
  };
}
