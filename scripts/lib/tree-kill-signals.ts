/**
 * `runWithTreeKill` que repassa SIGINT/SIGTERM/SIGHUP ao grupo que abriu: o
 * filho nasce em grupo próprio e sobreviveria ao encerramento de quem o chamou.
 */
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { killGroupIfOrphaned } from "./orphan-reaper.mjs";
import { killProcessTree, runWithTreeKill } from "./tree-kill.js";

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

export async function runForwardingSignals(cmd: string, args: string[], opts: Omit<Parameters<typeof runWithTreeKill>[2], "spawnFn">) {
  let child: ChildProcess | undefined;
  let release = () => {};
  const stopForwarding = () => SIGNALS.forEach((s) => process.removeListener(s, forward));
  const forward = (signal: NodeJS.Signals) => {
    if (child) killProcessTree(child);
    stopForwarding();
    // Com outro listener (a limpeza do HOME isolado), é ele que repassa o sinal
    // ao terminar: repassar aqui também o perderia quando ele se remover.
    if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
  };
  // Na frente: o filho morre antes de a limpeza apagar o que ele usa.
  SIGNALS.forEach((s) => process.prependListener(s, forward));
  try {
    return await runWithTreeKill(cmd, args, { ...opts, spawnFn: ((c: string, a: string[], o: SpawnOptions) => {
      child = spawn(c, a, { ...o, windowsHide: true });
      release = killGroupIfOrphaned(child);
      return child;
    }) as unknown as typeof spawn });
  } finally {
    stopForwarding();
    release();
  }
}
