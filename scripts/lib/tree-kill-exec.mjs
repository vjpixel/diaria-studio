/**
 * Supervisor para quem só pode esperar em modo síncrono (`execFileSync`), cujo
 * `timeout` mata apenas o filho direto (#9097). Uso:
 * `node tree-kill-exec.mjs <timeoutMs> <comando> [args...]`, com o stdin repassado.
 *
 * No prazo ou num sinal, manda SIGTERM ao grupo que ele abriu (por PID, nunca
 * por nome), espera e só então SIGKILL. Descendente que criou grupo próprio só
 * morre se o repassar (`scripts/agy-agent.ts` repassa). No Windows é `taskkill /T`.
 * O que o comando escreve durante os 5 s de tolerância não é devolvido.
 *
 * Sai com o código do comando. Prazo e comando ausente saem 124 e 127 com a
 * marca (`TIMED_OUT`, `NOT_FOUND`) na última linha do stderr: o código sozinho
 * não distingue um comando que saia assim por conta própria.
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { killGroupIfOrphaned } from "./orphan-reaper.mjs";
import { killProcessTree, runWithTreeKill } from "./tree-kill.js";

export const TIMED_OUT = "[tree-kill-exec] prazo esgotado";
export const NOT_FOUND = "[tree-kill-exec] comando ausente";
const GRACE_MS = 5_000;

async function main() {
  const [timeout, command, ...args] = process.argv.slice(2);
  const timeoutMs = Number(timeout);
  if (!(timeoutMs > 0 && timeoutMs < 2 ** 31) || !command) {
    process.stderr.write(`tree-kill-exec: prazo ou comando inválido (${timeout}, ${command})`);
    process.exitCode = 2;
    return;
  }

  let child;
  let release = () => {};
  let stopping;
  const groupAlive = () => {
    try { process.kill(-child.pid, 0); return true; } catch { return false; }
  };
  const stop = () => (stopping ??= new Promise((done) => {
    if (!child?.pid || process.platform === "win32") {
      killProcessTree(child);
      return done();
    }
    try { process.kill(-child.pid, "SIGTERM"); } catch { /* grupo já morreu */ }
    const started = Date.now();
    const poll = setInterval(() => {
      if (groupAlive() && Date.now() - started < GRACE_MS) return;
      clearInterval(poll);
      if (groupAlive()) killProcessTree(child);
      done();
    }, 100);
  }));
  // O filho sai do nosso grupo (POSIX): sinal que chega aqui precisa ser repassado.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => void stop().then(() => process.exit(1)));
  }

  const r = await runWithTreeKill(command, args, {
    env: process.env,
    input: readFileSync(0),
    timeoutMs,
    spawnFn: (cmd, argv, options) => {
      child = spawn(cmd, argv, { ...options, windowsHide: true });
      release = killGroupIfOrphaned(child);
      return child;
    },
    killTree: stop,
  });
  await stopping;
  release();
  const note =
    r.error?.code === "ETIMEDOUT" ? TIMED_OUT
    : r.error?.code === "ENOENT" ? NOT_FOUND
    : r.error ? r.error.message
    : r.signal ? `tree-kill-exec: comando encerrado por ${r.signal}`
    : "";
  const code = r.error?.code === "ETIMEDOUT" ? 124 : r.error?.code === "ENOENT" ? 127 : (r.status ?? 1);
  const flush = (stream, text) => new Promise((done) => stream.write(text, done));
  await flush(process.stdout, r.stdout);
  await flush(process.stderr, note ? `${r.stderr}\n${note}` : r.stderr);
  // Saída explícita: um descendente fora do grupo pode segurar os pipes abertos.
  process.exit(code);
}

// Sem `await` no topo: quem importa as marcas a partir de CommonJS faz `require` deste módulo.
if (process.argv[1]?.endsWith("tree-kill-exec.mjs")) void main();
