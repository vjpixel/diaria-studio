/**
 * linkedin-page-token-renewal.ts (#16245) — renova o token de 60 dias da PÁGINA
 * diar.ia.br no LinkedIn com o `refresh_token`, sem interação. Miolo com todo o
 * I/O injetado; o CLI é `scripts/linkedin-page-token-renew.ts`.
 *
 * Contrato (documentação oficial, consultada em 23/12/2026):
 *  - https://learn.microsoft.com/en-us/linkedin/shared/authentication/programmatic-refresh-tokens
 *    POST `oauth/v2/accessToken` (form) com `grant_type=refresh_token`,
 *    `refresh_token`, `client_id`, `client_secret`; devolve `access_token`,
 *    `expires_in`, `refresh_token`, `refresh_token_expires_in`. A validade do
 *    refresh_token NÃO reinicia a cada uso: conta os 365 dias do consentimento, e
 *    no fim dela só um novo OAuth resolve.
 *  - https://learn.microsoft.com/en-us/linkedin/shared/authentication/token-introspection
 *    POST `oauth/v2/introspectToken` (form) com `client_id`, `client_secret`,
 *    `token`; `active` é obrigatório, `status`, `scope` (separado por vírgula) e
 *    `expires_at` (epoch em segundos) são opcionais.
 *
 * Falha parcial: antes de gravar, um marcador (sem valor de segredo) registra a
 * gravação em andamento; só some quando Doppler, `.env` e Worker aceitam. A
 * ordem da gravação está em `linkedin-page-token-persist.ts`.
 * Com marcador, ou com Doppler e `.env` divergindo, a validade que vale é a da
 * introspecção de cada token, e o ativo que vence por último é regravado.
 *
 * Nenhuma mensagem leva valor de segredo, nem o corpo de erro do LinkedIn (que
 * pode ecoar parâmetros): só o status HTTP e o código `error`.
 */
import { LINKEDIN_TOKEN_URL, type FetchFn } from "./linkedin-personal.ts";
import { LINKEDIN_PAGE_DEFAULT_CLIENT_ID, LINKEDIN_PAGE_ENV, UNKNOWN_EXPIRY } from "./linkedin-page-oauth.ts";
import { persistPageSecrets } from "./linkedin-page-token-persist.ts";
import type { DopplerSet } from "./secret-persist.ts";

export const LINKEDIN_INTROSPECT_URL = "https://www.linkedin.com/oauth/v2/introspectToken";
/** Renova quando faltam ≤21 dias: antes da faixa de 14 em que o alarme abre issue. */
export const RENEW_WHEN_REMAINING_MS = 21 * 86_400_000;
export const RENEWAL_PENDING_REL = "data/linkedin-page/renewal-pending.json";
const DAY_MS = 86_400_000;
const REQUIRED_SCOPE = "w_organization_social";
const CONSENT_HINT = "rode `npx tsx scripts/linkedin-page-oauth.ts` no Neo, logado como admin da página";

export type EnvValues = Record<string, string | undefined>;
/** Gravação em andamento ou incompleta. Só datas e nomes, nunca valores. */
export type PendingRenewal = { since: string; tokenExpiresAt: string; failed: string[] };
export type DestinationResult = { failed: string[]; errors: string[] };

export type RenewDeps = {
  /** Vault do Doppler (`diaria-studio/dev`). */
  vault: EnvValues;
  /** `.env` desta máquina. */
  local: EnvValues;
  now: Date;
  fetchFn: FetchFn;
  dryRun: boolean;
  pending: { read: () => PendingRenewal | null; write: (p: PendingRenewal) => void; clear: () => void };
  /** Grava UM segredo no Doppler. */
  dopplerSet: DopplerSet;
  /** Conteúdo do `.env` desta máquina. */
  envFile: { read: () => string | null; write: (content: string) => void };
  /** Sobe token e URN no Worker e confere. */
  persistWorker: (secrets: Record<string, string>) => DestinationResult;
};

export type RenewResult = {
  exitCode: 0 | 1;
  outcome: "unconfigured" | "fresh" | "dry_run" | "renewed" | "repaired" | "failed" | "partial";
  message: string;
};

const val = (env: EnvValues, key: string): string => (env[key] ?? "").trim();
const time = (raw: string): number => (/^\d{4}-\d{2}-\d{2}T/.test(raw) ? Date.parse(raw) : NaN);

/** O LinkedIn respondeu e o token não serve (≠ não ter conseguido conferir). */
export class PageTokenRejected extends Error {}

/** Primeiro valor não vazio de cada chave, na ordem das fontes. */
function merge(first: EnvValues, second: EnvValues): EnvValues {
  const out: EnvValues = {};
  for (const key of Object.values(LINKEDIN_PAGE_ENV)) out[key] = val(first, key) || val(second, key) || undefined;
  return out;
}

