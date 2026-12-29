import type { ChildProcess } from "node:child_process";

export interface TreeKillResult { status: number | null; stdout: string; stderr: string; error?: NodeJS.ErrnoException; signal?: NodeJS.Signals | null }

export declare function killProcessTree(
  child: Pick<ChildProcess, "pid"> & { kill?: ChildProcess["kill"] },
  deps?: { platform?: string; killFn?: (pid: number, signal: string) => unknown; execTaskkill?: (pid: number) => unknown },
): void;

export declare function runWithTreeKill(cmd: string, args: string[], opts: {
  cwd?: string;
  input?: string;
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
  shell?: boolean;
  spawnFn?: unknown;
  killTree?: (child: ChildProcess) => void;
  isDone?: (stdout: string) => boolean;
}): Promise<TreeKillResult>;
