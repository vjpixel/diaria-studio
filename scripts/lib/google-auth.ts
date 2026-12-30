/**
 * scripts/lib/google-auth.ts
 *
 * Módulo compartilhado de autenticação OAuth 2.0 para as APIs do Google.
 * Usa o refresh_token salvo em `~/.config/diaria/.credentials.json` (ou, por
 * compatibilidade, `data/.credentials.json`; #16377) para obter um
 * access_token válido. Renova automaticamente quando próximo de expirar.
 *
 * Sem dependências externas — usa fetch nativo do Node 18+.
 *
 * #14001: movido de `scripts/google-auth.ts`, que segue no mesmo caminho só
 * reexportando este módulo (regra 5 de `test/lib-boundary.test.ts`: código de
 * `scripts/lib/` não importa CLI de topo). Importar daqui a partir de lib.
 */

import { createHash } from "node:crypto";
import { readFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "./atomic-write.ts";
import { GOOGLE_CREDENTIALS_FILE, resolveSecretFile } from "./secret-files.ts";

const TOKEN_URL = "https://oauth2.googleapis.com/token";

/**
 * #4344: nome do env var que testes usam para apontar `google-auth.ts` pra um
 * path de credenciais FAKE (mkdtempSync), evitando escrita direta em
 * `data/.credentials.json` REAL — o arquivo compartilhado via Google Drive entre
 * máquinas que `test/drive-sync.test.ts` corrompeu por corrida entre workers
 * paralelos (#4344). Resolvido dinamicamente a cada chamada (função, não um
 * const capturado no import) para que testes possam setar/restaurar o env var
 * em `beforeEach`/`afterEach` sem precisar re-importar o módulo. **Nunca**
 * setar este env var fora de testes.
 */
export const CREDENTIALS_PATH_TEST_OVERRIDE_ENV = "DIARIA_TEST_CREDENTIALS_PATH";

function credentialsPath(): string {
  return process.env[CREDENTIALS_PATH_TEST_OVERRIDE_ENV] || resolveSecretFile(GOOGLE_CREDENTIALS_FILE);
}

/**
 * #16190: o access token (e o vencimento) NÃO são mais gravados em
 * `data/.credentials.json`. O arquivo é sincronizado entre máquinas (bisync do
 * Drive) e era reescrito a cada renovação, de hora em hora, por tasks de várias
 * máquinas: cada reescrita concorrente virava uma cópia `.conflictN` com a
 * credencial dentro (8 cópias entre 02/12 e 22/12/2026, nas quais só
 * `access_token` e `expiry_ms` divergiam). O access token dura 1h e é
 * descartável; vive num cache LOCAL por máquina, fora de `data/` e do git,
 * com permissão 0600. O arquivo compartilhado guarda só o que precisa ser
 * compartilhado: client e refresh token.
 *
 * Teste: aponta o cache para um arquivo falso (nunca o `~/.cache` real).
 * Sem este override, se `DIARIA_TEST_CREDENTIALS_PATH` estiver setado o cache
 * fica ao lado dele (hermético). **Nunca** setar fora de testes.
 */
export const TOKEN_CACHE_PATH_TEST_OVERRIDE_ENV = "DIARIA_TEST_GOOGLE_TOKEN_CACHE_PATH";

/** Caminho do cache local do access token desta máquina (#16190). */
export function tokenCachePath(): string {
  const direct = process.env[TOKEN_CACHE_PATH_TEST_OVERRIDE_ENV];
  if (direct) return direct;
  const credsOverride = process.env[CREDENTIALS_PATH_TEST_OVERRIDE_ENV];
  if (credsOverride) return `${credsOverride}.token-cache.json`;
  const base = process.env.XDG_CACHE_HOME || join(homedir(), ".cache");
  return join(base, "diaria", "google-access-token.json");
}

/** Se as credenciais OAuth do projeto existem nesta máquina (sem ler nem renovar o token, #13334). */
export function googleCredentialsPresent(): boolean {
  return existsSync(credentialsPath());
}

export interface GoogleCredentials {
  client_id: string;
  client_secret: string;
  /** Legado (#16190): só `oauth-setup.ts` ainda grava; o refresh não toca. */
  access_token?: string;
  refresh_token: string;
  /** Legado (#16190): epoch ms de expiração do `access_token` legado. */
  expiry_ms?: number;
  /** #16190: escopos concedidos, gravado pelo `oauth-setup.ts`; entra na
   * impressão digital do cache. Ausente em creds legadas. */
  scope?: string;
  /** #1973: epoch ms de quando o REFRESH token foi obtido (oauth-setup).
   * Desde 22/10/2026 o app OAuth está publicado em produção (#10785) e o
   * refresh token não vence mais em 7 dias: o stamp ficou só informativo
   * (idade exibida no health-check). Ausente em creds legadas. */
  refresh_obtained_ms?: number;
}

export class GoogleAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GoogleAuthError";
  }
}

