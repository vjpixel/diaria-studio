import type { ChildProcess, spawn } from "node:child_process";

export declare function killGroupIfOrphaned(child: ChildProcess | undefined, spawnFn?: typeof spawn): () => void;
