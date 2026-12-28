export function parseGitRead(command: unknown): { dir: string } | null;
export function isOwnWorktreeGitRead(
  command: unknown,
  cwd: string | undefined,
  repoRoot: string | undefined,
): boolean;