function loadCredentials(): GoogleCredentials {
  const path = credentialsPath();
  if (!existsSync(path)) {
    throw new GoogleAuthError(
      `Credenciais não encontradas em ${path}.\n` +
        "Execute: npx tsx scripts/oauth-setup.ts"
    );
  }
  try {
    return JSON.parse(readFileSync(path, "utf8")) as GoogleCredentials;
  } catch (e) {
    throw new GoogleAuthError(`Erro ao ler ${path}: ${e}`);
  }
}

/**
 * #6799: escrita ATÔMICA (write-temp + fsync + rename, `writeFileAtomic`).
 * `~/.config/diaria/.credentials.json` é reescrito quando o refresh token muda e é
 * lido por múltiplos scripts (Drive sync, inbox-drain, upload de imagens,
 * alarmes por Gmail) que podem rodar concorrentemente via Task Scheduler —
 * um `writeFileSync` plano (comportamento anterior) trunca o arquivo antes
 * de escrever; duas execuções concorrentes truncando/escrevendo o MESMO
 * arquivo (2 file descriptors independentes, offsets independentes) podem
 * intercalar bytes de dois processos e deixar um JSON sintaticamente
 * inválido — exatamente a classe de corrupção investigada no #6799.
 * `writeFileAtomic` elimina essa janela: escreve num arquivo temporário
 * (nome único por processo) e troca por `rename`, atômico no NTFS/POSIX —
 * o arquivo final é sempre OU a versão anterior completa OU a nova versão
 * completa, nunca uma mistura parcial de duas escritas concorrentes.
 */
function saveCredentials(creds: GoogleCredentials): void {
  writeFileAtomic(credentialsPath(), JSON.stringify(creds, null, 2) + "\n", { mode: 0o600 });
}

// ── #16190: cache local do access token ──────────────────────────────────────

interface TokenCacheEntry {
  v: 1;
  /** Impressão digital de client + refresh token (+ escopo): cache de outra
   * conta, de outro refresh token ou de outro escopo não vale. */
  fingerprint: string;
  access_token: string;
  expiry_ms: number;
}

const EXPIRY_MARGIN_MS = 90_000;

/** sha256 de client_id, refresh_token e escopo. Não guarda segredo legível. */
export function credentialsFingerprint(creds: Pick<GoogleCredentials, "client_id" | "refresh_token" | "scope">): string {
  return createHash("sha256")
    .update(JSON.stringify([creds.client_id, creds.refresh_token, creds.scope ?? ""]))
    .digest("hex");
}

/** Cache ausente, ilegível, malformado, de outra credencial ou vencido: `null`. */
function readTokenCache(fingerprint: string, now: number): TokenCacheEntry | null {
  try {
    const raw = JSON.parse(readFileSync(tokenCachePath(), "utf8")) as Partial<TokenCacheEntry> | null;
    if (!raw || typeof raw !== "object") return null;
    if (raw.v !== 1 || raw.fingerprint !== fingerprint) return null;
    if (typeof raw.access_token !== "string" || !raw.access_token) return null;
    if (typeof raw.expiry_ms !== "number" || !Number.isFinite(raw.expiry_ms)) return null;
    if (now > raw.expiry_ms - EXPIRY_MARGIN_MS) return null;
    return raw as TokenCacheEntry;
  } catch {
    return null;
  }
}

/** Falha de escrita do cache não derruba a chamada: o token já foi obtido. */
function writeTokenCache(entry: TokenCacheEntry): void {
  const path = tokenCachePath();
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileAtomic(path, JSON.stringify(entry) + "\n", { mode: 0o600 });
  } catch (e) {
    console.error(`[google-auth] aviso: cache local do access token não gravado (${(e as Error).message}); segue sem cache (#16190).`);
  }
}

/**
 * Descarta o cache local do access token desta máquina. `oauth-setup.ts` chama
 * depois de trocar a conta. Mesmo sem isto o cache de outra credencial é
 * ignorado pela impressão digital; é a limpeza explícita, não a garantia.
 */
export function invalidateGoogleTokenCache(): void {
  rmSync(tokenCachePath(), { force: true });
}

/** Access token que ainda estava dentro do arquivo compartilhado (formato antigo). */
function legacyAccessToken(creds: GoogleCredentials, now: number): string | null {
  if (typeof creds.access_token !== "string" || !creds.access_token) return null;
  if (typeof creds.expiry_ms !== "number" || now > creds.expiry_ms - EXPIRY_MARGIN_MS) return null;
  return creds.access_token;
}

