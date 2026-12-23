export const SECRET_PATTERNS: ReadonlyArray<{ name: string; re: RegExp }>;
export function findSecrets(text: unknown, envSecrets?: ReadonlyArray<{ name: string; value: string }>): string[];
export function redactSecrets(text: string, envSecrets?: ReadonlyArray<{ name: string; value: string }>): string;
