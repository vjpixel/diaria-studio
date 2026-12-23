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
 * execução seguinte, vendo o marcador, regrava os três.
 *
 * Nenhuma mensagem leva valor de segredo, nem o corpo de erro do LinkedIn (que
 * pode ecoar parâmetros): só o status HTTP e o código `error`.
 */
import { LINKEDIN_TOKEN_URL, type FetchFn } from "./linkedin-personal.ts";
import { LINKEDIN_PAGE_DEFAULT_CLIENT_ID, LINKEDIN_PAGE_ENV, UNKNOWN_EXPIRY } from "./linkedin-page-oauth.ts";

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
  /** Grava no Doppler e no `.env`. */
  persist: (secrets: Record<string, string>) => DestinationResult;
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

/**
 * Valores em uso: os da fonte com o access token que vence mais tarde (depois de
 * uma gravação incompleta, uma das duas ficou para trás). Empate fica no vault.
 */
export function currentValues(vault: EnvValues, local: EnvValues): EnvValues {
  const at = (e: EnvValues) => (val(e, LINKEDIN_PAGE_ENV.accessToken) ? time(val(e, LINKEDIN_PAGE_ENV.expiresAt)) || 0 : -1);
  const [first, second] = at(local) > at(vault) ? [local, vault] : [vault, local];
  const out: EnvValues = {};
  for (const key of Object.values(LINKEDIN_PAGE_ENV)) out[key] = val(first, key) || val(second, key) || undefined;
  return out;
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
  if (data.active !== true) throw new Error("introspecção: o token não está ativo");
  if (typeof data.status === "string" && data.status !== "active") throw new Error("introspecção: status diferente de active");
  if (typeof data.scope === "string" && !data.scope.split(/[\s,]+/).includes(REQUIRED_SCOPE)) {
    throw new Error(`introspecção: token sem o escopo ${REQUIRED_SCOPE}`);
  }
  return { expiresAt: typeof data.expires_at === "number" ? new Date(data.expires_at * 1000) : null };
}

/** Grava nos três destinos sob o marcador; um destino que falha não impede os outros. */
function writeEverywhere(deps: RenewDeps, secrets: Record<string, string>, urn: string, ok: "renewed" | "repaired", okMessage: string): RenewResult {
  const tokenExpiresAt = secrets[LINKEDIN_PAGE_ENV.expiresAt];
  const since = deps.pending.read()?.since ?? deps.now.toISOString();
  try {
    deps.pending.write({ since, tokenExpiresAt, failed: ["em andamento"] });
  } catch (e) {
    return {
      exitCode: 1,
      outcome: "failed",
      message: `não consegui escrever ${RENEWAL_PENDING_REL} (${(e as Error).message}); nada foi gravado, o token atual segue valendo`,
    };
  }
  const failed: string[] = [];
  const errors: string[] = [];
  const step = (label: string, run: () => DestinationResult) => {
    try {
      const r = run();
      failed.push(...r.failed);
      errors.push(...r.errors);
    } catch (e) {
      failed.push(label);
      errors.push((e as Error).message);
    }
  };
  step("Doppler/.env", () => deps.persist(secrets));
  step("Worker", () =>
    deps.persistWorker({ [LINKEDIN_PAGE_ENV.accessToken]: secrets[LINKEDIN_PAGE_ENV.accessToken], [LINKEDIN_PAGE_ENV.authorUrn]: urn }),
  );
  if (failed.length === 0) {
    deps.pending.clear();
    return { exitCode: 0, outcome: ok, message: okMessage };
  }
  deps.pending.write({ since, tokenExpiresAt, failed });
  return {
    exitCode: 1,
    outcome: "partial",
    message: `gravação incompleta: falhou ${failed.join(", ")}${errors.length ? ` (${errors.join(" | ")})` : ""}. A próxima execução regrava`,
  };
}