/**
 * Renova o access token no Google e o grava no cache LOCAL. O arquivo
 * compartilhado só é reescrito se o Google devolver um refresh token NOVO (esse
 * tem de ser compartilhado). Nesse caso `access_token`/`expiry_ms` antigos
 * ficam intocados: máquina com código velho lê o vencimento antigo, renova por
 * conta própria e segue funcionando (sem `expiry_ms` ela compararia com NaN e
 * devolveria `undefined`).
 */
async function refreshAccessToken(
  creds: GoogleCredentials,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<{ creds: GoogleCredentials; access_token: string }> {
  const res = await fetchImpl(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: creds.client_id,
      client_secret: creds.client_secret,
      refresh_token: creds.refresh_token,
      grant_type: "refresh_token",
    }),
    signal,
  });

  if (!res.ok) {
    const body = await res.text();
    throw new GoogleAuthError(`Token refresh falhou (${res.status}): ${body}`);
  }

  const data = (await res.json()) as { access_token: string; expires_in: number; refresh_token?: string };
  let current = creds;
  let cacheFingerprint = credentialsFingerprint(creds);
  let skipCache = false;
  if (data.refresh_token && data.refresh_token !== creds.refresh_token) {
    // Relê antes de gravar: nunca regravar por cima de uma versão mais nova.
    // Falha na releitura: segue com as `creds` em memória; o refresh token
    // novo nunca se perde por isso.
    let base = creds;
    let swapped = false;
    try {
      const fresh = loadCredentials();
      if (fresh.client_id !== creds.client_id || fresh.refresh_token !== creds.refresh_token) swapped = true;
      else base = fresh;
    } catch {
      base = creds;
    }
    if (swapped) {
      // `oauth-setup.ts` trocou a conta no meio da renovação: o refresh token
      // novo é da conta antiga. Não grava nada no compartilhado nem no cache.
      console.error("[google-auth] aviso: as credenciais mudaram durante a renovação (conta trocada); nada gravado (#16190).");
      skipCache = true;
    } else {
      const next = { ...base, refresh_token: data.refresh_token, refresh_obtained_ms: Date.now() };
      try {
        saveCredentials(next);
        current = next;
        cacheFingerprint = credentialsFingerprint(next);
      } catch (e) {
        // O arquivo compartilhado segue com o refresh token antigo: o cache
        // fica com a impressão dele, senão a próxima leitura o descartaria.
        console.error(`[google-auth] aviso: refresh token novo não gravado em ${credentialsPath()} (${(e as Error).message}); segue com o access token (#16190).`);
      }
    }
  }
  if (!skipCache) {
    writeTokenCache({
      v: 1,
      fingerprint: cacheFingerprint,
      access_token: data.access_token,
      expiry_ms: Date.now() + data.expires_in * 1000,
    });
  }
  return { creds: current, access_token: data.access_token };
}

/**
 * Retorna um access_token válido, renovando automaticamente se necessário.
 * Ordem: cache local (#16190), depois o access token que ainda estiver no
 * arquivo compartilhado (formato antigo), depois renovação.
 * Chame antes de cada requisição à API.
 *
 * #5980: `signal` opcional é repassado ao fetch de refresh do token OAuth —
 * sem ele, um hang no endpoint do Google não é limitado pelo timeout que o
 * caller (ex: `fetchWithRetry`) configurou para o fetch de dados em si.
 */
export async function getAccessToken(signal?: AbortSignal): Promise<string> {
  const creds = loadCredentials();
  const now = Date.now();
  const cached = readTokenCache(credentialsFingerprint(creds), now);
  if (cached) return cached.access_token;
  const legacy = legacyAccessToken(creds, now);
  if (legacy) return legacy;
  return (await refreshAccessToken(creds, fetch, signal)).access_token;
}

// ── #1973: health-check proativo do token OAuth ──────────────────────────────
// O mesmo refresh token cobre Drive + Gmail (inbox-drain) + upload de imagens
// sociais. Quando expira (silenciosamente), 3 sistemas caem juntos e submissões
// do editor podem se perder. Checagem antecipada no Stage 0 + banner único.

// #10785: o status `expiring_soon` (idade do refresh perto dos 7 dias do
// modo Testing) saiu com a publicação do app em produção. O alarme que
// continua valendo é o refresh falhando (`invalid_grant`: revogado/inválido).
export type TokenHealthStatus =
  | "valid"
  | "invalid_grant" // refresh falhou: expirado ou revogado
  | "no_credentials"
  | "error";

export interface TokenHealth {
  ok: boolean; // true só em "valid"
  status: TokenHealthStatus;
  detail: string;
  /** Idade do refresh token em dias (se `refresh_obtained_ms` presente). */
  refreshAgeDays?: number;
}

