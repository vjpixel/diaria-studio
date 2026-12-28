/**
 * safe-fetch.ts (#16379, #16380)
 *
 * Busca de URL de TERCEIRO: só http(s), recusa de endereço interno (pelo nome,
 * pelo IP literal e pelo IP resolvido no momento da conexão), redirect manual
 * com a mesma validação a cada salto, e leitura de corpo com teto.
 *
 * Todo fetcher de URL externa passa por aqui; a varredura em
 * `test/safe-fetch-scan-16379.test.ts` cobra isso de qualquer arquivo novo.
 *
 * `DIARIA_SAFE_FETCH_ALLOW_HOSTS` (lista separada por vírgula) é override dos
 * testes com servidor local: só vale sob o runner do `node --test` e só para
 * loopback. Fora disso é ignorado.
 *
 * Módulo de Node (DNS e dispatcher): não pode entrar no bundle de um Worker.
 */
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { BlockList, isIP } from "node:net";
import { Agent } from "undici";

/** Teto de página HTML/texto. */
export const MAX_HTML_BYTES = 2 * 1024 * 1024;
/** Teto de feed e sitemap: há feeds legítimos acima de 3 MB (medido em 23/12/2026). */
export const MAX_FEED_BYTES = 16 * 1024 * 1024;
/** Mesmo limite do `redirect: "follow"` do fetch. */
export const DEFAULT_MAX_REDIRECTS = 20;

const BLOCKED = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  // Regra IPv4 do BlockList vale também para a forma IPv6 mapeada (::ffff:a.b.c.d).
  BLOCKED.addSubnet(net, prefix, "ipv4");
}
for (const [net, prefix] of [
  ["::", 96], // não especificado, loopback e "IPv4-compatível"
  ["64:ff9b::", 96], // NAT64
  ["64:ff9b:1::", 48],
  ["100::", 64],
  ["2001::", 32], // Teredo
  ["2001:db8::", 32],
  ["2002::", 16], // 6to4
  ["fc00::", 7],
  ["fe80::", 10],
  ["fec0::", 10],
  ["ff00::", 8],
] as const) {
  BLOCKED.addSubnet(net, prefix, "ipv6");
}

const BLOCKED_NAME = /(^|\.)(localhost|local|internal|home\.arpa|ts\.net)$/;

export class ForbiddenUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ForbiddenUrlError";
  }
}

export class RedirectLimitError extends Error {
  constructor() {
    super("redirects demais");
    this.name = "RedirectLimitError";
  }
}

function normalizeHost(hostname: string): string {
  return hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
}

const OVERRIDABLE_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

/** Override de teste: só vale sob o runner do `node --test` e só para loopback. */
export function isAllowedHost(host: string): boolean {
  if (!process.env.NODE_TEST_CONTEXT || !OVERRIDABLE_HOSTS.has(host)) return false;
  const raw = process.env.DIARIA_SAFE_FETCH_ALLOW_HOSTS;
  return !!raw && raw.split(",").some((h) => normalizeHost(h.trim()) === host);
}

/** true se o endereço IP (sem colchetes) não é público. */
export function isForbiddenIp(ip: string): boolean {
  const family = isIP(ip);
  if (family === 0) return false;
  return BLOCKED.check(ip, family === 4 ? "ipv4" : "ipv6");
}

/** true se o host é um nome interno ou um IP literal não público. */
export function isForbiddenHost(hostname: string): boolean {
  const h = normalizeHost(hostname);
  if (isAllowedHost(h)) return false;
  return h === "" || BLOCKED_NAME.test(h) || isForbiddenIp(h);
}

