/**
 * safe-browser.ts (#16379)
 *
 * A validação de `safe-fetch.ts` para uma página do Puppeteer: cada requisição
 * da página (navegação, redirect, meta refresh, iframe, subrecurso) é checada
 * antes de sair, pelo nome e pelos IPs que o nome resolve.
 *
 * Limite conhecido: o Chromium resolve o DNS de novo por conta própria, então
 * aqui há uma janela entre a checagem e a conexão que o `safeFetch` não tem; e
 * WebSocket não passa pela interceptação.
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { Page } from "puppeteer";
import { isAllowedHost, isForbiddenIp, validateUrl } from "./safe-fetch.ts";

/** Esquemas resolvidos dentro da própria página, sem rede. */
const LOCAL_SCHEMES = /^(data|blob|about):/i;

type Resolve = (hostname: string) => Promise<Array<{ address: string }>>;
const defaultResolve: Resolve = (hostname) => lookup(hostname, { all: true });

/** `true` se o navegador pode pedir a URL. Falha de DNS passa: o Chromium falha sozinho. */
export async function isAllowedBrowserRequest(url: string, resolve: Resolve = defaultResolve): Promise<boolean> {
  if (LOCAL_SCHEMES.test(url)) return true;
  if (validateUrl(url) !== null) return false;
  const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
  // IP literal e host liberado por variável já foram decididos por validateUrl.
  if (isIP(host) !== 0 || isAllowedHost(host)) return true;
  try {
    const addresses = await resolve(host);
    return addresses.every((a) => !isForbiddenIp(a.address));
  } catch {
    return true;
  }
}

export async function guardBrowserPage(page: Page, resolve: Resolve = defaultResolve): Promise<void> {
  const verdicts = new Map<string, Promise<boolean>>();
  await page.setRequestInterception(true);
  page.on("request", (request) => {
    const url = request.url();
    let key = url;
    try {
      const u = new URL(url);
      if (u.protocol === "http:" || u.protocol === "https:") key = `${u.protocol}//${u.hostname}`;
    } catch {
      // URL que o parser não aceita cai em validateUrl, que recusa.
    }
    let verdict = verdicts.get(key);
    if (!verdict) verdicts.set(key, (verdict = isAllowedBrowserRequest(url, resolve)));
    // A requisição pode morrer (página fechada) antes da decisão.
    void verdict.then((ok) => (ok ? request.continue() : request.abort("blockedbyclient"))).catch(() => {});
  });
}
