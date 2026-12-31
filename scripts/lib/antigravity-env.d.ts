export declare const ALLOWED_ENV_VARS: string[];
export declare function sanitizedEnv(env: Record<string, string | undefined>): Record<string, string | undefined>;
export declare const DENY_RULES: string[];
export declare const AGY_CREDENTIAL_FILES: string[];
export declare const AGY_SESSION_MARKER: string;
export declare const AGY_FAKE_SSH_CONNECTION: string;
export interface CleanupOptions {
  rm?: (dir: string, options: { recursive: boolean; force: boolean }) => void;
  retryMs?: number;
  quiet?: boolean;
}
export declare function removeDirBestEffort(dir: string, options?: CleanupOptions): boolean;
export declare function createIsolatedHome(
  env: Record<string, string | undefined>,
  options?: CleanupOptions & { symlink?: (target: string, path: string) => void; tmpDir?: string; platform?: string },
): { home: string; env: Record<string, string | undefined>; cleanup: () => boolean };
export declare function sweepStaleHomes(options?: { tmpDir?: string; now?: number }): void;
export declare function trackTempDir(dir: string, options?: CleanupOptions): () => boolean;
export declare function agyImageCwdBase(platform?: string, env?: Record<string, string | undefined>): string | undefined;
