/**
 * page-usage.ts (#15967, fatia externa) — contagem de uso por path nos Workers
 * públicos, via Workers Analytics Engine (free tier, sem cookie).
 *
 * Fronteira de privacidade: só path normalizado, classe do visitante
 * (humano/desconhecido), origem em categorias FIXAS e superfície. Nada de IP,
 * cookie, UA cru, query string, e-mail nem ID de assinante. O timestamp vem do
 * próprio Analytics Engine.
 *
 * Crawlers/bots (inclusive os de IA, liberados em docs/ai-crawlers-policy.md)
 * NÃO viram uso: não se grava nada para eles, o que também poupa a quota de
 * escrita do free tier.
 *
 * A escrita é assíncrona (`ctx.waitUntil`) e nunca atrasa nem derruba a
 * resposta ao leitor. Sem `waitUntil` (testes), a escrita é aguardada.
 *
 * Cobertura: só vê requisições que chegam ao script do Worker. Em Worker com
 * assets, o `run_worker_first` precisa cobrir as rotas de página HTML (hoje
 * `artigos`: `/*` menos os assets, #15967); o que o asset serve direto não
 * passa aqui (docs/page-usage-tracking.md).
 */
export type VisitorClass = "human" | "bot" | "unknown";
export type UsageKind = "page" | "api";

export interface UsageDataset {
  writeDataPoint(point: { indexes: string[]; blobs: string[] }): void;
}

const BOT_RE =
  /bot|crawl|spider|slurp|claude|chatgpt|gptbot|perplexity|bytespider|ccbot|google-extended|curl|wget|python|headless|preview|facebookexternalhit|bingpreview/i;

export function classifyVisitor(ua: string | null): VisitorClass {
  if (!ua) return "unknown";
  if (BOT_RE.test(ua)) return "bot";
  if (!/^Mozilla\/5\.0/i.test(ua)) return "unknown";
  // Navegador embutido do iOS (Instagram, Facebook, LinkedIn) termina em `Mobile/15E148 ...`
  // sem `Safari/`; sem token de bot (BOT_RE já passou), é pessoa (#16006).
  return /(?:Chrome|Safari|Firefox|Edg)\/|\bMobile\/[0-9A-Z]+/i.test(ua) ? "human" : "unknown";
}

/** Categorias fixas: até o hostname de um referer pode carregar ID de pessoa. */
export function usageOrigin(url: URL, referer: string | null): string {
  const medium = url.searchParams.get("utm_medium")?.toLowerCase();
  if (medium && /^(email|newsletter)$/.test(medium)) return "email";
  if (
    (medium && /^(cpc|ppc|paid|paid_social|paid-social|display)$/.test(medium)) ||
    url.searchParams.has("gclid") ||
    url.searchParams.has("fbclid")
  ) {
    return "ads";
  }
  if (!referer) return "direct-or-unattributed";
  try {
    const ref = new URL(referer);
    if (ref.host === url.host) return "same-site";
    if (/(^|\.)(google\.[a-z.]+|bing\.com|duckduckgo\.com)$/.test(ref.hostname)) return "search";
    if (/(^|\.)(chatgpt\.com|claude\.ai|perplexity\.ai)$/.test(ref.hostname)) return "ai";
    return "external";
  } catch {
    return "direct-or-unattributed";
  }
}

/** Só caminhos de documento públicos; identificadores privados viram template. */
export function documentPath(path: string, surface: string): string | null {
  // O reativar despacha todo GET para a mesma ação via query: sufixos de path
  // arbitrários não são páginas distintas e podem carregar ID do usuário.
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

const KNOWN_API = ["/", "/webhook", "/api/data", "/api/campaigns", "/api/postmaster-spam", "/api/coupons", "/api/studio-snapshot"];

/**
 * Decide o ponto a gravar, ou `null` (não conta). Puro: tudo que vira dado
 * está aqui, então o teste de privacidade cobre exatamente o que sai.
 */
export function buildUsagePoint(
  surface: string,
  request: Request,
  response: Response,
): { indexes: string[]; blobs: string[] } | null {
  if (request.method !== "GET") return null;
  const url = new URL(request.url);
  // Fluxos assinados de e-mail redirecionam em vez de devolver HTML. Só
  // caminhos conhecidos: o redirect genérico aceita input arbitrário.
  const redirectedPage =
    response.status >= 300 &&
    response.status < 400 &&
    response.status !== 304 &&
    (surface === "reativar" ||
      (surface === "retrospectiva" && /^\/(?:\d{4}(?:-janeiro|-aniversario)?|aniversario\d{4})\/?$/.test(url.pathname)) ||
      (surface === "poll" && ["/confirmado", "/confirm-merge", "/vote"].includes(url.pathname)));
  const revalidatedPage = response.status === 304 && (request.headers.get("accept")?.includes("text/html") ?? false);
  if (response.status !== 200 && !redirectedPage && !revalidatedPage) return null;
  const kind: UsageKind | null =
    surface === "meta-leads"
      ? "api"
      : response.headers.get("content-type")?.includes("text/html") || redirectedPage || revalidatedPage
        ? "page"
        : url.pathname.startsWith("/api/")
          ? "api"
          : null;
  if (!kind) return null;
  const path =
    kind === "api"
      ? KNOWN_API.includes(url.pathname)
        ? url.pathname
        : "/api/:endpoint"
      : documentPath(url.pathname, surface);
  if (!path) return null;
  const visitor = classifyVisitor(request.headers.get("user-agent"));
  if (visitor === "bot") return null;
  // Índice (limite de 96 bytes do AE): amostragem isolada por superfície,
  // classe e path, para o volume de uma página não amostrar fora outra.
  const index = `${surface}:${visitor}:${path}`.slice(0, 96);
  return { indexes: [index], blobs: [surface, path, visitor, usageOrigin(url, request.headers.get("referer")), kind] };
}

interface MinimalCtx {
  waitUntil?: (p: Promise<unknown>) => void;
}

/** Envolve o handler sem mudar respostas nem os demais handlers (scheduled etc.). */
export function withPageUsage<T extends { fetch(request: Request, env: any, ...rest: any[]): Promise<Response> }>(
  surface: string,
  worker: T,
): T {
  const original = worker.fetch;
  return {
    ...worker,
    async fetch(request: Request, env: any, ...rest: any[]): Promise<Response> {
      const response = await original.call(worker, request, env, ...rest);
      const record = async (): Promise<void> => {
        try {
          const dataset = (env as { PAGE_USAGE?: UsageDataset } | undefined)?.PAGE_USAGE;
          if (!dataset) return;
          const point = buildUsagePoint(surface, request, response);
          if (point) dataset.writeDataPoint(point);
        } catch {
          /* Telemetria nunca derruba a resposta ao leitor. */
        }
      };
      const ctx = rest[0] as MinimalCtx | undefined;
      if (typeof ctx?.waitUntil === "function") ctx.waitUntil(record());
      else await record();
      return response;
    },
  };
}
