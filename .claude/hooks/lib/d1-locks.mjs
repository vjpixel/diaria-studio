// .claude/hooks/lib/d1-locks.mjs (#12842) — lado HOOK dos locks em D1.
//
// Espelho mínimo de `scripts/lib/d1-locks.ts` (fonte do desenho, da conclusão
// sobre a consistência do D1 e das operações completas). Hooks rodam em `node`
// puro, sem `tsx`, então não importam o `.ts`; aqui fica só o que os dois
// hooks de merge precisam:
//   - ler quem segura um lock (`block-gh-pr-merge-subagent.mjs`, merge lock);
//   - ler/gravar a marca de consumo único de uma concessão de merge
//     (`block-gh-pr-merge-subagent.mjs` lê, `consume-merge-grant-on-merge.mjs`
//     grava).
// O SQL é o MESMO texto do `.ts` — paridade travada por
// `test/d1-locks-hook-12842.test.ts` ("paridade TS × hook").
//
// Fail-open de propósito: credencial ausente, banco não provisionado, rede ou
// timeout devolvem `{ ok: false }` / cliente `null`, e o hook segue com o
// lock local de `data/sessions/` (o comportamento de antes). Nunca bloqueia
// merge por o D1 não responder — mas nunca em silêncio: a falha vem com
// `permanent` (4xx, tabela ausente, réplica = erro de configuração) e o hook
// a mostra ao usuário (`systemMessage`) além do run-log.
//
// #14977: erro PERMANENTE (e D1 configurado mas indisponível) também abre a
// issue de alarme da máquina, como `reportD1Failure`/`reportD1Unavailable` do
// `.ts` (#14953, #14983): `d1HookPermanentAlarm` dispara
// `scripts/lib/d1-locks-alarm.ts` como CLI num processo destacado.
import { spawn } from "node:child_process";
import { appendFileSync, closeSync, existsSync, openSync, readFileSync, statSync, writeSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";

export const NOW_MS_SQL = "CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)";

function nowParam(n) {
  return `(CASE WHEN ?${n} = '' THEN ${NOW_MS_SQL} ELSE CAST(?${n} AS INTEGER) END)`;
}

export const ACQUIRE_SQL =
  "INSERT INTO locks (name, holder, acquired_at, expires_at, meta) " +
  `VALUES (?1, ?2, ${nowParam(3)}, ${nowParam(3)} + CAST(?4 AS INTEGER), NULLIF(?5, '')) ` +
  "ON CONFLICT(name) DO UPDATE SET " +
  "holder = excluded.holder, " +
  "acquired_at = CASE WHEN locks.holder = excluded.holder AND locks.expires_at > excluded.acquired_at " +
  "THEN locks.acquired_at ELSE excluded.acquired_at END, " +
  "expires_at = excluded.expires_at, meta = excluded.meta " +
  "WHERE locks.expires_at <= excluded.acquired_at " +
  "OR (?6 = '1' AND locks.holder = excluded.holder) " +
  "OR ?7 = '1' " +
  "RETURNING holder, acquired_at, expires_at";

export const READ_SQL = `SELECT holder, acquired_at, expires_at, ${nowParam(2)} AS now_ms FROM locks WHERE name = ?1`;

/** Leitura com `meta` (concessão de merge no D1, #13242). Mesmo texto do `.ts`. */
export const READ_META_SQL =
  `SELECT holder, acquired_at, expires_at, meta, ${nowParam(2)} AS now_ms FROM locks WHERE name = ?1`;

/** Timeout por chamada nos hooks (o guard de merge inteiro tem 10 s no settings; o de consumo é async e não tem teto, #17142). */
export const D1_HOOK_TIMEOUT_MS = 3_000;
export const MERGE_GRANT_CONSUMED_D1_TTL_MS = 24 * 60 * 60 * 1000;

export function mergeLockD1Name(repo) {
  return `merge-lock:${String(repo).toLowerCase()}`;
}

export function mergeGrantConsumedD1Name(grant) {
  return `merge-grant-consumed:${grant.grantedBy}|${grant.grantedTo}|${grant.grantedAt}`;
}

const DEFAULT_GRANT_REPO = "vjpixel/diaria-studio";

/**
 * #13242: concessão de merge no D1, uma linha por (repo, beneficiária). A
 * `holder` é a coordenadora concedente; `meta` é o `merge_grant` inteiro
 * (JSON). Existe porque o arquivo da concedente só chega à máquina da
 * beneficiária pelo sync do Drive, mais lento que o TTL de 10 min.
 */
export function mergeGrantD1Name(grantedTo, repo = DEFAULT_GRANT_REPO) {
  return `merge-grant:${String(repo).toLowerCase()}|${grantedTo}`;
}

/**
 * Concessão lida de uma linha `merge-grant:` do D1 (#13242), ou `null` quando
 * a linha não descreve uma concessão válida PARA `sessionId` NESTE `repo`.
 * Pura. Só confere a forma e a identidade; TTL, consumo e "a concedente é
 * coordenadora ativa" ficam com quem chama (mesmas regras do arquivo).
 *   - `meta` precisa ser o JSON de uma concessão com os 3 campos de identidade;
 *   - `grantedTo === sessionId` e `grantedBy === holder` (a linha não pode
 *     dizer uma concedente e o JSON outra);
 *   - auto-concessão (`grantedBy === grantedTo`) nunca vale;
 *   - o repo do JSON (ausente = diaria-studio) bate com o `repo` pedido.
 */
export function grantFromD1Row(row, sessionId, repo = DEFAULT_GRANT_REPO) {
  if (!row || typeof row.holder !== "string" || typeof row.meta !== "string") return null;
  if (typeof sessionId !== "string" || sessionId === "") return null;
  let g;
  try {
    g = JSON.parse(row.meta);
  } catch {
    return null;
  }
  if (!g || typeof g !== "object") return null;
  if (typeof g.grantedBy !== "string" || typeof g.grantedTo !== "string" || typeof g.grantedAt !== "string") return null;
  if (g.grantedTo !== sessionId || g.grantedBy !== row.holder || g.grantedBy === g.grantedTo) return null;
  const grantRepo = g.repo === undefined ? DEFAULT_GRANT_REPO : String(g.repo).toLowerCase();
  if (grantRepo !== String(repo).toLowerCase()) return null;
  const grant = { grantedTo: g.grantedTo, grantedBy: g.grantedBy, grantedAt: g.grantedAt };
  if (Number.isSafeInteger(g.pr)) grant.pr = g.pr;
  if (g.repo !== undefined) grant.repo = g.repo;
  return grant;
}

/**
 * Concessão viva no D1 para `sessionId` em `repo` (#13242):
 * `{ ok: true, value: grant | null }`; falha = `{ ok: false, error, permanent }`.
 * Linha vencida (relógio do D1) volta `null`.
 */
export async function d1ReadMergeGrant(client, sessionId, repo = DEFAULT_GRANT_REPO) {
  try {
    const { results } = await client.query(READ_META_SQL, [mergeGrantD1Name(sessionId, repo), ""]);
    const row = results[0];
    if (!row) return { ok: true, value: null };
    const expiresAt = Number(row.expires_at);
    const nowMs = Number(row.now_ms);
    if (Number.isFinite(expiresAt) && Number.isFinite(nowMs) && expiresAt <= nowMs) return { ok: true, value: null };
    return { ok: true, value: grantFromD1Row(row, sessionId, repo) };
  } catch (e) {
    return failure(e);
  }
}

/**
 * #13577: presença da coordenadora no D1, uma linha por sessão. `holder` = a
 * própria coordenadora; `meta` = `{ sessionId, kind, machineTag }`. Gravada
 * pelo `register` e renovada a cada `grant-merge` (`scripts/lib/session-registry.ts`),
 * apagada pelo `end`. Existe porque a concessão do D1 (#13242) ainda exigia
 * o registro da concedente em `data/sessions/`, que chega à máquina da
 * beneficiária pelo mesmo sync do Drive que a concessão contorna.
 */
export function coordinatorPresenceD1Name(sessionId) {
  return `coordinator:${sessionId}`;
}

/**
 * Presença lida de uma linha `coordinator:` (#13577), ou `null` quando a linha
 * não descreve a presença de `sessionId`. Pura. `holder` e `meta.sessionId`
 * precisam ser a própria sessão, e `kind` uma string. Se o `kind` tem
 * autoridade de merge, decide quem chama.
 */
export function presenceFromD1Row(row, sessionId) {
  if (!row || typeof row.holder !== "string" || typeof row.meta !== "string") return null;
  if (typeof sessionId !== "string" || sessionId === "" || row.holder !== sessionId) return null;
  let p;
  try {
    p = JSON.parse(row.meta);
  } catch {
    return null;
  }
  if (!p || typeof p !== "object" || p.sessionId !== sessionId || typeof p.kind !== "string") return null;
  const presence = { sessionId, kind: p.kind };
  if (typeof p.machineTag === "string") presence.machineTag = p.machineTag;
  return presence;
}

/**
 * Presença viva no D1 da coordenadora `sessionId` (#13577):
 * `{ ok: true, value: presence | null }`; falha = `{ ok: false, error, permanent }`.
 * Linha vencida (relógio do D1) volta `null`.
 */
export async function d1ReadCoordinatorPresence(client, sessionId) {
  try {
    const { results } = await client.query(READ_META_SQL, [coordinatorPresenceD1Name(sessionId), ""]);
    const row = results[0];
    if (!row) return { ok: true, value: null };
    const expiresAt = Number(row.expires_at);
    const nowMs = Number(row.now_ms);
    if (Number.isFinite(expiresAt) && Number.isFinite(nowMs) && expiresAt <= nowMs) return { ok: true, value: null };
    return { ok: true, value: presenceFromD1Row(row, sessionId) };
  } catch (e) {
    return failure(e);
  }
}

/**
 * Guard de merge, para UM repo: soma ao holder do ARQUIVO desse repo
 * (`localHolder`: sessão, `null` = livre, `undefined` = leitura
 * indeterminada) o que o D1 respondeu para o MESMO repo (`d1Holders`: `[]`
 * se a leitura falhou, `[holder|null]` se respondeu). O chamador combina
 * por repo ANTES de colapsar os repos com `combineMergeLockHolders` — somar
 * o D1 ao resultado já colapsado deixaria o lock do 1º repo cobrir o 2º
 * (#12842 review P1-b). Regras:
 *   - holder VIVO de outra sessão no D1 vence sempre: é o lock que o arquivo
 *     desta máquina não enxerga (outra máquina, sync atrasado);
 *   - D1 diz que é da própria chamadora: vale o D1, que é a autoridade
 *     quando responde (o arquivo que diz outra sessão é sync defasado ou
 *     hold de fallback — `acquireMergeLockShared` o regrava);
 *   - D1 livre (`null`) NUNCA apaga o que o arquivo diz: a chamadora pode
 *     ter tomado o lock no fallback, com o D1 fora do ar, e um "livre" do D1
 *     não pode transformar esse hold legítimo em "sem lock" (nem liberar um
 *     lock alheio que só o arquivo conhece).
 */
export function combineWithD1LockHolders(localHolder, d1Holders, callerSessionId) {
  const d1Other = d1Holders.find((h) => typeof h === "string" && h !== callerSessionId);
  if (d1Other !== undefined) return d1Other;
  if (d1Holders.some((h) => h === callerSessionId)) return callerSessionId;
  return localHolder;
}

/** `true` = erro que não se resolve sozinho (mesma regra de `isPermanentD1Error` no `.ts`). */
export function isPermanentD1Error(e) {
  const msg = e instanceof Error ? e.message : String(e);
  if (/no such table|served_by_primary|envelope inválido/i.test(msg)) return true;
  const status = typeof e?.status === "number" ? e.status : undefined;
  return status !== undefined && status !== 429 && status >= 400 && status < 500;
}

function httpError(message, status) {
  return Object.assign(new Error(message), { status });
}

/** Lê só as chaves pedidas de um `.env` (KEY=VALUE, aspas simples/duplas opcionais). */
export function readEnvKeys(envFile, keys) {
  const out = {};
  let text;
  try {
    if (!existsSync(envFile)) return out;
    text = readFileSync(envFile, "utf8");
  } catch {
    return out;
  }
  for (const raw of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(raw);
    if (!m || !keys.includes(m[1])) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, "");
    out[m[1]] = v;
  }
  return out;
}

