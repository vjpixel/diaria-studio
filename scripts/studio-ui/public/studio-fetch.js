// studio-fetch.js (#16367): único caminho de ESCRITA do front. O header
// próprio é exigido pelo servidor (request-guard.ts) em PUT/POST vindos do
// navegador; uma página de outra origem não consegue mandá-lo sem preflight.
export function studioFetch(url, opts = {}) {
  return fetch(url, { ...opts, headers: { ...opts.headers, "X-Studio-Request": "1" } });
}
