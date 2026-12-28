/**
 * identity-request.ts (#16371)
 *
 * Páginas de leitor que recebem e-mail ou assinatura pela URL: a resposta não
 * pode levar essa URL a terceiros (analytics, `Referer`) nem ao log. Puro, só
 * APIs da Web — roda no Worker e no teste.
 */
import { redactEmails } from "./redact-pii.ts";

/** Parâmetros que identificam a pessoa em qualquer um dos Workers. */
export const IDENTITY_QUERY_PARAMS: readonly string[] = ["email", "sig"];

/** `true` quando a URL traz e-mail ou assinatura. `extraParams` são os de um
 * Worker só (ex: o token de apoio). Um valor com cara de e-mail conta, seja
 * qual for o nome do parâmetro. */
export function carriesIdentity(url: URL, extraParams: readonly string[] = []): boolean {
  for (const [key, value] of url.searchParams) {
    const k = key.toLowerCase();
    if (IDENTITY_QUERY_PARAMS.includes(k) || extraParams.includes(k)) return true;
    if (redactEmails(value) !== value) return true;
  }
  return false;
}

/** Remove os `<script>`/`<noscript>` que carregam o GTM. */
export function stripGtmLoader(html: string): string {
  return html.replace(/<(script|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, (block) =>
    block.includes("googletagmanager.com") ? "" : block,
  );
}

/**
 * Para a resposta de uma requisição com identidade na URL: `Referrer-Policy:
 * no-referrer` e, se for HTML, sem o GTM. As demais saem intactas.
 */
export async function hardenIdentityResponse(
  request: Request,
  response: Response,
  extraParams: readonly string[] = [],
): Promise<Response> {
  if (!carriesIdentity(new URL(request.url), extraParams)) return response;
  const headers = new Headers(response.headers);
  headers.set("Referrer-Policy", "no-referrer");
  const init = { status: response.status, statusText: response.statusText, headers };
  if (!response.body || !(headers.get("Content-Type") ?? "").includes("text/html")) {
    return new Response(response.body, init);
  }
  const html = await response.text();
  // O corpo muda: validador do original não vale para esta variante.
  headers.delete("ETag");
  headers.delete("Last-Modified");
  headers.delete("Content-Length");
  return new Response(stripGtmLoader(html), init);
}

const LOGGED_UTM_PARAMS = ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"] as const;

/**
 * Log estruturado que substitui o log de invocação (`invocation_logs = false`):
 * evento, método, caminho e `utm_*`, nada mais da query. `message` imita o do
 * log de invocação para `scripts/dump-worker-logs.ts` (#6318) seguir lendo.
 */
export function logRequestWithoutIdentity(event: string, request: Request): void {
  const url = new URL(request.url);
  const safe = new URL(url.origin);
  safe.pathname = redactEmails(url.pathname);
  const utm: Record<string, string> = {};
  for (const key of LOGGED_UTM_PARAMS) {
    const raw = url.searchParams.get(key);
    if (!raw) continue;
    utm[key] = redactEmails(raw).slice(0, 200);
    safe.searchParams.set(key, utm[key]);
  }
  // Só o host: substitui o `Referer` que o log de invocação trazia (#5920).
  let referrerHost: string | undefined;
  try {
    const referrer = request.headers.get("Referer");
    if (referrer) referrerHost = new URL(referrer).hostname;
  } catch {
    // Referer malformado não entra no log.
  }
  console.log(JSON.stringify({ message: `${request.method} ${safe.href}`, event, ...utm, referrer_host: referrerHost }));
}
