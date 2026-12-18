/** Privacy boundary for #15967. No cookies, client IDs, raw UA or query strings. */
export type VisitorClass = "human" | "bot" | "unknown";
export interface UsageEvent {
  surface: string;
  path: string;
  timestamp: string;
  visitor: VisitorClass;
  origin: string;
  kind: "page" | "api" | "tab";
}
export interface UsageDataset {
  writeDataPoint(point: { indexes: string[]; blobs: string[] }): void;
}
export function classifyVisitor(ua: string | null): VisitorClass {
  if (!ua) return "unknown";
  if (/bot|crawl|spider|slurp|claude|chatgpt|gptbot|perplexity|bytespider|ccbot|google-extended|curl|wget|python|headless|preview|facebookexternalhit|bingpreview/i.test(ua)) return "bot";
  return /Mozilla\/5\.0.*(?:Chrome|Safari|Firefox|Edg)\//i.test(ua) ? "human" : "unknown";
}
/** Fixed categories only: even a referrer's hostname can carry a user ID. */
export function usageOrigin(url: URL, referer: string | null): string {
  const medium = url.searchParams.get("utm_medium")?.toLowerCase();
  if (medium && /^(email|newsletter)$/.test(medium)) return "email";
  if ((medium && /^(cpc|ppc|paid|paid_social|paid-social|display)$/.test(medium)) || url.searchParams.has("gclid") || url.searchParams.has("fbclid")) return "ads";
  if (!referer) return "direct-or-unattributed";
  try {
    const ref = new URL(referer);
    if (ref.host === url.host) return "same-site";
    if (/(^|\.)(google\.[a-z.]+|bing.com|duckduckgo.com)$/.test(ref.hostname)) return "search";
    if (/(^|\.)(chatgpt.com|claude.ai|perplexity.ai)$/.test(ref.hostname)) return "ai";
    return "external";
  } catch { return "direct-or-unattributed"; }
}
/** Public document paths only; private identifiers must use route templates. */
export function documentPath(path: string, surface: string): string | null {
  // Reactivation dispatches every GET to the same query-based action. Arbitrary
  // path suffixes are not distinct pages and must not leak user-supplied IDs.
  if (surface === "reativar") return "/";
  if (surface === "draft") {
    if (/^\/(?:\d{6}|m\d{4}(?:-\d{2})?)(?:\/)?$/.test(path)) return path.replace(/\/$/, "");
    return "/:preview";
  }
  if (!/^\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_.-]*\/?$/.test(path) || path.length > 240) return null;
  if (path.split("/").at(-1)?.includes(".") && !path.endsWith(".html")) return null;
  const normalized = path.replace(/\/index\.html$/, "").replace(/\.html$/, "").replace(/\/$/, "");
  return normalized || "/";
}
/** Wrap existing handlers without changing their responses or scheduled handlers. */
export function withPageUsage<T extends { fetch(request: Request, env: any, ...rest: any[]): Promise<Response> }>(surface: string, worker: T): T {
  const original = worker.fetch;
  return { ...worker, async fetch(request: Request, env: any, ...rest: any[]): Promise<Response> {
    const response = await original.call(worker, request, env, ...rest);
    try {
      const dataset = (env as { PAGE_USAGE?: UsageDataset }).PAGE_USAGE;
      if (!dataset || request.method !== "GET") return response;
      const url = new URL(request.url);
      // Signed email flows legitimately redirect instead of returning HTML.
      // Limit redirect paths: generic workers.dev redirects accept arbitrary input.
      const redirectedPage = response.status >= 300 && response.status < 400 && response.status !== 304 && (
        surface === "reativar" ||
        (surface === "retrospectiva" && /^\/(?:\d{4}(?:-janeiro|-aniversario)?|aniversario\d{4})\/?$/.test(url.pathname)) ||
        (surface === "poll" && ["/confirmado", "/confirm-merge", "/vote"].includes(url.pathname))
      );
      const revalidatedPage = response.status === 304 && request.headers.get("accept")?.includes("text/html");
      if (response.status !== 200 && !redirectedPage && !revalidatedPage) return response;
      const kind = surface === "meta-leads" ? "api" : response.headers.get("content-type")?.includes("text/html") || redirectedPage || revalidatedPage ? "page" : url.pathname.startsWith("/api/") ? "api" : null;
      const path = kind === "api" ? (["/", "/webhook", "/api/data", "/api/campaigns", "/api/postmaster-spam", "/api/coupons", "/api/studio-snapshot"].includes(url.pathname) ? url.pathname : "/api/:endpoint") : documentPath(url.pathname, surface);
      if (kind && path) {
        const visitor = classifyVisitor(request.headers.get("user-agent"));
        // Isolate sampling per page AND visitor class: crawler volume must not
        // sample away the only human visit on a rarely used page.
        const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(path));
        const hash = [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");
        dataset.writeDataPoint({ indexes: [`${surface}:${visitor}:${hash}`], blobs: [surface, path, visitor, usageOrigin(url, request.headers.get("referer")), kind] });
      }
    } catch { /* Telemetry must never break a reader's response. */ }
    return response;
  } };
}
