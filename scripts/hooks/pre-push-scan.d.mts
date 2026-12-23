export const MESSAGE_LABEL: string;
export const TAG_LABEL: string;
export const UNKNOWN_FILE_LABEL: string;
export const PII_NAME: string;
export const ARTIFACT_NAME: string;

export interface PushFinding {
  name: string;
  commit: string;
  file: string;
  /** Ausente = segredo. */
  kind?: "pii" | "artifact";
  count?: number;
}

export function decodeEncodedEmails(line: string): string;
export function addedChunks(log: string): Array<{ commit: string; file: string; text: string }>;
export function addedText(log: string): string;
export function scanPush(
  stdin: string,
  options?: {
    remote?: string | null;
    cwd?: string;
    envSecrets?: Array<{ name: string; value: string }>;
    git?: (args: string[], cwd?: string) => string;
    warn?: (line: string) => void;
  },
): PushFinding[];
export function runPrePush(
  stdin: string,
  options?: {
    remote?: string | null;
    url?: string;
    cwd?: string;
    envFiles?: string[];
    git?: (args: string[], cwd?: string) => string;
    log?: (line: string) => void;
  },
): number;