const ENV_KEYS = ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_D1_TOKEN", "CLOUDFLARE_API_TOKEN", "DIARIA_D1_LOCKS"];

/**
 * Base da API sobrescrita SÓ para loopback (teste e2e do hook com um D1 falso
 * em 127.0.0.1). Qualquer outro host é ignorado: a variável nunca desvia o
 * token para fora da Cloudflare.
 */
export function loopbackApiBase(env = process.env) {
  const v = String(env.DIARIA_D1_API_BASE ?? "").trim();
  return /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(v) ? v : null;
}

/**
 * Cliente D1 para o hook a partir do checkout `repoRoot`. `{ client: null,
 * reason }`: `reason` vazio = desligado/não provisionado (silencioso);
 * preenchido = configuração quebrada (o hook avisa e registra no run-log).
 * Mesma resolução de `resolveD1LocksSettings` (scripts/lib/d1-locks.ts); o
 * ambiente do processo vence o `.env`.
 */
export function d1LocksClientForHook(repoRoot, env = process.env, fetchFn = undefined) {
  const apiBase = loopbackApiBase(env);
  if (env.NODE_TEST_CONTEXT && fetchFn === undefined && apiBase === null) return { client: null, reason: "" };
  let cfg = null;
  let cfgError = "";
  try {
    const p = join(repoRoot, "platform.config.json");
    if (existsSync(p)) cfg = JSON.parse(readFileSync(p, "utf8"));
  } catch (e) {
    // Config ilegível desliga o D1 — nunca em silêncio.
    cfgError = `platform.config.json ilegível (${errMsg(e)})`;
    cfg = null;
  }
  if (cfgError) return { client: null, reason: cfgError };
  const fileEnv = readEnvKeys(join(repoRoot, ".env"), ENV_KEYS);
  const get = (k) => String(env[k] ?? fileEnv[k] ?? "").trim();
  const optOut = get("DIARIA_D1_LOCKS").toLowerCase();
  if (optOut === "0" || optOut === "off" || optOut === "false") return { client: null, reason: "" };
  const section = cfg?.d1_locks;
  if (!section || section.enabled === false) return { client: null, reason: "" };
  const databaseId = typeof section.database_id === "string" ? section.database_id.trim() : "";
  if (!databaseId) return { client: null, reason: "" };
  const accountId = get("CLOUDFLARE_ACCOUNT_ID");
  const token = get("CLOUDFLARE_D1_TOKEN") || get("CLOUDFLARE_API_TOKEN");
  if (!accountId || !token) return { client: null, reason: "credenciais Cloudflare ausentes" };
  return {
    client: createD1RestClient({ accountId, token, databaseId, fetchFn, ...(apiBase ? { apiBase } : {}) }),
    reason: "",
  };
}

