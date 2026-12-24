/**
 * Preload (`NODE_OPTIONS=--import`) do spawn de stage (#16362, ver
 * `stage-child-env.ts`): o ambiente do filho não leva chaves, e cada processo
 * cujo script de entrada está em `scripts/` as lê do `.env` do checkout. Vale
 * o mesmo que `loadProjectEnv`: não sobrescreve e não carrega na suíte de teste.
 */
import { existsSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "dotenv";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

export function loadDotenvForScript(entry, { root = ROOT, env = process.env } = {}) {
  if (!entry || env.DIARIA_TEST_SUITE || env.NODE_TEST_CONTEXT) return false;
  const norm = (p) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));
  if (!norm(entry).startsWith(norm(join(root, "scripts")) + sep)) return false;
  const envFile = join(root, ".env");
  if (!existsSync(envFile)) return false;
  config({ path: envFile, override: false, processEnv: env, quiet: true });
  return true;
}

loadDotenvForScript(process.argv[1]);
