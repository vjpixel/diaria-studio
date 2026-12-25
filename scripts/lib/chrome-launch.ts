/**
 * chrome-launch.ts (#16379): binário e argumentos do `puppeteer.launch`, com o
 * sandbox ligado por padrão.
 *
 * No Linux com `kernel.apparmor_restrict_unprivileged_userns = 1`, o Chrome que
 * o Puppeteer baixa em `~/.cache` não tem perfil AppArmor e morre com "No usable
 * sandbox!". O Chrome do sistema tem perfil, então é usado quando existe. Sem
 * ele, vale o binário do Puppeteer; máquina em que nem assim o sandbox sobe
 * desliga com `DIARIA_CHROME_NO_SANDBOX=1`.
 */
import { existsSync } from "node:fs";

export const SYSTEM_CHROME_PATH = "/opt/google/chrome/chrome";

export interface ChromeLaunchOptions {
  executablePath?: string;
  args: string[];
}

export function chromeLaunchOptions(
  env: NodeJS.ProcessEnv = process.env,
  exists: (path: string) => boolean = existsSync,
): ChromeLaunchOptions {
  const args = env.DIARIA_CHROME_NO_SANDBOX === "1" ? ["--no-sandbox", "--disable-setuid-sandbox"] : [];
  // PUPPETEER_EXECUTABLE_PATH é lida pelo próprio Puppeteer; passar executablePath a anularia.
  if (env.PUPPETEER_EXECUTABLE_PATH || !exists(SYSTEM_CHROME_PATH)) return { args };
  return { executablePath: SYSTEM_CHROME_PATH, args };
}