export function createD1RestClient({
  accountId,
  token,
  databaseId,
  fetchFn,
  timeoutMs = D1_HOOK_TIMEOUT_MS,
  apiBase = "https://api.cloudflare.com",
}) {
  const doFetch = fetchFn ?? ((url, init) => fetch(url, init));
  const url =
    `${apiBase}/client/v4/accounts/` +
    `${encodeURIComponent(accountId)}/d1/database/${encodeURIComponent(databaseId)}/query`;
  return {
    async query(sql, params) {
      const res = await doFetch(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ sql, params }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        throw httpError(`D1 query: HTTP ${res.status} com corpo não-JSON`, res.status);
      }
      if (!res.ok || json?.success === false) {
        const msgs = (json?.errors ?? []).map((e) => `${e.code ?? "?"}: ${e.message ?? ""}`).join("; ");
        throw httpError(`D1 query: HTTP ${res.status} — ${msgs}`, res.status);
      }
      const first = Array.isArray(json.result) ? json.result[0] : undefined;
      if (!first || first.success === false || !Array.isArray(first.results)) throw new Error("D1 query: envelope inválido");
      if (first.meta?.served_by_primary === false) throw new Error("D1 respondeu de uma réplica (served_by_primary=false)");
      return { results: first.results };
    },
  };
}

