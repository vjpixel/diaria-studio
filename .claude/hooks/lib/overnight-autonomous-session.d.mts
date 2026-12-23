export function localMachineTag(): string;
export function studioRootFromHook(): string;
export function isOwnAutonomousRound(
  sessionId: string | null | undefined,
  options?: { repoRoot?: string; machineTag?: string; now?: number },
): boolean;
