/**
 * Preload (`NODE_OPTIONS=--import`) do spawn de stage (#16362, ver
 * `stage-child-env.ts`): o ambiente do filho não leva chaves, e cada processo
 * cujo script de entrada está em `scripts/` as lê do `.env` do checkout. Como
 * `loadProjectEnv`, não sobrescreve e não carrega na suíte de teste, mas não
 * equivale a ele: não avisa divergência nem adota o valor do dotenv nas chaves
 * que o systemd leu. Aqui o valor vem do parser do dotenv, que pode divergir do
 * `EnvironmentFile=` (docs/systemd-env-divergence.md).
 */
import { realpathSync } from "node:fs";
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
  const result = config({ path: envFile, override: false, processEnv: env, quiet: true });
  // Só stderr (o stdout dos scripts é JSON) e só o código do erro, nunca valores.
  if (result.error) {
    process.stderr.write(`[stage-child-dotenv] .env não carregado (${result.error.code ?? "erro"}): ${envFile}\n`);
  }
  return !result.error;
}

loadDotenvForScript(process.argv[1]);
