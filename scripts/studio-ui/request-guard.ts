/**
 * request-guard.ts (#16367)
 *
 * Conferência de origem de TODA requisição ao studio-server, antes de qualquer
 * rota: `Host` numa allowlist; escrita (e GET com efeito) só de página do
 * próprio Studio; no host publicado pelo tunnel, JWT do Cloudflare Access
 * quando configurado. Uso e variáveis: `docs/studio-ui-remote-setup.md`.
 *
 * Caminhos de acesso legítimos cobertos:
 *   - loopback (`127.0.0.1`, `localhost`, `[::1]`), em QUALQUER porta: inclui
 *     `ssh -L 8080:127.0.0.1:4174`, onde a porta do navegador não é a do server;
 *   - host público do tunnel (`studio.diar.ia.br`) e o host de
 *     `STUDIO_REMOTE_URL` / `STUDIO_PUBLIC_BASE_URL`;
 *   - qualquer outro (ex: nome `*.ts.net` de um `tailscale serve`) via
 *     `STUDIO_ALLOWED_HOSTS`.
 *
 * Cliente que não é navegador (curl, alarme de liveness, scripts) não manda
 * `Origin` nem `Sec-Fetch-Site` e segue funcionando sem o header do front.
 */

import { createPublicKey, verify as verifySignature, type JsonWebKey } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";

/** Header que o front manda em toda escrita (força preflight entre origens). */
export const STUDIO_REQUEST_HEADER = "x-studio-request";
/** Cloudflare Access põe o JWT neste header em toda requisição autenticada. */
export const ACCESS_JWT_HEADER = "cf-access-jwt-assertion";

const DEFAULT_PUBLIC_HOST = "studio.diar.ia.br";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
/** Parâmetros de GET que forçam coleta ao vivo (cota de API, escrita em `data/`). */
const EFFECT_PARAMS = ["fresh", "refresh"];

export interface AccessConfig {
  /** `https://<time>.cloudflareaccess.com`, sem barra final. */
  teamDomain: string;
  /** AUD tag da Access Application. */
  aud: string;
}

export interface GuardConfig {
  /** Hostnames não-loopback aceitos (sem porta, minúsculos). */
  allowedHosts: Set<string>;
  /** Subconjunto publicado atrás do Cloudflare Access. */
  accessHosts: Set<string>;
  /** `null` = Access não configurado (nada de JWT, só aviso no log);
   * `"incomplete"` = só uma das duas variáveis: recusa o host público. */
  access: AccessConfig | "incomplete" | null;
}

