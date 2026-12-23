export function findRealGh(
  pathEnv: string | undefined,
  selfRealPath: string,
  deps?: { exists?: (path: string) => boolean; realpath?: (path: string) => string; invokedPath?: string },
): string | null;