/** Menor validade gravada para este token; NaN se nenhuma fonte tem data legível. */
function recordedExpiry(sources: EnvValues[], token: string): number {
  const dates = sources
    .filter((e) => val(e, LINKEDIN_PAGE_ENV.accessToken) === token)
    .map((e) => time(val(e, LINKEDIN_PAGE_ENV.expiresAt)))
    .filter(Number.isFinite);
  return dates.length ? Math.min(...dates) : NaN;
}

async function postForm(fetchFn: FetchFn, url: string, params: Record<string, string>, label: string): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await fetchFn(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(params).toString(),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (e) {
    throw new Error(`${label}: falha de rede (${(e as Error).name})`);
  }
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(await res.text()) as Record<string, unknown>;
  } catch {
    throw new Error(`${label}: resposta não-JSON (HTTP ${res.status})`);
  }
  if (!res.ok) {
    const code = typeof data?.error === "string" && /^[a-z_]{1,40}$/.test(data.error) ? `, ${data.error}` : "";
    throw new Error(`${label} falhou (HTTP ${res.status}${code})`);
  }
  return data ?? {};
}

/** Confere o token na introspecção; devolve o vencimento informado, se vier. Lança se não servir. */
export async function introspectPageToken(
  fetchFn: FetchFn,
  args: { token: string; clientId: string; clientSecret: string },
): Promise<{ expiresAt: Date | null }> {
  const data = await postForm(
    fetchFn,
    LINKEDIN_INTROSPECT_URL,
    { client_id: args.clientId, client_secret: args.clientSecret, token: args.token },
    "introspecção",
  );
  if (data.active !== true) throw new PageTokenRejected("introspecção: o token não está ativo");
  if (typeof data.status === "string" && data.status !== "active") throw new PageTokenRejected("introspecção: status diferente de active");
  if (typeof data.scope === "string" && !data.scope.split(/[\s,]+/).includes(REQUIRED_SCOPE)) {
    throw new PageTokenRejected(`introspecção: token sem o escopo ${REQUIRED_SCOPE}`);
  }
  return { expiresAt: typeof data.expires_at === "number" ? new Date(data.expires_at * 1000) : null };
}

/** Grava nos três destinos sob o marcador. */
function writeEverywhere(deps: RenewDeps, secrets: Record<string, string>, urn: string, ok: "renewed" | "repaired", okMessage: string): RenewResult {
  const tokenExpiresAt = secrets[LINKEDIN_PAGE_ENV.expiresAt];
  const since = deps.pending.read()?.since ?? deps.now.toISOString();
  try {
    deps.pending.write({ since, tokenExpiresAt, failed: ["em andamento"] });
  } catch (e) {
    return {
      exitCode: 1,
      outcome: "failed",
      message: `não consegui escrever ${RENEWAL_PENDING_REL} (${(e as Error).message}); nada foi gravado`,
    };
  }
  const p = persistPageSecrets({ secrets, dopplerSet: deps.dopplerSet, envPath: ".env", readEnv: () => deps.envFile.read(), writeEnv: (_, c) => deps.envFile.write(c) });
  const failed = p.dopplerFailed.map((n) => `Doppler ${n}`);
  const errors = [...p.dopplerErrors];
  if (p.envError) {
    failed.push(".env");
    errors.push(p.envError);
  }
  try {
    const w = deps.persistWorker({ [LINKEDIN_PAGE_ENV.accessToken]: secrets[LINKEDIN_PAGE_ENV.accessToken], [LINKEDIN_PAGE_ENV.authorUrn]: urn });
    failed.push(...w.failed);
    errors.push(...w.errors);
  } catch (e) {
    failed.push("Worker");
    errors.push((e as Error).message);
  }
  const summary = failed.length
    ? `gravação incompleta: falhou ${failed.join(", ")}${errors.length ? ` (${[...new Set(errors)].join(" | ")})` : ""}. A próxima execução regrava`
    : okMessage;
  try {
    if (failed.length === 0) deps.pending.clear();
    else deps.pending.write({ since, tokenExpiresAt, failed });
  } catch (e) {
    return {
      exitCode: 1,
      outcome: "partial",
      message: `${summary}; a gravação aconteceu, mas o marcador ${RENEWAL_PENDING_REL} ficou (${(e as Error).message})`,
    };
  }
  return failed.length ? { exitCode: 1, outcome: "partial", message: summary } : { exitCode: 0, outcome: ok, message: summary };
}

type TokenState = { active: true; expiresAt: number } | { active: false };

