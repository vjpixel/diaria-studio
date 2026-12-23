export type PushFinding = { name: string; commit: string; file: string };
export type PushGit = (args: string[], cwd?: string) => string;
export const MESSAGE_LABEL: string;
export const UNKNOWN_FILE_LABEL: string;
export function addedChunks(log: string): { commit: string; file: string; text: string }[];
export function addedText(log: string): string;
export function scanPush(
  stdin: string,
  opts?: {
    remote?: string | null;
    cwd?: string;
    envSecrets?: { name: string; value: string }[];
    git?: PushGit;
    warn?: (message: string) => void;
  },
): PushFinding[];
export function runPrePush(
  stdin: string,
  opts?: {
    remote?: string;
    url?: string;
    cwd?: string;
    envFiles?: string[];
    git?: PushGit;
    log?: (message: string) => void;
  },
): number;
