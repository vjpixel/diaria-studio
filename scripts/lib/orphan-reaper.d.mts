import type { ChildProcess } from "node:child_process";

export declare function killGroupIfOrphaned(child: ChildProcess | undefined): () => void;