/** Retorna mensagem de erro se a URL não pode ser buscada; null se ok. */
export function validateUrl(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return "URL inválida";
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return `esquema não permitido: ${u.protocol}`;
  if (isForbiddenHost(u.hostname)) return `host proibido (loopback/privado/link-local): ${u.hostname}`;
  return null;
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address?: string | LookupAddress[], family?: number) => void;
type Resolver = (
  hostname: string,
  options: { all: true; family?: number; hints?: number },
  cb: (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void,
) => void;

/**
 * `lookup` de conexão: entrega ao socket só os endereços públicos do nome. Como
 * a checagem é sobre o próprio IP que vai ser usado, não há janela entre
 * resolver e conectar. Falha de DNS sai como veio.
 */
export function makeSafeLookup(resolve: Resolver = dnsLookup as unknown as Resolver) {
  return (hostname: string, options: { all?: boolean; family?: number; hints?: number }, cb: LookupCallback): void => {
    resolve(hostname, { family: options.family, hints: options.hints, all: true }, (err, addresses) => {
      if (err) return cb(err);
      const host = normalizeHost(hostname);
      const ok = isAllowedHost(host) ? addresses : addresses.filter((a) => !isForbiddenIp(a.address));
      if (ok.length === 0) return cb(new ForbiddenUrlError(`host proibido (resolve para endereço interno): ${hostname}`));
      if (options.all) return cb(null, ok);
      cb(null, ok[0].address, ok[0].family);
    });
  };
}

/** Dispatcher do undici com o `lookup` filtrado; serve a `fetch` e a `request`. */
export const safeDispatcher = new Agent({ connect: { lookup: makeSafeLookup() as never } });

export interface SafeFetchOptions {
  /** Injetável para teste. Default: o `fetch` global no momento da chamada. */
  fetchImpl?: typeof fetch;
  maxRedirects?: number;
  /** Sinal novo a cada salto (em vez de um só para a cadeia toda). */
  hopTimeoutMs?: number;
}

/**
 * `fetch` para URL de terceiro. Segue redirect como `redirect: "follow"` (GET e
 * HEAD mantêm o método; `Location` relativo vale; 3xx sem `Location` é devolvido)
 * e valida cada salto. `res.url` é a URL do último salto. Com
 * `redirect: "manual"` no `init`, valida a URL e devolve o 3xx sem seguir.
 *
 * Lança `ForbiddenUrlError` ou `RedirectLimitError`; o resto sai como no `fetch`.
 */
export async function safeFetch(url: string, init: RequestInit = {}, opts: SafeFetchOptions = {}): Promise<Response> {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const max = opts.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  let current = url;
  let method = init.method;
  let body = init.body;
  let headers = init.headers;
  for (let hop = 0; ; hop++) {
    const bad = validateUrl(current);
    if (bad) throw new ForbiddenUrlError(bad);
    let res: Response;
    try {
      res = await fetchImpl(current, {
        ...init,
        ...(method ? { method } : {}),
        ...(body !== undefined ? { body } : {}),
        ...(headers !== undefined ? { headers } : {}),
        redirect: "manual",
        ...(opts.hopTimeoutMs ? { signal: AbortSignal.timeout(opts.hopTimeoutMs) } : {}),
        dispatcher: safeDispatcher,
      } as RequestInit);
    } catch (e) {
      const cause = (e as { cause?: unknown }).cause;
      if (cause instanceof ForbiddenUrlError) throw cause;
      throw e;
    }
    if (init.redirect === "manual" || ![301, 302, 303, 307, 308].includes(res.status)) return res;
    let location = res.headers?.get("location");
    if (!location) return res;
    await res.body?.cancel().catch(() => {});
    if (hop >= max) throw new RedirectLimitError();
    // Header chega em latin1; o fetch reinterpreta bytes não-ASCII como UTF-8.
    if (/[^\x00-\x7f]/.test(location)) location = Buffer.from(location, "latin1").toString("utf8");
    const next = new URL(location, current);
    // #16431: credencial não acompanha o redirect para outra origem (e não volta depois).
    if (headers !== undefined && next.origin !== new URL(current).origin) {
      const kept = new Headers(headers);
      kept.delete("authorization");
      kept.delete("cookie");
      headers = kept;
    }
    current = next.toString();
    const upper = (method ?? "GET").toUpperCase();
    if (((res.status === 301 || res.status === 302) && upper === "POST") || (res.status === 303 && upper !== "HEAD")) {
      method = "GET";
      body = null;
    }
  }
}

/**
 * Lê um stream até `maxBytes` e abandona o resto (sair do laço cancela o
 * stream, tanto o web quanto o do Node).
 */
export async function readStreamCapped(
  stream: AsyncIterable<Uint8Array>,
  maxBytes: number,
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  for await (const chunk of stream) {
    if (size + chunk.length > maxBytes) {
      chunks.push(chunk.subarray(0, maxBytes - size));
      truncated = true;
      break;
    }
    chunks.push(chunk);
    size += chunk.length;
  }
  return { bytes: Buffer.concat(chunks), truncated };
}

/** `res.arrayBuffer()` com teto. Resposta sem stream (dublê de teste) usa o método original. */
export async function readBytesCapped(
  res: Response,
  maxBytes: number = MAX_HTML_BYTES,
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (res.body) return readStreamCapped(res.body as unknown as AsyncIterable<Uint8Array>, maxBytes);
  const all = new Uint8Array(await res.arrayBuffer());
  return { bytes: all.subarray(0, maxBytes), truncated: all.length > maxBytes };
}

/** `res.text()` (UTF-8, como o fetch) com teto. */
export async function readTextCapped(res: Response, maxBytes: number = MAX_HTML_BYTES): Promise<string> {
  if (!res.body) return (await res.text()).slice(0, maxBytes);
  return new TextDecoder().decode((await readBytesCapped(res, maxBytes)).bytes);
}

/**
 * Feed ou sitemap inteiro, ou erro: XML cortado no meio seria lido como fonte
 * com menos artigos, sem aviso.
 */
export async function readFeedText(res: Response): Promise<string> {
  if (!res.body) return res.text();
  const { bytes, truncated } = await readBytesCapped(res, MAX_FEED_BYTES);
  if (truncated) throw new Error(`feed acima do teto de ${MAX_FEED_BYTES} bytes`);
  return new TextDecoder().decode(bytes);
}

/** `body.text()` do `undici.request` com teto. */
export async function readUndiciTextCapped(
  body: AsyncIterable<Uint8Array>,
  maxBytes: number = MAX_HTML_BYTES,
): Promise<string> {
  return new TextDecoder().decode((await readStreamCapped(body, maxBytes)).bytes);
}
