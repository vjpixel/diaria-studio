export type EnvSecret = { name: string; value: string };
export const SECRET_PATTERNS: ReadonlyArray<{ name: string; re: RegExp }>;
export function findSecrets(text: unknown, envSecrets?: EnvSecret[]): string[];
export function redactSecrets(text: string, envSecrets?: EnvSecret[]): string;
export function isGhPublishCommand(command: unknown): boolean;
export function bodyFileArgs(command: string): string[];
export function requiredBodyFiles(command: string): string[];
export const OTHER_SHELL_TOOLS: ReadonlyArray<string>;
export function fromPowerShell(command: string): string;
export function appliesTo(
  payload: { tool_name?: string; tool_input?: { command?: unknown; cwd?: unknown }; cwd?: string },
  opts?: { platform?: string },
): boolean;
export function runHook(
  raw: string,
  write?: (s: string) => void,
  opts?: { envFiles?: string[]; platform?: string },
): void;
export const BODY_FILE_STALE_MS: number;
export const ASSIGN_VALUE_LIMIT: number;
export function isUniqueBodyFileName(path: string): boolean;
export function ghBodyFileValues(command: unknown): string[];
export function evaluateBodyFileName(
  command: unknown,
  cwd?: string,
  opts?: { statMtimeMs?: (path: string) => number; now?: number },
): { deny?: string; warn?: string };
export function evaluate(
  command: unknown,
  cwd?: string,
  readFile?: (path: string) => string,
  opts?: {
    envSecrets?: EnvSecret[];
    env?: Record<string, string | undefined>;
    listDir?: (dir: string) => string[];
    powershellRaw?: string | null;
  },
): string | null;
