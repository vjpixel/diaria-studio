export function alternativeFor(toolName: string, toolInput?: { command?: string }): string | null;
export function buildDenyMessage(toolName: string, toolInput?: { command?: string }, agentId?: string): string;
export function decide(
  payload: {
    session_id?: string;
    agent_id?: string;
    cwd?: string;
    tool_name?: string;
    tool_input?: { command?: string };
  } | null,
  options?: { repoRoot?: string; machineTag?: string; now?: number },
): {
  hookSpecificOutput: {
    hookEventName: "PermissionRequest";
    decision: { behavior: "deny"; message: string } | { behavior: "allow"; message?: undefined };
  };
} | null;
