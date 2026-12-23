export function normalizeArgv(argv: string[]): string[];
export function isPublishingInvocation(argv: string[]): boolean;
export function requiresStdin(argv: string[]): boolean;
export function readsImplicitStdin(argv: string[]): boolean;
export function rewriteStdinPaths(argv: string[]): string[];
export function collectTextsToCheck(
  argv: string[],
  deps?: { readFileSync?: (path: string) => string; stdinText?: string; unreadable?: string[] },
): string[];
export function evaluateGhInvocation(
  argv: string[],
  deps?: {
    readFileSync?: (path: string) => string;
    stdinText?: string;
    envSecrets?: { name: string; value: string }[];
    unreadableEnv?: string[];
  },
): { blocked: boolean; secrets?: string[]; unreadable?: string[] };
