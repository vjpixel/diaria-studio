/**
 * identity-cookie.ts (#16371)
 *
 * Link com credencial: 303 para a URL limpa, com a identidade num cookie
 * HttpOnly. Separado de `identity-request.ts` para os Workers que só usam o
 * GTM/log dali não levarem o cookie no bundle.
 */
import { buildSetCookieHeader, parseCookieHeader } from "./session-cookie.ts";

/**
 * #16821: marcador no 303 para saber, na URL limpa, se o cookie voltou. O valor
 * é o minuto do relógio: não identifica ninguém e vence em poucos minutos, para
 * link salvo ou repassado não acusar bloqueio depois.
 */
export const COOKIE_CHECK_PARAM = "c";
const COOKIE_CHECK_WINDOW_MIN = 5;

/** A URL acabou de sair de um login e o cookie `name` não veio junto. */
export function cookieLooksBlocked(request: Request, name: string, now: number = Date.now()): boolean {
  const raw = new URL(request.url).searchParams.get(COOKIE_CHECK_PARAM);
  if (!raw || !/^\d+$/.test(raw)) return false;
  if (Math.abs(Math.floor(now / 60_000) - Number(raw)) > COOKIE_CHECK_WINDOW_MIN) return false;
  return !parseCookieHeader(request.headers.get("Cookie"), name);
}

const COOKIE_BLOCKED_NOTICE =
  '<p role="alert" id="cookie-bloqueado" style="margin:0;padding:12px 20px;background:#FFF4D6;color:#171411;' +
  'font:15px/1.45 Georgia,serif;text-align:center">Seu navegador não guardou o cookie que libera o acesso. ' +
  "Libere os cookies para este site e abra o link do e-mail ou preencha o formulário de novo.</p>";

/** Põe o aviso no topo do `<body>`. Resposta que não é HTML sai intacta. */
export async function withCookieBlockedNotice(response: Response): Promise<Response> {
  if (!(response.headers.get("Content-Type") ?? "").includes("text/html") || !response.body) return response;
  const html = await response.text();
  const headers = new Headers(response.headers);
  headers.delete("ETag");
  headers.delete("Last-Modified");
  headers.delete("Content-Length");
  headers.set("Cache-Control", "private, no-store");
  const body = html.replace(/<body\b[^>]*>/i, (tag) => tag + COOKIE_BLOCKED_NOTICE);
  return new Response(body, { status: response.status, statusText: response.statusText, headers });
}

/**
 * 303 para a mesma URL sem os parâmetros de identidade, levando o cookie que os
 * substitui. Os demais parâmetros (`utm_*`, `brand`) ficam. `checkCookie`
 * acrescenta o marcador de `cookieLooksBlocked` quando há cookie a gravar.
 */
export function redirectToCleanUrl(
  url: URL,
  params: readonly string[],
  setCookie: string | null,
  options: { checkCookie?: boolean } = {},
): Response {
  const clean = new URL(url.href);
  for (const key of params) clean.searchParams.delete(key);
  if (options.checkCookie && setCookie) {
    clean.searchParams.set(COOKIE_CHECK_PARAM, String(Math.floor(Date.now() / 60_000)));
  }
  // `//host` num Location relativo é outro domínio (#16996). O parser de URL já
  // troca `\` por `/` e resolve `.`/`..`, então basta colapsar as barras iniciais.
  const headers = new Headers({
    Location: clean.pathname.replace(/^\/{2,}/, "/") + clean.search,
    "Cache-Control": "private, no-store",
    "Referrer-Policy": "no-referrer",
  });
  if (setCookie) headers.set("Set-Cookie", setCookie);
  return new Response(null, { status: 303, headers });
}

/**
 * Cookie HttpOnly com os parâmetros de identidade da URL, como vieram. Não vale
 * mais que o link: quem lê valida de novo. `name` deve começar com `__Host-`.
 */
export function identityCookie(
  name: string,
  url: URL,
  params: readonly string[],
  maxAgeSec: number,
  /** Cookie atual: parâmetro que a URL não traz continua valendo (#16508). */
  previous: string | null = null,
): string {
  const kept = new URLSearchParams();
  const stored = new URLSearchParams(previous ?? "");
  for (const key of params) {
    const value = url.searchParams.get(key) ?? stored.get(key);
    if (value !== null) kept.set(key, value);
  }
  return buildSetCookieHeader(name, kept.toString(), maxAgeSec);
}

/**
 * URL interna com a identidade do cookie de volta, para os handlers lerem como
 * antes. `null` se a URL já traz identidade (ela vale) ou não há cookie. Nunca
 * devolver esta URL ao navegador nem ao log.
 */
export function urlWithCookieIdentity(request: Request, name: string, params: readonly string[]): URL | null {
  const url = new URL(request.url);
  if (params.some((key) => url.searchParams.has(key))) return null;
  const raw = parseCookieHeader(request.headers.get("Cookie"), name);
  if (!raw) return null;
  const stored = new URLSearchParams(raw);
  let added = false;
  for (const key of params) {
    const value = stored.get(key);
    if (value === null) continue;
    url.searchParams.set(key, value);
    added = true;
  }
  return added ? url : null;
}