function errMsg(e) {
  return e instanceof Error ? e.message : String(e);
}

function failure(e) {
  return { ok: false, error: errMsg(e), permanent: isPermanentD1Error(e) };
}

/** Quem segura `name` agora: `{ ok: true, value: string | null }`; falha = `{ ok: false, error, permanent }`. */
export async function d1ReadLockHolder(client, name) {
  try {
    const { results } = await client.query(READ_SQL, [name, ""]);
    const row = results[0];
    if (!row || typeof row.holder !== "string") return { ok: true, value: null };
    const expiresAt = Number(row.expires_at);
    const nowMs = Number(row.now_ms);
    if (Number.isFinite(expiresAt) && Number.isFinite(nowMs) && expiresAt <= nowMs) return { ok: true, value: null };
    return { ok: true, value: row.holder };
  } catch (e) {
    return failure(e);
  }
}

/**
 * Marca de uso único: grava `name` se ainda não existir (ou se venceu).
 * `{ ok: true, value: "claimed" | "already" }` (`"already"` = consumo duplo,
 * o chamador alarma); falha = `{ ok: false, error, permanent }`.
 */
export async function d1ClaimOnce(client, name, holder, ttlMs) {
  try {
    const { results } = await client.query(ACQUIRE_SQL, [name, holder, "", String(ttlMs), "", "0", "0"]);
    return { ok: true, value: results[0]?.holder === holder ? "claimed" : "already" };
  } catch (e) {
    return failure(e);
  }
}

