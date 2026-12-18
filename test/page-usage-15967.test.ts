import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { classifyVisitor, documentPath, usageOrigin, withPageUsage } from "../scripts/lib/shared/page-usage.ts";
import { createStudioUsage, studioUsagePath } from "../scripts/studio-ui/page-usage.ts";
import { usageReport, parseExternal, fetchExternal, pageInventory, mergeExternal, EXTERNAL_SQL } from "../scripts/page-usage-report.ts";

const browser = "Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36";
test("classifies AI crawlers, command-line clients and unknowns separately from browsers", () => {
  for (const ua of ["GPTBot", "Claude-User", "CCBot", "Google-Extended", "Bytespider", "PerplexityBot", "curl/8", "Mozilla/5.0 HeadlessChrome/130"]) assert.equal(classifyVisitor(ua), "bot");
  assert.equal(classifyVisitor(browser), "human");
  assert.equal(classifyVisitor(null), "unknown");
  assert.equal(classifyVisitor("custom-agent"), "unknown");
});
test("origins never persist raw referrers or arbitrary UTM values", () => {
  assert.equal(usageOrigin(new URL("https://site/?email=private@example.com&utm_medium=email&utm_source=private"), "https://private.example.com/user/id"), "email");
  assert.equal(usageOrigin(new URL("https://site/?gclid=secret"), null), "ads");
  assert.equal(usageOrigin(new URL("https://site/"), "https://person-name.example.com/token"), "external");
  assert.equal(usageOrigin(new URL("https://site/"), null), "direct-or-unattributed");
  assert.equal(documentPath("/user%40example.com", "site"), null);
  assert.equal(documentPath("/private-arbitrary-key", "draft"), "/:preview");
  assert.equal(documentPath("/260518", "draft"), "/260518");
  assert.equal(documentPath("/private-user-id", "reativar"), "/");
  assert.equal(documentPath("/confirmada/index.html", "site"), "/confirmada");
});
test("Worker wrapper preserves response identity, context, other handlers and fail-soft telemetry", async () => {
  const response = new Response("ok", { headers: { "content-type": "text/html" } });
  const points: unknown[] = [];
  const context = {};
  const original = { async fetch(_r: Request, _env: any, ctx?: unknown) { assert.equal(ctx, context); return response; }, scheduled() { return 42; } };
  const worker = withPageUsage("onboarding-form", original);
  const request = new Request("https://formulario.diar.ia.br/?email=private@example.com&sig=secret&utm_medium=email", { headers: { "user-agent": browser, referer: "https://private.example.com/token" } });
  const env = { PAGE_USAGE: { writeDataPoint: (p: unknown) => points.push(p) } };
  assert.equal(await worker.fetch(request, env, context), response);
  assert.equal(worker.scheduled(), 42);
  const encoded = JSON.stringify(points);
  assert.ok(!/private|secret|example|sig|user-agent/.test(encoded));
  assert.ok(encoded.includes('"email"'));
  assert.equal(await worker.fetch(request, { PAGE_USAGE: { writeDataPoint() { throw new Error("quota"); } } }, context), response);
  assert.equal(await worker.fetch(request, {}, context), response);
  const broken = withPageUsage("test", { async fetch(_r: Request, _env: unknown) { throw new Error("original error"); } });
  await assert.rejects(() => broken.fetch(request, {}), /original error/);
});
test("Studio logs route templates and panel attribution without query, contact, email or raw UA", () => {
  const root = mkdtempSync(join(tmpdir(), "page-usage-"));
  try {
    const source = 'if (urlPath === "/api/apoios") {} if (urlPath === "/painel/diaria") {}';
    const track = createStudioUsage(root, source);
    const res = Object.assign(new EventEmitter(), { statusCode: 200 });
    const req = { url: "/api/apoios/contacts/private-id?email=private@example.com", method: "GET", headers: { "user-agent": browser, referer: "http://localhost/apoios?email=private@example.com" } };
    track(req as any, res as any); res.emit("finish"); res.emit("close");
    const log = readFileSync(join(root, "data/studio-pageviews.jsonl"), "utf8");
    assert.equal(log.trim().split("\n").length, 1);
    const event = JSON.parse(log);
    assert.equal(event.path, "/api/apoios/:id/:id");
    assert.equal(event.panel, "/apoios");
    assert.match(event.machine, /^[a-f0-9]{16}$/);
    assert.ok(!/private|Chrome|example/.test(log));
    assert.equal(studioUsagePath("/secret@example.com", new Set()), null);
    assert.equal(studioUsagePath("/index.html", new Set()), "/");
    assert.equal(studioUsagePath("/revisao/260518", new Set(["revisao"])), "/revisao/:id");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("report gates zero traffic by coverage, ignores bots, protects unknown visitors and API routes", () => {
  const now = Date.parse("2026-12-18T00:00:00Z");
  const pages = ["/zero", "/used", "/unknown"].map(path => ({ surface: "site", path, kind: "page" as const }));
  const event = { surface: "site", path: "/used", kind: "page" as const, timestamp: "2026-12-17T00:00:00Z", visitor: "human" as const, origin: "email", count: 3 };
  assert.equal(usageReport(pages, [], {}, now).some(p => p.candidate), false);
  const rows = usageReport(pages, [event, { ...event, path: "/zero", visitor: "bot" }, { ...event, path: "/unknown", visitor: "unknown" }], { site: "2026-10-01T00:00:00Z" }, now);
  assert.equal(rows.find(r => r.path === "/zero")?.candidate, true);
  const used = rows.find(r => r.path === "/used")!;
  assert.equal(used.human30, 3); assert.equal(used.origins.email, 3); assert.equal(used.candidate, false);
  assert.equal(rows.find(r => r.path === "/unknown")?.candidate, false);
  assert.equal(used.window90Complete, false);
  assert.equal(usageReport([{ surface: "site", path: "/api/data", kind: "api" }], [], { site: "2026-10-01" }, now)[0].candidate, false);
  assert.equal(usageReport(pages, [], { site: "2026-10-20" }, now).some(p => p.candidate), false);
});
test("Analytics API failures and malformed responses cannot become zero-traffic data", async () => {
  assert.throws(() => parseExternal({ errors: ["forbidden"] }), /Invalid/);
  assert.throws(() => parseExternal({ data: [{ count: -1 }] }), /Invalid/);
  const oldAccount = process.env.CLOUDFLARE_ACCOUNT_ID, oldToken = process.env.CLOUDFLARE_ANALYTICS_TOKEN;
  process.env.CLOUDFLARE_ACCOUNT_ID = "test"; process.env.CLOUDFLARE_ANALYTICS_TOKEN = "test";
  try { await assert.rejects(() => fetchExternal(async () => new Response("denied", { status: 403 })), /HTTP 403/); }
  finally {
    if (oldAccount === undefined) delete process.env.CLOUDFLARE_ACCOUNT_ID; else process.env.CLOUDFLARE_ACCOUNT_ID = oldAccount;
    if (oldToken === undefined) delete process.env.CLOUDFLARE_ANALYTICS_TOKEN; else process.env.CLOUDFLARE_ANALYTICS_TOKEN = oldToken;
  }
});
test("inventory includes never-visited static pages, monthly pages and internal dashboards", () => {
  const pages = pageInventory(process.cwd());
  assert.ok(pages.some(p => p.surface === "site" && p.path.includes("/p/")));
  assert.ok(pages.some(p => p.surface === "retrospectiva" && p.path === "/2607"));
  assert.ok(pages.some(p => p.surface === "studio" && p.path === "/painel/clarice"));
});

test("hourly exports replace existing groups, retain older hours and never double-count", () => {
  const event = { surface: "site", path: "/", kind: "page" as const, timestamp: "2026-12-17T12:15:00Z", visitor: "human" as const, origin: "email", count: 3 };
  const fresh = { ...event, timestamp: "2026-12-17T12:55:00Z", count: 5 };
  const nextHour = { ...event, timestamp: "2026-12-17T13:15:00Z", count: 1 };
  const merged = mergeExternal([event], [fresh, nextHour], Date.parse("2026-12-18T00:00:00Z"));
  assert.equal(merged.length, 2); assert.equal(merged.reduce((n, e) => n + e.count!, 0), 6);
  assert.match(EXTERNAL_SQL, /LIMIT ALL FORMAT JSON$/);
  // Official FORMAT JSON schema and DateTime format:
  // https://developers.cloudflare.com/analytics/analytics-engine/sql-reference/statements/#json
  // https://developers.cloudflare.com/analytics/analytics-engine/sql-api/#table-structure
  const parsed = parseExternal({ data: [{ ...event, timestamp: "2026-12-17 12:15:00", count: "3", email: "must-not-persist@example.com" }] });
  assert.equal(Date.parse(parsed[0].timestamp), Date.parse(event.timestamp));
  assert.ok(!JSON.stringify(parsed).includes("must-not-persist"));
});

test("Studio ignores cross-origin tab beacons and arbitrary tab labels", () => {
  const root = mkdtempSync(join(tmpdir(), "page-tabs-"));
  try {
    const track = createStudioUsage(root, "");
    const makeRes = () => ({ writeHead() {}, end() {} });
    const headers = { host: "studio.local", referer: "http://studio.local/revisao/260518", "user-agent": browser };
    track({ url: "/api/page-usage/tab?tab=preview", method: "POST", headers } as any, makeRes() as any);
    track({ url: "/api/page-usage/tab?tab=secret-person", method: "POST", headers } as any, makeRes() as any);
    track({ url: "/api/page-usage/tab?tab=preview", method: "POST", headers: { ...headers, referer: "https://foreign.example/revisao/260518" } } as any, makeRes() as any);
    const rows = readFileSync(join(root, "data/studio-pageviews.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.equal(rows.length, 1); assert.equal(rows[0].path, "/revisao/:id#preview");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("signed email redirects count as use without persisting query or arbitrary reactivation suffix", async () => {
  const points: any[] = [];
  const response = Response.redirect("https://diar.ia.br/confirmada", 303);
  const worker = withPageUsage("reativar", { async fetch(_r: Request, _env: unknown) { return response; } });
  await worker.fetch(new Request("https://reativar.diaria.workers.dev/private-user-id?email=private@example.com&sig=secret&utm_medium=email", { headers: { "user-agent": browser } }), { PAGE_USAGE: { writeDataPoint(p: unknown) { points.push(p); } } });
  assert.equal(points.length, 1); assert.equal(points[0].blobs[1], "/");
  assert.equal(points[0].blobs[3], "email");
  assert.ok(!/private|secret/.test(JSON.stringify(points)));
});
