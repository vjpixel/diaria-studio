export function splitHeredocs(command: string): { code: string; heredocs: Array<{ line: string; body: string }> };
export function findHeavyModelRun(command: unknown, depth?: number): boolean;
export function shouldBlockHeavyModel(
  payload: { tool_name?: string; tool_input?: { command?: unknown } },
  platform?: string,
): boolean;
export const HEAVY_MODEL_BLOCK_REASON: string;
export function runHook(data: string, write?: (s: string) => void, platform?: string): void;