// ─── alarme de erro permanente (#14977) ──────────────────────────────────────
// Espelho de `scripts/lib/d1-locks-alarm.ts` (#14953). Paridade das três
// constantes travada por `test/d1-locks-hook-alarm-14977.test.ts`.

/** Mesmo valor de `D1_CLIENT_UNAVAILABLE_WHAT` (scripts/lib/d1-locks.ts, #14983). */
export const D1_CLIENT_UNAVAILABLE_WHAT = "d1-locks-client (D1 configurado mas indisponível)";
/** Mesmo valor de `D1_LOCKS_ALARM_THROTTLE_MS`: uma tentativa por máquina por hora. */
export const D1_LOCKS_ALARM_THROTTLE_MS = 60 * 60 * 1000;
/** Script que abre/reusa/reabre a issue de alarme (relativo ao checkout). */
export const D1_LOCKS_ALARM_SCRIPT = join("scripts", "lib", "d1-locks-alarm.ts");

/** Mesmo `fingerprint` de `buildD1LocksPermanentFinding` — chave do carimbo de throttle. */
export function d1LocksAlarmFingerprint(host) {
  const h = String(host ?? "").trim() || "desconhecida";
  return `host:${h.toLowerCase()}`;
}

/** Mesmo caminho de `d1LocksAlarmStampPath`. */
export function d1LocksAlarmStampPathForHook(repoRoot) {
  return join(repoRoot, "data", ".d1-locks-alarm.json");
}

