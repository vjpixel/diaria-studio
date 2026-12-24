/**
 * identity-cookie.ts (#16371)
 *
 * Link com credencial: 303 para a URL limpa, com a identidade num cookie
 * HttpOnly. Separado de `identity-request.ts` para os Workers que só usam o
 * GTM/log dali não levarem o cookie no bundle.
 */
import { buildSetCookieHeader, parseCookieHeader } from "./session-cookie.ts";

/**
 * 303 para a mesma URL sem os parâmetros de identidade, levando o cookie que os
 * substitui. Os demais parâmetros (`utm_*`, `brand`) ficam.
 */
export function redirectToCleanUrl(url: URL, params: readonly string[], setCookie: string | null): Response {
  const clean = new URL(url.href);
  for (const key of params) clean.searchParams.delete(key);
  const headers = new Headers({
    Location: clean.pathname + clean.search,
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
export function identityCookie(name: string, url: URL, params: readonly string[], maxAgeSec: number): string {
  const kept = new URLSearchParams();
  for (const key of params) {
    const value = url.searchParams.get(key);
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
