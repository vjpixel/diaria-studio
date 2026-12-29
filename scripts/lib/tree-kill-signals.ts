/**
 * `runWithTreeKill` que repassa SIGINT/SIGTERM/SIGHUP ao grupo que abriu: o
 * filho nasce em grupo próprio e sobreviveria ao encerramento de quem o chamou.
 */
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { killProcessTree, runWithTreeKill } from "./tree-kill.js";

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

export async function runForwardingSignals(cmd: string, args: string[], opts: Omit<Parameters<typeof runWithTreeKill>[2], "spawnFn">) {
  let child: ChildProcess | undefined;
  const stopForwarding = () => SIGNALS.forEach((s) => process.removeListener(s, forward));
  const forward = (signal: NodeJS.Signals) => {
    if (child) killProcessTree(child);
    stopForwarding();
    // Sem o listener, o sinal repassado volta a ter o efeito padrão.
    process.kill(process.pid, signal);
  };
  SIGNALS.forEach((s) => process.on(s, forward));
  try {
    return await runWithTreeKill(cmd, args, { ...opts, spawnFn: ((c: string, a: string[], o: SpawnOptions) => (child = spawn(c, a, o))) as unknown as typeof spawn });
  } finally {
    stopForwarding();
  }
}
