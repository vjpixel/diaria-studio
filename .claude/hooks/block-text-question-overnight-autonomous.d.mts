export function stripNonSpeech(text: string): string;
export function findEditorRequest(message: string | null | undefined): string | null;
export function editorWroteThisTurn(entries: unknown[]): boolean;
export function readTranscriptTail(path: string, maxBytes?: number): unknown[];
export function buildReason(excerpt: string): string;
export function decide(
  payload: {
    session_id?: string;
    stop_hook_active?: boolean;
    last_assistant_message?: string;
    transcript_path?: string;
  } | null,
  options?: { repoRoot?: string; machineTag?: string; now?: number },
): { decision: "block"; reason: string } | null;
