/**
 * Preload (`NODE_OPTIONS=--import`) do spawn de stage (#16362, ver
 * `stage-child-env.ts`): o ambiente do filho não leva chaves, e cada processo
 * cujo script de entrada está em `scripts/` (não `-e`/`-p`) as lê do `.env` do checkout. Como
 * `loadProjectEnv`, não sobrescreve e não carrega na suíte de teste, mas não
 * equivale a ele: não avisa divergência nem adota o valor do dotenv nas chaves
 * que o systemd leu. Aqui o valor vem do parser do dotenv, que pode divergir do
 * `EnvironmentFile=` (docs/systemd-env-divergence.md).
 *
 * #17776: com `DIARIA_DOTENV_WORKTREES=1` (a cadeia noturna), script em
 * `.claude/worktrees/<nome>/scripts/` também lê o `.env` deste checkout,
 * porque o worktree não tem `.env` próprio. Clone fora dali e worktree dentro
 * de worktree não são atendidos.
 *
 * NUNCA lançar: este módulo entra em todo processo Node da sessão (`npm`, o
 * wrapper do `gh`, os hooks). Só builtins no topo; o `dotenv` é carregado só
 * quando há `.env` a ler, e um `node_modules` incompleto vira aviso.
 */
import { appendFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/**
 * #17771: infraestrutura de `scripts/` que não usa chave e fica sem o `.env`.
 * O supervisor repassa o próprio `process.env` ao `agy`: carregar aqui
 * entregaria todas as chaves ao modelo. `run-heavy.ts` (#17776) repassa o dele
 * ao comando que abre, que pode ser qualquer um. Relativo a `scripts/`, em
 * minúsculas.
 */
const NO_DOTENV = new Set(["lib/tree-kill-exec.mjs", "agent-cost-hook.mjs", "run-heavy.ts"]);

/**
 * #17774: com código no argv, `argv[1]` é o primeiro argumento, não o script de
 * entrada. O `tsx -e` chega aqui como `--eval`. Reduz descuido, não ataque.
 */
const INLINE_CODE = /^(-e|-p|-pe|--eval|--print)(=|$)/;

/** Caminho de `entry` relativo à pasta `scripts/` que o contém, ou `null` se não está numa aceita. */
function scriptPath(root, entry, worktrees) {
  const parts = relative(root, entry).split(sep);
  const inWorktree = worktrees && parts[0] === ".claude" && parts[1] === "worktrees";
  const rest = inWorktree ? parts.slice(3) : parts;
  return rest[0] === "scripts" && rest.length > 1 ? rest.slice(1).join("/") : null;
}

export function loadDotenvForScript(entry, { root = ROOT, env = process.env, execArgv = process.execArgv } = {}) {
  if (!entry || env.DIARIA_TEST_SUITE || env.NODE_TEST_CONTEXT) return false;
  if (execArgv.some((a) => INLINE_CODE.test(a))) return false;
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
  const inScripts = scriptPath(norm(root), norm(entry), env.DIARIA_DOTENV_WORKTREES === "1");
  if (inScripts === null) return false;
  if (NO_DOTENV.has(inScripts.toLowerCase())) return false;
  const envFile = join(root, ".env");
  let config;
  try {
    ({ config } = createRequire(import.meta.url)("dotenv"));
  } catch (e) {
    process.stderr.write(`[stage-child-dotenv] .env não carregado: dotenv ausente ou quebrado (${e?.code ?? "erro"})\n`);
    recordFailure(env, "DOTENV_AUSENTE", inScripts);
    return false;
  }
  const result = config({ path: envFile, override: false, processEnv: env, quiet: true });
  // Só stderr (o stdout dos scripts é JSON) e só o código do erro, nunca valores.
  if (result.error) {
    process.stderr.write(`[stage-child-dotenv] .env não carregado (${result.error.code ?? "erro"}): ${envFile}\n`);
    recordFailure(env, result.error.code ?? "erro", inScripts);
  } else if (Object.keys(result.parsed ?? {}).length === 0) {
    // Arquivo vazio não é erro para o dotenv, mas o script fica sem chave do mesmo jeito.
    process.stderr.write(`[stage-child-dotenv] .env não carregado (VAZIO): ${envFile}\n`);
    recordFailure(env, "VAZIO", inScripts);
  }
  return !result.error;
}

/**
 * #17769: o stderr acima se perde quando o stage termina bem; o runner lê este
 * arquivo (ver `stage-child-env.ts`). Nunca valor nem nome de chave. Uma linha
 * por `append`, porque vários processos gravam ao mesmo tempo.
 */
function recordFailure(env, code, script) {
  const file = env.DIARIA_DOTENV_FAILURE_FILE;
  if (!file) return;
  try {
    appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), code, script: script.replaceAll("\\", "/") })}\n`);
  } catch {
    // diagnóstico nunca derruba o script
  }
}

try {
  loadDotenvForScript(process.argv[1]);
} catch (e) {
  try {
    process.stderr.write(`[stage-child-dotenv] preload falhou, o processo segue sem o .env (${e?.code ?? "erro"})\n`);
    recordFailure(process.env, "PRELOAD", "?");
  } catch {
    // nem o aviso pode derrubar o processo
  }
}
