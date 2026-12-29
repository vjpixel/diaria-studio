/**
 * Vigia para o grupo que o comando abriu (#17727): quem o chamou pode morrer por
 * SIGKILL, sem chance de repassar nada. Um `sh` em grupo próprio fica lendo um
 * pipe nosso; o pipe fecha quando este processo morre, e aí ele mata o grupo.
 * Devolve a função que dispensa o vigia (chamar quando o comando terminou).
 * No Windows não há grupo de processos: não faz nada.
 */
import { spawn } from "node:child_process";

export function killGroupIfOrphaned(child) {
  if (!child?.pid || process.platform === "win32") return () => {};
  const reaper = spawn("/bin/sh", ["-c", 'read _ || kill -KILL "-$1"', "sh", String(child.pid)], {
    detached: true,
    stdio: ["pipe", "ignore", "ignore"],
    windowsHide: true,
  });
  // Sem `/bin/sh` o comando roda como antes, sem vigia.
  reaper.on("error", (e) => process.stderr.write(`[aviso] sem vigia do grupo ${child.pid}: ${e.message}\n`));
  reaper.stdin?.on("error", () => {});
  reaper.unref();
  reaper.stdin?.unref?.();
  return () => void reaper.kill("SIGKILL");
}
