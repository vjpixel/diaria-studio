export const NOW_MS_SQL: string;
export const ACQUIRE_SQL: string;
export const READ_SQL: string;
export const D1_HOOK_TIMEOUT_MS: number;
export const MERGE_GRANT_CONSUMED_D1_TTL_MS: number;

export interface HookD1Client {
  query(sql: string, params: string[]): Promise<{ results: Record<string, unknown>[] }>;
}

export type HookD1Result<T> = { ok: true; value: T } | { ok: false; error: string; permanent: boolean };
export function isPermanentD1Error(e: unknown): boolean;
export function d1HookFailureNotice(what: string, error: string, permanent: boolean): string;

// #14977: alarme da máquina para erro permanente (espelho de scripts/lib/d1-locks-alarm.ts).
export const D1_CLIENT_UNAVAILABLE_WHAT: string;
export const D1_LOCKS_ALARM_THROTTLE_MS: number;
export const D1_LOCKS_ALARM_SCRIPT: string;
export function d1LocksAlarmFingerprint(host: string): string;
export function d1LocksAlarmStampPathForHook(repoRoot: string): string;
export function d1LocksAlarmThrottled(repoRoot: string, host: string, now?: number): boolean;
// #15011: rastro do filho destacado (stdout/stderr + linhas do hook).
export const D1_LOCKS_ALARM_CHILD_LOG_MAX_BYTES: number;
/** Segmento do hostname no nome do log por máquina. */
export function d1LocksAlarmChildLogHost(host: string | null | undefined): string;
/** `data/.d1-locks-alarm-child.<host>.log`; `host` default = `os.hostname()`. */
export function d1LocksAlarmChildLogPath(repoRoot: string, host?: string): string;
export interface D1HookAlarmOutcome {
  status: "spawned" | "throttled" | "skipped" | "failed";
  reason?: string;
  /** pid do filho destacado (#15011), quando o spawn o devolveu. */
  pid?: number;
  /** Arquivo com stdout/stderr do filho (#15011); ausente sem `data/`. */
  log?: string;
}
export function d1HookPermanentAlarm(
  repoRoot: string,
  what: string,
  error: string,
  opts?: {
    env?: Record<string, string | undefined>;
    host?: string;
    now?: number;
    spawnFn?: (cmd: string, args: string[], opts: Record<string, unknown>) => unknown;
  },
): D1HookAlarmOutcome;

export function mergeLockD1Name(repo: string): string;
export function mergeGrantConsumedD1Name(grant: { grantedBy: string; grantedTo: string; grantedAt: string }): string;
export function combineWithD1LockHolders<T extends string | null | undefined>(
  localHolder: T,
  d1Holders: Array<string | null>,
  callerSessionId: string,
): T | string;
export function readEnvKeys(envFile: string, keys: string[]): Record<string, string>;
export function d1LocksClientForHook(
  repoRoot: string,
  env?: Record<string, string | undefined>,
  fetchFn?: (url: string, init?: RequestInit) => Promise<Response>,
): { client: HookD1Client | null; reason: string };
export function loopbackApiBase(env?: Record<string, string | undefined>): string | null;
export function createD1RestClient(cfg: {
  apiBase?: string;
  accountId: string;
  token: string;
  databaseId: string;
  fetchFn?: (url: string, init?: RequestInit) => Promise<Response>;
  timeoutMs?: number;
}): HookD1Client;
export function d1ReadLockHolder(client: HookD1Client, name: string): Promise<HookD1Result<string | null>>;
export function d1ClaimOnce(
  client: HookD1Client,
  name: string,
  holder: string,
  ttlMs: number,
): Promise<HookD1Result<"claimed" | "already">>;

// #13242: concessão de merge no D1.
export const READ_META_SQL: string;
export interface HookD1MergeGrant {
  grantedTo: string;
  grantedBy: string;
  grantedAt: string;
  pr?: number;
  repo?: string;
}
export function mergeGrantD1Name(grantedTo: string, repo?: string): string;
export function grantFromD1Row(
  row: { holder?: unknown; meta?: unknown } | null | undefined,
  sessionId: string,
  repo?: string,
): HookD1MergeGrant | null;
export function d1ReadMergeGrant(
  client: HookD1Client,
  sessionId: string,
  repo?: string,
): Promise<HookD1Result<HookD1MergeGrant | null>>;

// #13577: presença da coordenadora no D1.
export interface HookD1CoordinatorPresence {
  sessionId: string;
  kind: string;
  machineTag?: string;
}
export function coordinatorPresenceD1Name(sessionId: string): string;
export function presenceFromD1Row(
  row: { holder?: unknown; meta?: unknown } | null | undefined,
  sessionId: string,
): HookD1CoordinatorPresence | null;
export function d1ReadCoordinatorPresence(
  client: HookD1Client,
  sessionId: string,
): Promise<HookD1Result<HookD1CoordinatorPresence | null>>;
