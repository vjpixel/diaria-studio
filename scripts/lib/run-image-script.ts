/**
 * run-image-script.ts (#17649): roda um gerador de imagem guardando o fim do
 * stderr no erro, para o "todos falharam" dizer a causa de cada um. `signal`
 * acompanha o erro: filho morto por sinal não autoriza a API paga.
 */
import { spawnSync } from "node:child_process";
import { signalFromExit } from "./image-backends.ts";
import { redactSecrets } from "./redact-secrets.ts";
// @ts-expect-error — módulo JS sem tipos
import { EXIT_NO_LAST_RESORT } from "./exit-code.js";

export function runImageScript(script: string, args: string[], cwd: string): void {
  const r = spawnSync(process.execPath, [script, ...args], {
    cwd, stdio: ["inherit", "inherit", "pipe"], windowsHide: true, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
  });
  if (r.stderr) process.stderr.write(r.stderr);
  if (!r.error && r.status === 0) return;
  const tail = redactSecrets(r.stderr || r.error?.message || "").trim().slice(-300);
  throw Object.assign(new Error(`exit ${r.status ?? "?"}${tail ? ` — ${tail}` : ""}`), {
    status: r.status ?? 1,
    signal: r.signal ?? signalFromExit(r.status), // 128+N: o neto morreu por sinal
    noLastResort: r.status === EXIT_NO_LAST_RESORT, // #17783
  });
}
