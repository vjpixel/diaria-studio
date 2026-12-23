export declare const ALLOWED_ENV_VARS: string[];
export declare function sanitizedEnv(env: Record<string, string | undefined>): Record<string, string | undefined>;
export declare const AGY_CREDENTIAL_FILES: string[];
export declare function createIsolatedHome(
  env: Record<string, string | undefined>,
  options?: { symlink?: (target: string, path: string) => void },
): { home: string; env: Record<string, string | undefined>; cleanup: () => void };
