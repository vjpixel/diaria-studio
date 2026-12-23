export function addedText(log: string): string;
export function scanPush(
  stdin: string,
  opts?: {
    remote?: string;
    cwd?: string;
    envSecrets?: { name: string; value: string }[];
    git?: (args: string[], cwd?: string) => string;
  },
): string[];
