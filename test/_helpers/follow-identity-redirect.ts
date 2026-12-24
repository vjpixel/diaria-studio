/** #16371: segue o 303 de link com credencial como o navegador faria (leva o
 * cookie). Devolve a resposta final com o `Set-Cookie` do redirect. */
type Fetcher = { fetch: (request: Request, env: never, ctx?: never) => Promise<Response> };

export async function fetchFollowing(worker: Fetcher, request: Request, env: unknown): Promise<Response> {
  const first = await worker.fetch(request, env as never, {} as never);
  if (first.status !== 303) return first;
  const setCookie = first.headers.get("Set-Cookie");
  const headers = new Headers(request.headers);
  const pair = setCookie?.split(";")[0];
  if (pair) headers.set("Cookie", [headers.get("Cookie"), pair].filter(Boolean).join("; "));
  const target = new URL(first.headers.get("Location")!, request.url);
  const final = await worker.fetch(new Request(target, { headers }), env as never, {} as never);
  const out = new Headers(final.headers);
  if (setCookie && !out.has("Set-Cookie")) out.set("Set-Cookie", setCookie);
  return new Response(final.body, { status: final.status, headers: out });
}
