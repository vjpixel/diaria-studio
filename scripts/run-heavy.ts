/**
 * Roda um trabalho pesado (rembg, onnxruntime, qualquer modelo local) com teto
 * de memória (#16803). No Linux: um por vez na máquina, só com sobra de
 * `teto + 2 GB` (espera até 15 min), em scope próprio do systemd. Fora do Linux
 * roda o comando direto.
 *
 * Uso: npx tsx scripts/run-heavy.ts [--max 10G] -- <comando>
 *
 * Saídas: a do comando; 2 uso errado; 69 sem como aplicar o teto (nada é
 * iniciado); 75 lock ocupado ou memória insuficiente; 137 bateu no teto.
 */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { constants } from "node:os";
import { fileURLToPath } from "node:url";
import { runHeavy } from "./lib/heavy-job.ts";

process.exitCode = await runHeavy(process.argv.slice(2), {
  platform: process.platform,
  env: process.env,
  selfCommand: [process.execPath, ...process.execArgv, fileURLToPath(import.meta.url)],
  signals: constants.signals as unknown as Record<string, number>,
  readMeminfo: () => readFileSync("/proc/meminfo", "utf8"),
  hasCommand: (name) => spawnSync("sh", ["-c", 'command -v "$1" >/dev/null', "sh", name], { windowsHide: true }).status === 0,
  run: (command, args, env) => spawnSync(command, args, { stdio: "inherit", env, windowsHide: true }),
  now: () => Date.now(),
  sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
  log: (line) => console.error(line),
});