async function run(deps: RenewDeps): Promise<RenewResult> {
  const { vault, local } = deps;
  const sources = [vault, local];
  // Config (client secret, URN): o vault manda. Os tokens são escolhidos abaixo.
  const config = merge(vault, local);
  const pending = deps.pending.read();
  if (!val(config, LINKEDIN_PAGE_ENV.refreshToken)) {
    const missingToken = `falta ${LINKEDIN_PAGE_ENV.refreshToken} no Doppler e no .env`;
    if (pending) {
      return { exitCode: 1, outcome: "failed", message: `${missingToken} e há gravação incompleta (${RENEWAL_PENDING_REL}); ${CONSENT_HINT}` };
    }
    return { exitCode: 0, outcome: "unconfigured", message: `${missingToken}; nada a fazer. Para obter, ${CONSENT_HINT}` };
  }
  const clientSecret = val(config, LINKEDIN_PAGE_ENV.clientSecret);
  const urn = val(config, LINKEDIN_PAGE_ENV.authorUrn);
  const missing = [!clientSecret && LINKEDIN_PAGE_ENV.clientSecret, !urn && LINKEDIN_PAGE_ENV.authorUrn].filter(Boolean);
  if (missing.length) return { exitCode: 1, outcome: "failed", message: `falta ${missing.join(" e ")}; o token não foi renovado` };
  const clientId = val(config, LINKEDIN_PAGE_ENV.clientId) || LINKEDIN_PAGE_DEFAULT_CLIENT_ID;

  const now = deps.now.getTime();
  const tokens = [...new Set(sources.map((e) => val(e, LINKEDIN_PAGE_ENV.accessToken)).filter(Boolean))];
  const diverged = [
    LINKEDIN_PAGE_ENV.accessToken,
    LINKEDIN_PAGE_ENV.expiresAt,
    LINKEDIN_PAGE_ENV.refreshToken,
    LINKEDIN_PAGE_ENV.refreshExpiresAt,
  ].some((k) => val(vault, k) && val(local, k) && val(vault, k) !== val(local, k));
  // Suspeito: a validade gravada não basta, quem decide é a introspecção.
  const suspect = pending !== null || diverged;
  let access = tokens[0] ?? "";
  let expiresAt = access ? recordedExpiry(sources, access) : NaN;
  if (!suspect && expiresAt - now > RENEW_WHEN_REMAINING_MS) {
    return { exitCode: 0, outcome: "fresh", message: `token com ${Math.floor((expiresAt - now) / DAY_MS)} dia(s); renova quando faltarem 21` };
  }

  if (deps.dryRun) {
    const what = suspect
      ? "conferiria na introspecção os tokens gravados (gravação incompleta ou Doppler e .env divergentes) e regravaria o bom ou pediria um novo"
      : "pediria um token novo ao LinkedIn, conferiria na introspecção e gravaria no Doppler, no .env e no Worker";
    return { exitCode: 0, outcome: "dry_run", message: `--dry-run: ${what}. Nada foi chamado no LinkedIn nem gravado` };
  }

  /** Lança quando não dá para saber (rede, HTTP): isso não é token morto. */
  const stateOf = async (token: string): Promise<TokenState> => {
    try {
      const { expiresAt: told } = await introspectPageToken(deps.fetchFn, { token, clientId, clientSecret });
      return { active: true, expiresAt: told ? told.getTime() : recordedExpiry(sources, token) };
    } catch (e) {
      if (e instanceof PageTokenRejected) return { active: false };
      throw new Error(`não consegui conferir o token atual (${(e as Error).message})`);
    }
  };

  let currentDead = false;
  if (suspect && tokens.length) {
    let best: { token: string; expiresAt: number } | null = null;
    for (const token of tokens) {
      const state = await stateOf(token);
      if (state.active && (!best || state.expiresAt > best.expiresAt)) best = { token, expiresAt: state.expiresAt };
    }
    currentDead = best === null;
    access = best?.token ?? access;
    expiresAt = best?.expiresAt ?? NaN;
  }
  // refresh_token da fonte que tem o access token escolhido. Com o mesmo access token nas
  // duas, o de validade mais distante (ausente perde); empate fica no .env, porque o
  // Doppler só grava refresh_token depois de aceitar o access token.
  const has = (e: EnvValues) => val(e, LINKEDIN_PAGE_ENV.accessToken) === access;
  const refreshEnd = (e: EnvValues) => time(val(e, LINKEDIN_PAGE_ENV.refreshExpiresAt)) || 0;
  const fromVault = has(vault) && (!has(local) || refreshEnd(vault) > refreshEnd(local));
  const cur = fromVault ? merge(vault, local) : merge(local, vault);
  const refreshToken = val(cur, LINKEDIN_PAGE_ENV.refreshToken);

  // Marcador de um token que nenhuma fonte guardou não se conserta regravando: renova de novo.
  const lost = pending !== null && !(expiresAt > Date.parse(pending.tokenExpiresAt) - DAY_MS);
  const usable = suspect && !currentDead && !lost && expiresAt > now;
  const repair = (): RenewResult => {
    const secrets: Record<string, string> = {
      [LINKEDIN_PAGE_ENV.accessToken]: access,
      [LINKEDIN_PAGE_ENV.expiresAt]: new Date(expiresAt).toISOString(),
      [LINKEDIN_PAGE_ENV.refreshToken]: refreshToken,
    };
    const refreshExp = val(cur, LINKEDIN_PAGE_ENV.refreshExpiresAt);
    if (refreshExp) secrets[LINKEDIN_PAGE_ENV.refreshExpiresAt] = refreshExp;
    return writeEverywhere(deps, secrets, urn, "repaired", "Doppler, .env e Worker regravados com o token ativo que vence por último");
  };
  if (usable && expiresAt - now > RENEW_WHEN_REMAINING_MS) return repair();

  const renew = async (): Promise<RenewResult> => {
    const refreshUntil = time(val(cur, LINKEDIN_PAGE_ENV.refreshExpiresAt));
    if (refreshUntil <= now) throw new Error(`o refresh_token venceu; ${CONSENT_HINT}`);
    let data: Record<string, unknown>;
    try {
      data = await postForm(
        deps.fetchFn,
        LINKEDIN_TOKEN_URL,
        { grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId, client_secret: clientSecret },
        "renovação",
      );
    } catch (e) {
      if (!(e as Error).message.includes("invalid_grant")) throw e;
      throw new Error(`${(e as Error).message}: o refresh_token não vale mais e só um novo login resolve, ${CONSENT_HINT}`);
    }
    const newAccess = typeof data.access_token === "string" ? data.access_token : "";
    if (!newAccess) throw new Error("renovação: a resposta veio sem access_token");
    const checked = await introspectPageToken(deps.fetchFn, { token: newAccess, clientId, clientSecret });
    const newExpiry =
      checked.expiresAt ?? (typeof data.expires_in === "number" ? new Date(now + data.expires_in * 1000) : null);
    if (!newExpiry || !Number.isFinite(newExpiry.getTime())) throw new Error("renovação: sem validade do token novo");
    // No fim do refresh_token o token novo vence junto com ele: trocar não ganha nada.
    if (!currentDead && newExpiry.getTime() <= expiresAt + DAY_MS) {
      // Só descarta o novo se o atual estiver mesmo ativo.
      const state: TokenState = suspect ? { active: true, expiresAt } : await stateOf(access);
      if (state.active && newExpiry.getTime() <= state.expiresAt + DAY_MS) {
        throw new Error(
          `o token novo não vence depois do atual (o refresh_token está no fim), que vence em ${new Date(state.expiresAt).toISOString()}. ${CONSENT_HINT}`,
        );
      }
    }
    const secrets: Record<string, string> = {
      [LINKEDIN_PAGE_ENV.accessToken]: newAccess,
      [LINKEDIN_PAGE_ENV.expiresAt]: newExpiry.toISOString(),
      [LINKEDIN_PAGE_ENV.refreshToken]: typeof data.refresh_token === "string" && data.refresh_token ? data.refresh_token : refreshToken,
    };
    const refreshExp =
      typeof data.refresh_token_expires_in === "number"
        ? new Date(now + data.refresh_token_expires_in * 1000).toISOString()
        : val(cur, LINKEDIN_PAGE_ENV.refreshExpiresAt) || UNKNOWN_EXPIRY;
    secrets[LINKEDIN_PAGE_ENV.refreshExpiresAt] = refreshExp;
    return writeEverywhere(deps, secrets, urn, "renewed", `token renovado; vence ${newExpiry.toISOString()}`);
  };
  try {
    return await renew();
  } catch (e) {
    if (!usable) throw e;
    // Não deu para renovar, mas há um token bom: os destinos não ficam divergentes.
    const r = repair();
    return { exitCode: 1, outcome: r.outcome === "partial" ? "partial" : "failed", message: `${(e as Error).message}. ${r.message}` };
  }
}

/** Nunca lança: erro antes da gravação vira `failed`, sem nada gravado. */
export async function renewPageToken(deps: RenewDeps): Promise<RenewResult> {
  try {
    return await run(deps);
  } catch (e) {
    return { exitCode: 1, outcome: "failed", message: `${(e as Error).message}; nada foi gravado` };
  }
}
