type HookRunLogDeps = {
  appendFn?: (path: string, data: string, enc: "utf8") => void;
  mkdirFn?: (path: string, opts: { recursive: true }) => unknown;
  env?: Record<string, string | undefined>;
  direct?: boolean;
};

export const MAX_IN_FLIGHT: number;
export function hookDataSyncMode(env?: Record<string, string | undefined>): boolean;
export function spawnDetachedNode(args: string[], opts?: { execPath?: string }): number | null;
export function acquireInflightSlot(dir: string, nowMs?: number): string | null;
export function spawnInSlot(
  argsFor: (marker: string) => string[],
  opts: { dir: string; nowMs?: number; launch?: (args: string[]) => number | null },
): "cap" | "spawn" | null;
export function runLogInflightDir(): string;
export function writeHookRunLogLine(repoRoot: string, event: unknown, deps?: HookRunLogDeps): void;
export function persistHookRunLog(
  repoRoot: string | null | undefined,
  event: unknown,
  deps?: HookRunLogDeps,
): void;
export function hookRunLogEvent(
  agent: string,
  level: "info" | "warn" | "error",
  message: string,
  details?: Record<string, unknown>,
): Record<string, unknown>;
export function appendHookRunLog(
  repoRoot: string | null | undefined,
  agent: string,
  level: "info" | "warn" | "error",
  message: string,
  details?: Record<string, unknown>,
  deps?: HookRunLogDeps,
): void;
