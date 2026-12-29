type HookRunLogDeps = {
  appendFn?: (path: string, data: string, enc: "utf8") => void;
  mkdirFn?: (path: string, opts: { recursive: true }) => unknown;
  env?: Record<string, string | undefined>;
};

export function hookDataSyncMode(env?: Record<string, string | undefined>): boolean;
export function spawnDetachedNode(args: string[]): boolean;
export function writeHookRunLogLine(repoRoot: string, event: unknown, deps?: HookRunLogDeps): void;
export function persistHookRunLog(
  repoRoot: string | null | undefined,
  event: unknown,
  deps?: HookRunLogDeps,
): void;
export function appendHookRunLog(
  repoRoot: string | null | undefined,
  agent: string,
  level: "info" | "warn" | "error",
  message: string,
  details?: Record<string, unknown>,
  deps?: HookRunLogDeps,
): void;
