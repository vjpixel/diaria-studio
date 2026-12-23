/**
 * security-headers.ts (#16389) — cabeçalhos de segurança das páginas HTML dos
 * Workers, aplicados no ponto de entrada. Puro, só APIs da Web.
 *
 * Só toca resposta `text/html`: JSON, webhooks, imagens, feeds e redirects saem
 * como a rota os montou. Cabeçalho que a rota já define de propósito fica.
 *
 * O `site` tem um par estático em `workers/site/public/_headers` (o Cloudflare
 * não aplica `_headers` ao que o código do Worker gera); um teste trava que os
 * dois digam o mesmo.
 *
 * CSP completa (script-src etc.) ficou de fora: mesmo em `Report-Only` ela
 * precisa de um destino de relatório para servir de algo, e não há um.
 */
import { carriesIdentity } from "./identity-request.ts";

/**
 * 30 dias, sem `includeSubDomains` (há subdomínios servidos por terceiros) e
 * sem `preload`. O navegador guarda a política até vencer, então o prazo é o
 * tempo máximo para desfazer um engano.
 */
export const HSTS_VALUE = "max-age=2592000";
/** Mantém a origem nos cliques para fora, que a atribuição mede. */
export const REFERRER_POLICY_VALUE = "strict-origin-when-cross-origin";
export const FRAME_ANCESTORS_VALUE = "frame-ancestors 'self'";
export const PRIVATE_CACHE_CONTROL = "private, no-store";

export const SECURITY_HEADERS: ReadonlyArray<readonly [string, string]> = [
  ["X-Content-Type-Options", "nosniff"],
  ["Referrer-Policy", REFERRER_POLICY_VALUE],
  ["Strict-Transport-Security", HSTS_VALUE],
];

export interface SecurityHeadersOptions {
  /** Parâmetros de token deste Worker, além de `email`/`sig`: a página HTML
   * de uma URL com um deles nunca vai para cache. */
  identityParams?: readonly string[];
}

function rebuild(response: Response, headers: Headers): Response {
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export function applySecurityHeaders(
  request: Request,
  response: Response,
  options: SecurityHeadersOptions = {},
): Response {
  if (!(response.headers.get("Content-Type") ?? "").toLowerCase().includes("text/html")) return response;
  const headers = new Headers(response.headers);
  for (const [name, value] of SECURITY_HEADERS) {
    if (!headers.has(name)) headers.set(name, value);
  }
  const csp = headers.get("Content-Security-Policy");
  if (!csp) headers.set("Content-Security-Policy", FRAME_ANCESTORS_VALUE);
  else if (!/frame-ancestors/i.test(csp)) headers.set("Content-Security-Policy", `${csp}; ${FRAME_ANCESTORS_VALUE}`);
  if (
    carriesIdentity(new URL(request.url), options.identityParams) &&
    !/no-store/i.test(headers.get("Cache-Control") ?? "")
  ) {
    headers.set("Cache-Control", PRIVATE_CACHE_CONTROL);
  }
  return rebuild(response, headers);
}

/** Marca o trecho público de um caminho com gate por cookie. Redirect sai intacto. */
export function withVaryCookie(response: Response): Response {
  if (response.status >= 300 && response.status < 400 && response.status !== 304) return response;
  const vary = response.headers.get("Vary") ?? "";
  if (/(^|,)\s*(cookie|\*)\s*(,|$)/i.test(vary)) return response;
  const headers = new Headers(response.headers);
  headers.append("Vary", "Cookie");
  return rebuild(response, headers);
}

/** Envolve o `fetch` do Worker; `scheduled` e demais handlers seguem iguais. */
export function withSecurityHeaders<T extends { fetch(request: Request, env: any, ...rest: any[]): Promise<Response> }>(
  worker: T,
  options: SecurityHeadersOptions = {},
): T {
  const original = worker.fetch;
  return {
    ...worker,
    async fetch(request: Request, env: any, ...rest: any[]): Promise<Response> {
      return applySecurityHeaders(request, await original.call(worker, request, env, ...rest), options);
    },
  };
}
