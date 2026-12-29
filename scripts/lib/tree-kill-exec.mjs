/**
 * Supervisor para quem só pode esperar em modo síncrono (`execFileSync`), cujo
 * `timeout` mata apenas o filho direto (#9097). Uso:
 * `node tree-kill-exec.mjs <timeoutMs> <comando> [args...]`, com o stdin repassado.
 * Encerra só a árvore que ele mesmo abriu, por PID. Sai 124 no prazo, 127 se o
 * comando não existe; fora isso, com o código do comando.
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { killProcessTree, runWithTreeKill } from "./tree-kill.js";

const [timeoutMs, command, ...args] = process.argv.slice(2);
let child;
// O filho sai do nosso grupo (POSIX): sinal que chega aqui precisa ser repassado.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    killProcessTree(child);
    process.exit(1);
  });
}
const r = await runWithTreeKill(command, args, {
  env: process.env,
  input: readFileSync(0),
  timeoutMs: Number(timeoutMs),
  spawnFn: (...a) => (child = spawn(...a)),
});
process.stdout.write(r.stdout);
process.stderr.write(r.stderr);
if (r.error) process.stderr.write(`\n${r.error.message}`);
process.exitCode = r.error?.code === "ETIMEDOUT" ? 124 : r.error?.code === "ENOENT" ? 127 : (r.status ?? 1);