/** O carimbo diz que esta máquina já tentou o alarme há menos de 1h? Nunca lança. */
export function d1LocksAlarmThrottled(repoRoot, host, now = Date.now()) {
  try {
    const p = d1LocksAlarmStampPathForHook(repoRoot);
    if (!existsSync(p)) return false;
    const stamp = JSON.parse(readFileSync(p, "utf8"));
    if (!stamp || typeof stamp !== "object" || Array.isArray(stamp)) return false;
    const last = Date.parse(stamp[d1LocksAlarmFingerprint(host)] ?? "");
    return Number.isFinite(last) && now - last >= 0 && now - last < D1_LOCKS_ALARM_THROTTLE_MS;
  } catch {
    // Carimbo ilegível = sem throttle (o `.ts` decide de novo no filho).
    return false;
  }
}

/**
 * Rastro do filho destacado (#15011): stdout/stderr do CLI do alarme vão para
 * este arquivo, precedidos de uma linha do próprio hook antes do spawn. Sem
 * ele, um filho que morre antes de gravar o carimbo e o run-log (tsx ausente,
 * exceção no import, processo morto junto com o hook) não deixa nada, e o
 * run-log do hook diz só `spawned`. Leitura: `hook spawn` sem `child … start`
 * = o filho morreu antes de carregar; `start` sem `done` = morreu no meio. O
 * stderr dele fica logo abaixo. A linha `hook spawned pid=H child=C` liga o
 * hook ao pid do filho (`child pid=C …`) quando dois hooks da mesma máquina
 * escrevem intercalado.
 *
 * Um arquivo por máquina (P3 do review da #15023): `data/` sincroniza entre as
 * máquinas, e duas que alarmem na mesma janela disputariam o mesmo arquivo.
 */
/** Acima disso o arquivo recomeça (o alarme roda no máximo 1x/h por máquina). */
export const D1_LOCKS_ALARM_CHILD_LOG_MAX_BYTES = 256 * 1024;

/** Segmento do nome do arquivo a partir do hostname: minúsculo, só `[a-z0-9._-]`. */
export function d1LocksAlarmChildLogHost(host) {
  const h = String(host ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "");
  return h || "desconhecida";
}

/** `data/.d1-locks-alarm-child.<host>.log`. Mesmo valor de `d1LocksAlarmChildLogPath` do `.ts`. */
export function d1LocksAlarmChildLogPath(repoRoot, host = hostname()) {
  return join(repoRoot, "data", `.d1-locks-alarm-child.${d1LocksAlarmChildLogHost(host)}.log`);
}

/** Abre o log do filho para append (recomeça acima do teto). `null` sem `data/`. Nunca lança. */
function openAlarmChildLog(repoRoot, host) {
  try {
    const path = d1LocksAlarmChildLogPath(repoRoot, host);
    // Sem `data/` (worktree sem a junction) não cria diretório: segue sem rastro em arquivo.
    if (!existsSync(dirname(path))) return null;
    let flags = "a";
    try {
      if (statSync(path).size > D1_LOCKS_ALARM_CHILD_LOG_MAX_BYTES) flags = "w";
    } catch {
      // Arquivo ainda não existe: "a" cria.
    }
    return { path, fd: openSync(path, flags) };
  } catch {
    return null;
  }
}

function logLine(log, text) {
  if (!log) return;
  try {
    writeSync(log.fd, `${new Date().toISOString()} ${text.replace(/[\r\n]+/g, " ")}\n`);
  } catch {
    // Rastro é melhor-esforço; nunca derruba o hook.
  }
}

