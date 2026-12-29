export function hookFailureReason(err: unknown): string;
export function warnHookFailure(
  hook: string,
  err: unknown,
  options?: { write?: (s: string) => unknown; effect?: string; contextEvent?: string },
): void;
