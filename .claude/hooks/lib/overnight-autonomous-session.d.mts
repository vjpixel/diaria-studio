export function localMachineTag(): string;
export function shouldBlockAskUserQuestion(marker: unknown, now?: number, callerSessionId?: string): boolean;
export function studioRootFromHook(): string;
export function isOwnAutonomousRound(
  sessionId: string | null | undefined,
  options?: { repoRoot?: string; machineTag?: string; now?: number },
): boolean;
