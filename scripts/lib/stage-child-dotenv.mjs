/**
 * Preload (`NODE_OPTIONS=--import`) do spawn de stage (#16362, ver
 * `stage-child-env.ts`): o ambiente do filho não leva chaves, e cada processo
 * cujo script de entrada está em `scripts/` as lê do `.env` do checkout. Vale
 * o mesmo que `loadProjectEnv`: não sobrescreve e não carrega na suíte de teste.
 */
import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "dotenv";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

export function loadDotenvForScript(entry, { root = ROOT, env = process.env } = {}) {
  if (!entry || env.DIARIA_TEST_SUITE || env.NODE_TEST_CONTEXT) return false;
  // Caminho real dos dois lados: `import.meta.url` já vem resolvido e `argv[1]` não.
  const norm = (p) => {
    let full = resolve(p);
    try {
      full = realpathSync(full);
    } catch {
      // ainda não existe: fica o caminho como veio
    }
    return process.platform === "win32" ? full.toLowerCase() : full;
  };
  if (!norm(entry).startsWith(join(norm(root), "scripts") + sep)) return false;
  const envFile = join(root, ".env");
  if (!existsSync(envFile)) return false;
  config({ path: envFile, override: false, processEnv: env, quiet: true });
  return true;
}

loadDotenvForScript(process.argv[1]);
