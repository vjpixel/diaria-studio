export function findTmpCopyInstruction(prompt: unknown): string | null;
export function citesRoundDir(prompt: unknown): boolean;
export function hasOwnActiveRound(repoRoot: string, sessionId: unknown, now?: number): boolean;

export type DispatchRoundTmpVerdict = { block: true; reason: string } | { block: false; warn?: string };

export function evaluateDispatchRoundTmp(input: {
  prompt?: unknown;
  isActiveRound: () => boolean;
}): DispatchRoundTmpVerdict;