/**
 * Pure (#1973, #2318): classifica a mensagem de erro de um refresh falho.
 * `invalid_grant` (expirado/revogado) é o caso que pede re-auth; o resto é
 * erro transiente/outro.
 *
 * Cobre o legado (`invalid_grant`, `Invalid Credentials`) E o 401 moderno do
 * Google (`UNAUTHENTICATED`, `token has been expired or revoked`, `unauthorized`,
 * `invalid_token`) — alinhado com inbox-drain.ts::isAuthExpiredError (#1973).
 * Sem esta amplitude, um token morto que surge como 401 UNAUTHENTICATED resultaria
 * em warnings por arquivo em vez do alerta único consolidado.
 */
export function classifyRefreshError(msg: string): "invalid_grant" | "error" {
  return /invalid_grant|token has been expired or revoked|invalid[_ ]?(authentication )?credentials|unauthenticated|unauthorized|invalid_token/i.test(msg)
    ? "invalid_grant"
    : "error";
}

/** Idade do refresh token em dias, só informativa (#10785). */
export function refreshAgeDays(obtainedMs: number | undefined, now: number): number | undefined {
  return obtainedMs ? (now - obtainedMs) / 86_400_000 : undefined;
}

/**
 * Pure (#1973): banner consolidado pro Stage 0 — UM aviso claro em vez de 3
 * falhas espalhadas (Drive + inbox-drain + imagens sociais).
 */
export function renderTokenHealthBanner(health: TokenHealth): string {
  if (health.status === "valid") return "";
  const head = `🔐 OAuth Google ${health.status === "no_credentials" ? "AUSENTE" : "EXPIRADO/INVÁLIDO"} — ${health.detail}.`;
  return [
    head,
    "Afeta de uma vez: Drive sync · inbox-drain (submissões do editor) · upload de imagens sociais.",
    "Ação: npx tsx scripts/oauth-setup.ts  (re-autentica em ~1min; rode /diaria-inbox depois pra recuperar submissões).",
  ].join("\n");
}

/**
 * #1973: checa proativamente a saúde do token OAuth. O refresh é o teste
 * DEFINITIVO de validade (invalid_grant = expirado/revogado). A idade do
 * refresh token vai no resultado só como informação (#10785). Side-effect
 * benéfico: um refresh bem-sucedido renova o access_token do cache local (#16190).
 */
export async function checkTokenHealth(fetchImpl: typeof fetch = fetch): Promise<TokenHealth> {
  if (!existsSync(credentialsPath())) {
    return { ok: false, status: "no_credentials", detail: `credenciais ausentes em ${credentialsPath()}` };
  }
  let creds: GoogleCredentials;
  try {
    creds = loadCredentials();
  } catch (e) {
    return { ok: false, status: "error", detail: String((e as Error).message) };
  }
  const ageDays = refreshAgeDays(creds.refresh_obtained_ms, Date.now());
  try {
    await refreshAccessToken(creds, fetchImpl);
  } catch (e) {
    const msg = String((e as Error).message);
    const status = classifyRefreshError(msg);
    return {
      ok: false,
      status,
      detail: status === "invalid_grant" ? "token expirado ou revogado (invalid_grant)" : msg,
      refreshAgeDays: ageDays,
    };
  }
  return { ok: true, status: "valid", detail: "refresh ok", refreshAgeDays: ageDays };
}

// Força refresh bypassando o check de expiry — usado quando o Google
// rejeita (401) um token que julgávamos válido (clock skew, revogação
// server-side, edge case da lib).
async function forceRefreshAccessToken(signal?: AbortSignal): Promise<string> {
  return (await refreshAccessToken(loadCredentials(), fetch, signal)).access_token;
}

async function authedFetch(
  url: string,
  options: RequestInit,
  token: string
): Promise<Response> {
  return fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(options.headers ?? {}),
    },
  });
}

/**
 * Helper para requests autenticados às APIs do Google.
 * Inclui o Authorization header automaticamente. Em caso de 401,
 * força um refresh do token e retenta a request exatamente 1x.
 *
 * #5980: quando `options.signal` está presente (ex: caller usando
 * `fetchWithRetry`), ele é repassado às chamadas de obtenção/refresh de
 * token OAuth (`getAccessToken`/`forceRefreshAccessToken`) — sem isso, um
 * hang no endpoint de token do Google não era coberto pelo timeout do
 * caller, só o fetch de dados em si (já recebia `signal` via `...options`).
 */
export async function gFetch(
  url: string,
  options: RequestInit = {}
): Promise<Response> {
  const signal = options.signal ?? undefined;
  const token = await getAccessToken(signal);
  const res = await authedFetch(url, options, token);
  if (res.status !== 401) return res;

  // Drena o body pra liberar a conexão antes de retentar.
  try {
    await res.arrayBuffer();
  } catch {
    // ignore
  }

  const refreshed = await forceRefreshAccessToken(signal);
  return authedFetch(url, options, refreshed);
}