async function run(deps: RenewDeps): Promise<RenewResult> {
  const cur = currentValues(deps.vault, deps.local);
  const refreshToken = val(cur, LINKEDIN_PAGE_ENV.refreshToken);
  if (!refreshToken) {
    return {
      exitCode: 0,
      outcome: "unconfigured",
      message: `falta ${LINKEDIN_PAGE_ENV.refreshToken} no Doppler e no .env; nada a fazer. Para obter, ${CONSENT_HINT}`,
    };
  }
  const clientSecret = val(cur, LINKEDIN_PAGE_ENV.clientSecret);
  const urn = val(cur, LINKEDIN_PAGE_ENV.authorUrn);
  const missing = [!clientSecret && LINKEDIN_PAGE_ENV.clientSecret, !urn && LINKEDIN_PAGE_ENV.authorUrn].filter(Boolean);
  if (missing.length) return { exitCode: 1, outcome: "failed", message: `falta ${missing.join(" e ")}; o token não foi renovado` };
  const clientId = val(cur, LINKEDIN_PAGE_ENV.clientId) || LINKEDIN_PAGE_DEFAULT_CLIENT_ID;

  const now = deps.now.getTime();
  const access = val(cur, LINKEDIN_PAGE_ENV.accessToken);
  const expiresAt = access ? time(val(cur, LINKEDIN_PAGE_ENV.expiresAt)) : NaN;
  const pending = deps.pending.read();
  // Marcador de um token que nenhuma fonte guardou não se conserta regravando: renova de novo.
  const repairable = pending !== null && expiresAt >= Date.parse(pending.tokenExpiresAt) && expiresAt > now;
  if (!pending && expiresAt - now > RENEW_WHEN_REMAINING_MS) {
    return { exitCode: 0, outcome: "fresh", message: `token com ${Math.floor((expiresAt - now) / DAY_MS)} dia(s); renova quando faltarem 21` };
  }

  if (deps.dryRun) {
    const what = repairable
      ? "regravaria o token atual nos três destinos (gravação anterior incompleta)"
      : "pediria um token novo ao LinkedIn, conferiria na introspecção e gravaria no Doppler, no .env e no Worker";
    return { exitCode: 0, outcome: "dry_run", message: `--dry-run: ${what}. Nada foi chamado no LinkedIn nem gravado` };
  }

  let currentDead = false;
  if (repairable) {
    let active = true;
    try {
      await introspectPageToken(deps.fetchFn, { token: access, clientId, clientSecret });
    } catch {
      active = false;
    }
    if (active) {
      const secrets: Record<string, string> = {
        [LINKEDIN_PAGE_ENV.accessToken]: access,
        [LINKEDIN_PAGE_ENV.expiresAt]: val(cur, LINKEDIN_PAGE_ENV.expiresAt),
        [LINKEDIN_PAGE_ENV.refreshToken]: refreshToken,
      };
      const refreshExp = val(cur, LINKEDIN_PAGE_ENV.refreshExpiresAt);
      if (refreshExp) secrets[LINKEDIN_PAGE_ENV.refreshExpiresAt] = refreshExp;
      return writeEverywhere(deps, secrets, urn, "repaired", "gravação anterior incompleta consertada nos três destinos");
    }
    currentDead = true;
  }

  const refreshUntil = time(val(cur, LINKEDIN_PAGE_ENV.refreshExpiresAt));
  if (refreshUntil <= now) {
    return { exitCode: 1, outcome: "failed", message: `o refresh_token venceu; ${CONSENT_HINT}` };
  }
  const data = await postForm(
    deps.fetchFn,
    LINKEDIN_TOKEN_URL,
    { grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId, client_secret: clientSecret },
    "renovação",
  );
  const newAccess = typeof data.access_token === "string" ? data.access_token : "";
  if (!newAccess) throw new Error("renovação: a resposta veio sem access_token");
  const checked = await introspectPageToken(deps.fetchFn, { token: newAccess, clientId, clientSecret });
  const newExpiry =
    checked.expiresAt ?? (typeof data.expires_in === "number" ? new Date(now + data.expires_in * 1000) : null);
  if (!newExpiry || !Number.isFinite(newExpiry.getTime())) throw new Error("renovação: sem validade do token novo");
  // No fim do refresh_token o token novo vence junto com ele: trocar não ganha nada.
  if (!currentDead && newExpiry.getTime() <= expiresAt + DAY_MS) {
    return {
      exitCode: 1,
      outcome: "failed",
      message: `o token novo não vence depois do atual (o refresh_token está no fim); mantive o atual. ${CONSENT_HINT}`,
    };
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
}

/** Nunca lança: erro antes da gravação vira `failed`, com o token atual intacto. */
export async function renewPageToken(deps: RenewDeps): Promise<RenewResult> {
  try {
    return await run(deps);
  } catch (e) {
    return { exitCode: 1, outcome: "failed", message: `${(e as Error).message}; o token atual segue valendo` };
  }
}
