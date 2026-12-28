export const OTHER_SHELL_GUARD_FILES: ReadonlyArray<string>;
export interface ShellPayload {
  tool_name?: string;
  tool_input?: { command?: unknown; cwd?: unknown; [k: string]: unknown };
  cwd?: string;
  session_id?: string;
}
export function powershellToBash(command: string): string;
export function toBashPayload(
  payload: ShellPayload,
  opts?: { platform?: string },
): (ShellPayload & { tool_name: "Bash"; tool_input: { command: string } }) | null;
export function runHook(
  raw: string,
  opts?: { platform?: string; dispatchFn?: (raw: string, opts: { guards: unknown[] }) => Promise<string> },
): Promise<string>;
