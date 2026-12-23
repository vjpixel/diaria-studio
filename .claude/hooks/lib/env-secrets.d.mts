export const MIN_ENV_SECRET_LENGTH: number;
export function parseEnvSecrets(text: string): { name: string; value: string }[];
export function defaultEnvFiles(moduleUrl?: string): string[];
export function loadEnvSecrets(files?: string[]): { name: string; value: string }[];
