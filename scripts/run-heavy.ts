/**
 * Roda um trabalho pesado (rembg, onnxruntime, qualquer modelo local) com teto
 * de memória (#16803). No Linux: em scope próprio do systemd, um por vez na
 * máquina, só com sobra de `teto + 2 GB`. Fora do Linux roda o comando direto.
 *
 * Uso: npx tsx scripts/run-heavy.ts [--max 10G] -- <comando>
 *
 * Comando Node sob teto: o V8 corta o heap em ~2 GB (medido no `300`, Node 24,
 * igual com teto de 4G, 8G ou 10G) e aborta com 134. Somar ao que já houver,
 * sem substituir (#16805): `NODE_OPTIONS="$NODE_OPTIONS --max-old-space-size=4608"`.
 * Substituir tira em silêncio o preload do `.env` (`lib/stage-child-dotenv.mjs`).
 * Este script não usa chave e o preload não as carrega nele (#17776).
 * O `tsc` não precisa: é nativo desde o TypeScript 7 (#17545).
 *
 * Pode esperar até 15 min pelo lock ou pela memória: numa sessão do Claude,
 * rodar em segundo plano (o Bash do agente corta em 2 min por padrão).
 *
 * Saídas: a do comando; 2 uso errado; 69 sem como aplicar o teto (nada é
 * iniciado); 75 lock ocupado ou memória insuficiente; 127 comando ausente;
 * 137 oom_kill dentro do scope.
 */

import { spawn, spawnSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { constants } from "node:os";
import { runHeavy, type SpawnOutcome } from "./lib/heavy-job.ts";
import { refuseDryRunEntrypoint } from "./lib/cli-args.ts";
refuseDryRunEntrypoint(import.meta.url, "run-heavy.ts", { beforeSeparator: true }); // #17821

const STOP_SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP"] as const;

process.exitCode = await runHeavy(process.argv.slice(2), {
  platform: process.platform,
  env: process.env,
  pid: process.pid,
  signals: constants.signals as unknown as Record<string, number>,
  readFile: (path) => readFileSync(path, "utf8"),
  removeFile: (path) => rmSync(path, { force: true }),
  hasCommand: (name) => {
    const r = spawnSync("sh", ["-c", 'command -v "$1" >/dev/null', "sh", name], { windowsHide: true });
    if (r.error) throw new Error(`não consegui rodar sh: ${r.error.message}`);
    return r.status === 0;
  },
  run: (command, args, env) => {
    const child = spawn(command, args, { stdio: "inherit", env, windowsHide: true });
    return {
      done: new Promise<SpawnOutcome>((resolve) => {
        child.once("error", (error) => resolve({ status: null, error }));
        child.once("exit", (status, signal) => resolve({ status, signal }));
      }),
      kill: () => void child.kill("SIGKILL"),
    };
  },
  onSignal: (handler) => {
    const listeners = STOP_SIGNALS.map((signal) => {
      const listener = () => handler(signal);
      process.on(signal, listener);
      return () => process.off(signal, listener);
    });
    return () => listeners.forEach((remove) => remove());
  },
  now: () => Date.now(),
  log: (line) => console.error(line),
});