/** `host[:porta]` -> `{ host: "host[:porta]" normalizado, hostname }`, ou `null`. */
function parseAuthority(value: string): { host: string; hostname: string } | null {
  if (!value || /[\s/\\?#@,]/.test(value)) return null;
  try {
    const url = new URL(`http://${value}`);
    return { host: url.host, hostname: url.hostname.replace(/\.$/, "") };
  } catch {
    return null;
  }
}

function hostnameOf(value: string | undefined): string | null {
  const raw = value?.trim();
  if (!raw) return null;
  try {
    return new URL(raw.includes("://") ? raw : `http://${raw}`).hostname.toLowerCase().replace(/\.$/, "") || null;
  } catch {
    return null;
  }
}

export function loadGuardConfig(env: NodeJS.ProcessEnv = process.env): GuardConfig {
  const accessHosts = new Set([DEFAULT_PUBLIC_HOST]);
  const remote = hostnameOf(env.STUDIO_REMOTE_URL);
  if (remote && !LOOPBACK_HOSTS.has(remote)) accessHosts.add(remote);

  const allowedHosts = new Set(accessHosts);
  for (const raw of [env.STUDIO_PUBLIC_BASE_URL, ...(env.STUDIO_ALLOWED_HOSTS ?? "").split(",")]) {
    const name = hostnameOf(raw);
    if (name) allowedHosts.add(name);
  }

  const team = env.STUDIO_ACCESS_TEAM_DOMAIN?.trim().replace(/\/+$/, "") ?? "";
  const aud = env.STUDIO_ACCESS_AUD?.trim() ?? "";
  let access: GuardConfig["access"] = null;
  if (team && aud) access = { teamDomain: team.includes("://") ? team : `https://${team}`, aud };
  else if (team || aud) access = "incomplete";

  return { allowedHosts, accessHosts, access };
}

export type GuardDecision =
  | { ok: true; accessHost: boolean }
  | { ok: false; error: string };

export interface GuardRequest {
  method?: string;
  url?: string;
  headers: IncomingHttpHeaders;
}

function single(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/** Decisão síncrona e pura sobre Host, Origin, Sec-Fetch-Site e o header do front. */
export function checkRequest(req: GuardRequest, config: GuardConfig): GuardDecision {
  const { headers } = req;
  const method = (req.method ?? "GET").toUpperCase();
  const rawHost = single(headers.host) ?? "";
  const target = parseAuthority(rawHost);
  if (!target || !(LOOPBACK_HOSTS.has(target.hostname) || config.allowedHosts.has(target.hostname))) {
    return {
      ok: false,
      error:
        `Host "${rawHost}" não está na allowlist do Studio. Se é um endereço seu, adicione-o em ` +
        "STUDIO_ALLOWED_HOSTS no .env do checkout que roda o Studio (lista separada por vírgula) " +
        "e reinicie o diaria-studio-server.",
    };
  }
  const accessHost = config.accessHosts.has(target.hostname);

  const isWrite = method !== "GET" && method !== "HEAD";
  let hasEffect = isWrite;
  if (!isWrite) {
    const query = new URLSearchParams((req.url ?? "").split("?").slice(1).join("?"));
    hasEffect = EFFECT_PARAMS.some((p) => query.get(p) === "1");
  }
  if (!hasEffect) return { ok: true, accessHost };

  const fetchSite = single(headers["sec-fetch-site"]);
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    return {
      ok: false,
      error: `ação recusada: pedido vindo de outro site (Sec-Fetch-Site: ${fetchSite}). Abra o Studio pelo endereço dele e repita.`,
    };
  }
  if (!isWrite) return { ok: true, accessHost };

  const origin = single(headers.origin);
  if (origin !== undefined) {
    let from: URL | null = null;
    try {
      from = new URL(origin);
    } catch {
      from = null; // "null" (iframe sandbox, redirect entre origens) cai aqui
    }
    // Mesma origem, ou um host público configurado (proxy que reescreve Host).
    if (!from || !(from.host === target.host || config.allowedHosts.has(from.hostname))) {
      return {
        ok: false,
        error:
          `escrita recusada: Origin "${origin}" não é o Studio em "${rawHost}". Se é um proxy seu, ` +
          "adicione o host da origem em STUDIO_ALLOWED_HOSTS e reinicie o diaria-studio-server.",
      };
    }
  }

  // Todo navegador atual manda `Origin` em POST/PUT, então "tem Origin ou
  // Sec-Fetch-Site" identifica o navegador. Exigir o header próprio dele fecha
  // o envio sem preflight (form, `text/plain`) sem olhar o Content-Type, que
  // quebraria script que faz `fetch` com corpo string.
  const fromBrowser = origin !== undefined || fetchSite !== undefined;
  if (fromBrowser && headers[STUDIO_REQUEST_HEADER] === undefined) {
    return {
      ok: false,
      error:
        "escrita recusada: falta o header X-Studio-Request. Recarregue a página " +
        "(a aba pode ser anterior à última atualização do Studio).",
    };
  }
  return { ok: true, accessHost };
}

// ── JWT do Cloudflare Access ─────────────────────────────────────────────
// Contrato: https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/
// (chaves em `{team}/cdn-cgi/access/certs`, campo `keys` em JWK; RS256;
// `iss` = team domain; `aud` contém o AUD tag; `exp`/`nbf`).

export type AccessJwk = JsonWebKey & { kid?: string };

export type AccessVerifier = (token: string | undefined) => Promise<{ ok: true } | { ok: false; reason: string }>;

const JWKS_TTL_MS = 60 * 60 * 1000;
/** Intervalo mínimo entre buscas do JWKS (kid desconhecido não vira flood). */
const JWKS_MIN_REFETCH_MS = 30 * 1000;
const CLOCK_SKEW_S = 60;
/**
 * Prazo máximo, desde a última busca BEM-SUCEDIDA, em que uma chave em cache
 * ainda vale quando renovar o JWKS falha. Depois dele, falha fechada. A Access
 * troca de chave a cada 6 semanas e mantém a anterior por 7 dias.
 */
export const JWKS_MAX_STALE_MS = 24 * 60 * 60 * 1000;

export function createAccessVerifier(
  config: AccessConfig,
  opts: { fetchImpl?: typeof fetch; now?: () => number; warn?: (message: string) => void } = {},
): AccessVerifier {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const now = opts.now ?? Date.now;
  let keys: AccessJwk[] = [];
  let fetchedAt = -Infinity;
  let failedAt = -Infinity;
  const warn = opts.warn ?? ((message: string) => console.warn(message));

  async function refresh(): Promise<void> {
    const res = await fetchImpl(`${config.teamDomain}/cdn-cgi/access/certs`, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`JWKS HTTP ${res.status}`);
    const body = (await res.json()) as { keys?: AccessJwk[] };
    if (!Array.isArray(body.keys) || body.keys.length === 0) throw new Error("JWKS sem chaves");
    keys = body.keys;
    fetchedAt = now();
  }

  async function keyFor(kid: string): Promise<AccessJwk | undefined> {
    const find = () => keys.find((k) => k.kid === kid);
    const age = now() - fetchedAt;
    if (find() && age < JWKS_TTL_MS) return find();
    // Chave vencida mas ainda dentro do prazo: serve se a renovação falhar.
    const stale = () => (now() - fetchedAt < JWKS_MAX_STALE_MS ? find() : undefined);
    // Após uma falha, quem tem chave utilizável não espera outra busca já.
    if (stale() && now() - failedAt < JWKS_MIN_REFETCH_MS) return stale();
    if (age >= JWKS_MIN_REFETCH_MS) {
      try {
        await refresh();
      } catch (e) {
        failedAt = now();
        const fallback = stale();
        if (!fallback) throw e;
        const hours = ((now() - fetchedAt) / 3_600_000).toFixed(1);
        warn(
          `[studio-server] falha ao renovar as chaves do Cloudflare Access (${(e as Error).message}); ` +
            `usando a chave em cache, obtida há ${hours}h (vale até ${JWKS_MAX_STALE_MS / 3_600_000}h).`,
        );
        return fallback;
      }
    }
    return find();
  }

  return async (token) => {
    const fail = (reason: string) => ({ ok: false as const, reason });
    if (!token) return fail("header Cf-Access-Jwt-Assertion ausente");
    const parts = token.split(".");
    if (parts.length !== 3) return fail("JWT malformado");
    try {
      const decode = (s: string) => JSON.parse(Buffer.from(s, "base64url").toString("utf8")) as Record<string, unknown>;
      const header = decode(parts[0]);
      if (header.alg !== "RS256" || typeof header.kid !== "string") return fail("alg/kid inesperado");
      const jwk = await keyFor(header.kid);
      if (!jwk) return fail("kid desconhecido");
      const signed = verifySignature(
        "RSA-SHA256",
        Buffer.from(`${parts[0]}.${parts[1]}`),
        createPublicKey({ key: jwk, format: "jwk" }),
        Buffer.from(parts[2], "base64url"),
      );
      if (!signed) return fail("assinatura inválida");
      const claims = decode(parts[1]);
      const nowS = now() / 1000;
      if (typeof claims.exp !== "number" || claims.exp < nowS - CLOCK_SKEW_S) return fail("JWT expirado");
      if (typeof claims.nbf === "number" && claims.nbf > nowS + CLOCK_SKEW_S) return fail("JWT ainda não vale");
      if (claims.iss !== config.teamDomain) return fail("iss não bate com o team domain");
      const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
      if (!aud.includes(config.aud)) return fail("aud não bate");
      return { ok: true };
    } catch (e) {
      return fail(`falha ao validar: ${(e as Error).message}`);
    }
  };
}