/**
 * Alarme da máquina para erro PERMANENTE do D1 visto por um hook (#14977).
 * Hooks rodam em `node` puro e não podem esperar o `gh`: dispara
 * `scripts/lib/d1-locks-alarm.ts` como CLI (`node --import tsx`, sem shell,
 * destacado, sem console) e volta na hora. O filho escreve o carimbo e o
 * run-log (`d1_locks_permanent_alarm`); aqui só se pula o spawn quando o
 * carimbo já diz que o alarme foi tentado há menos de 1h.
 *
 * #15011: antes do spawn o hook grava uma linha em
 * `data/.d1-locks-alarm-child.<host>.log` e entrega esse arquivo como stdout/stderr
 * do filho, que registra `start`/`done` ali; depois do spawn grava o pid do
 * filho (`hook spawned`). O caminho e o pid voltam no
 * resultado (o chamador os leva ao run-log). O carimbo de throttle continua
 * só no filho: gravado aqui, o próprio filho se veria "throttled" e não
 * abriria a issue.
 *
 * Devolve `{ status: "spawned" | "throttled" | "skipped" | "failed", reason?, pid?, log? }`.
 * Nunca lança. Sob `node --test` sem `spawnFn` injetado não dispara nada
 * (`skipped`/`test-context`): teste nunca abre issue de verdade.
 */
export function d1HookPermanentAlarm(repoRoot, what, error, opts = {}) {
  let log = null;
  try {
    const env = opts.env ?? process.env;
    if (!opts.spawnFn && env.NODE_TEST_CONTEXT) return { status: "skipped", reason: "test-context" };
    if (typeof repoRoot !== "string" || repoRoot === "") return { status: "skipped", reason: "no-repo-root" };
    const script = join(repoRoot, D1_LOCKS_ALARM_SCRIPT);
    if (!existsSync(script)) return { status: "skipped", reason: "script-ausente" };
    const host = opts.host ?? hostname();
    if (d1LocksAlarmThrottled(repoRoot, host, opts.now ?? Date.now())) return { status: "throttled" };
    const spawnFn = opts.spawnFn ?? spawn;
    log = openAlarmChildLog(repoRoot, host);
    logLine(log, `hook spawn pid=${process.pid} host=${host} what=${what} error=${String(error ?? "")}`);
    const child = spawnFn(
      process.execPath,
      ["--import", "tsx", script, `--repo-root=${repoRoot}`, `--what=${what}`, `--error=${String(error ?? "")}`],
      { cwd: repoRoot, detached: true, stdio: log ? ["ignore", log.fd, log.fd] : "ignore", windowsHide: true, env },
    );
    // Sem listener, um `error` assíncrono do spawn (ENOENT) derrubaria o hook.
    // Chega depois do `closeSync` abaixo: reabre o arquivo por append.
    const logPath = log?.path;
    child?.on?.("error", (e) => {
      if (!logPath) return;
      try {
        appendFileSync(logPath, `${new Date().toISOString()} hook spawn-error ${errMsg(e)}\n`);
      } catch {
        // melhor-esforço
      }
    });
    child?.unref?.();
    // Liga a linha do hook (pid do HOOK) às do filho (pid do FILHO): com dois
    // hooks na mesma janela, as linhas saem intercaladas (P3 do review da #15023).
    logLine(log, `hook spawned pid=${process.pid} child=${Number.isInteger(child?.pid) ? child.pid : "-"}`);
    const out = { status: "spawned" };
    if (Number.isInteger(child?.pid)) out.pid = child.pid;
    if (log) out.log = log.path;
    return out;
  } catch (e) {
    logLine(log, `hook spawn-failed ${errMsg(e)}`);
    return { status: "failed", reason: errMsg(e) };
  } finally {
    // O filho herdou o próprio handle; o do hook fecha aqui.
    if (log) {
      try {
        closeSync(log.fd);
      } catch {
        // já fechado
      }
    }
  }
}

/** Texto do aviso de falha do D1 mostrado ao usuário pelos hooks. */
export function d1HookFailureNotice(what, error, permanent) {
  return permanent
    ? `d1-locks (#12842): ERRO PERMANENTE do D1 em ${what} (${error}) — credencial, banco ou tabela com problema; ` +
        "valeu só o lock LOCAL, que NÃO exclui entre máquinas. Corrija: npx tsx scripts/d1-locks-setup.ts --check"
    : `d1-locks (#12842): D1 sem resposta em ${what} (${error}) — valeu só o lock LOCAL de data/sessions/, ` +
        "que NÃO exclui entre máquinas (#6182). Confira se outra máquina está mergeando.";
}
