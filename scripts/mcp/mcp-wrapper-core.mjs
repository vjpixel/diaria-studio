/**
 * mcp-wrapper-core.mjs (#8994) — núcleo puro dos wrappers de MCP stdio
 * declarados em `.mcp.json` (`run-google-ads-mcp.mjs`, `run-doppler-mcp.mjs`)
 * e do `headersHelper` do MCP http `clarice` (`clarice-headers.mjs`, #11251).
 *
 * **Por que wrapper e não `${VAR}` direto no `.mcp.json`:** o harness do
 * Claude Code interpola `${VAR}` a partir do ambiente do PROCESSO dele, que
 * nunca carrega o `.env` do projeto. Credencial que só existe no `.env`
 * (caso de `GOOGLE_ADS_*` e `DOPPLER_MCP_TOKEN` no Neo, diagnosticado ao
 * vivo em 30/09/2026) chegava vazia ao servidor: o `doppler` fechava a
 * conexão (`CONNECTION_CLOSED`) e o `google-ads` subia sem credencial. O
 * wrapper lê o `.env` ele mesmo, com a mesma precedência de
 * `scripts/lib/env-loader.ts` (`loadProjectEnv`): var já presente no
 * ambiente vence, o `.env` só preenche o que falta.
 *
 * **Diferença deliberada em relação ao `loadProjectEnv`:** valor presente
 * mas VAZIO no ambiente conta como ausente (ver `mergeEnvNoOverride`).
 *
 * **Menor privilégio:** do `.env` só entram as chaves listadas pelo wrapper
 * (`pickKeys`), nunca o `.env` inteiro; e o filho (o servidor MCP) recebe só
 * a lista de `buildChildEnv` (#16391), nunca o ambiente do harness inteiro.
 *
 * **Invariante de stdio:** é MCP sobre stdio — NADA aqui escreve em stdout.
 * Toda mensagem de diagnóstico vai pra stderr; stdout é do servidor.
 *
 * Tudo aqui é puro (fs/env/plataforma injetáveis) e testado em
 * `test/mcp-wrapper-core.test.ts`. Os entrypoints só fazem a cola com o
 * processo real (`launch`).
 */

import { existsSync, readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { dirname, join, resolve, win32 as pathWin32, posix as pathPosix } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as dotenvParse } from "dotenv";

/** Root do projeto: 2 níveis acima de `scripts/mcp/` — independe do cwd com que o harness spawna. */
export const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/**
 * Spec git do google-ads-mcp — o mesmo que `pipx install` recebe. Fixado em
 * commit (#16391): o servidor recebe credencial, e sem `@SHA` o que sobe é o
 * HEAD do dia. O commit é o da tag v0.0.7 do repo oficial. Para atualizar:
 * trocar o SHA aqui e em `docs/setup.md`, e reinstalar com `pipx install --force`.
 */
export const GOOGLE_ADS_MCP_COMMIT = "70f2665fda9e56b067428222929b9195d8573e01";
export const GOOGLE_ADS_MCP_SPEC = `git+https://github.com/googleads/google-ads-mcp.git@${GOOGLE_ADS_MCP_COMMIT}`;
export const GOOGLE_ADS_MCP_BIN = "google-ads-mcp";

/** Chaves do `.env` repassadas ao servidor google-ads (ADC + config da conta). */
export const GOOGLE_ADS_ENV_KEYS = [
  "GOOGLE_ADS_DEVELOPER_TOKEN",
  "GOOGLE_ADS_LOGIN_CUSTOMER_ID",
  "GOOGLE_ADS_CUSTOMER_ID",
  "GOOGLE_APPLICATION_CREDENTIALS",
];

/**
 * O que o filho google-ads recebe além da base: as chaves do `.env`, o que o
 * `pipx run` usa pra achar venv/cache e o que o gRPC usa pra proxy e CA.
 */
export const GOOGLE_ADS_CHILD_KEYS = [
  ...GOOGLE_ADS_ENV_KEYS,
  "PIPX_HOME",
  "PIPX_BIN_DIR",
  "PIPX_DEFAULT_PYTHON",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "GRPC_PROXY",
  "NO_GRPC_PROXY",
  "GRPC_DEFAULT_SSL_ROOTS_FILE_PATH",
];

export const DOPPLER_MCP_TOKEN_KEY = "DOPPLER_MCP_TOKEN";

/** Entrypoint do `@dopplerhq/mcp-server` (devDependency com versão exata, #16391), relativo à raiz. */
export const DOPPLER_MCP_ENTRY = "node_modules/@dopplerhq/mcp-server/dist/index.js";

/**
 * Variáveis de sistema que qualquer servidor MCP filho recebe (#16391).
 * Comparadas sem diferenciar maiúsculas (o Windows usa `Path`/`SystemRoot`, e
 * os proxies aparecem nas duas caixas). Nenhuma delas é credencial do projeto.
 */
export const CHILD_ENV_BASE_KEYS = [
  "PATH",
  "HOME",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "TEMP",
  "TMP",
  // proxy e CA corporativa
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "REQUESTS_CA_BUNDLE",
  // Windows: sem elas o processo filho não sobe (Neo)
  "SystemRoot",
  "SystemDrive",
  "windir",
  "ComSpec",
  "PATHEXT",
  "APPDATA",
  "LOCALAPPDATA",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "ProgramData",
  "ProgramFiles",
  "ProgramFiles(x86)",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
];

/** Var da key da Clarice — a mesma do REST (`scripts/clarice-correct.ts`). */
export const CLARICE_API_KEY_KEY = "CLARICE_API_KEY";
/** Header que `https://mcp.clarice.ai/mcp` aceita (probe ao vivo, #11251: `X-API-Key` dá 401). */
export const CLARICE_MCP_HEADER = "X-Clarice-Api-Key";

/** `.env` existe mas não pôde ser lido/parseado — os wrappers stdio saem com 1; o `clarice-headers.mjs` imprime `{}` (#11251). */
export class EnvFileReadError extends Error {}

/**
 * Parse de `.env` (mesmo parser do `loadProjectEnv`). Ausente → `{}` (caso
 * legítimo: clone sem `.env`). Existente mas ilegível → `EnvFileReadError`
 * — engolir isso faria o servidor subir sem credencial, o sintoma do #8994.
 */
export function readEnvFile(path, { exists = existsSync, read = (p) => readFileSync(p, "utf8") } = {}) {
  if (!exists(path)) return {};
  try {
    return dotenvParse(read(path));
  } catch (err) {
    throw new EnvFileReadError(`[mcp-wrapper] falha ao ler ${path}: ${err?.message ?? String(err)}`);
  }
}

/** Mantém só as chaves pedidas (menor privilégio). */
export function pickKeys(vars, keys) {
  const out = {};
  for (const k of keys) if (Object.prototype.hasOwnProperty.call(vars, k)) out[k] = vars[k];
  return out;
}

/**
 * Merge sem sobrescrever: chave presente e NÃO vazia em `base` vence;
 * ausente ou vazia é preenchida por `fileVars`. Retorna objeto novo.
 * Vazio conta como ausente porque uma var exportada vazia (ex.: `set X=` no
 * perfil, ou resíduo de `${VAR}` não resolvido de config antiga) não é
 * credencial nenhuma — deixá-la vencer reproduziria o servidor sem token.
 */
export function mergeEnvNoOverride(base, fileVars) {
  const out = { ...base };
  for (const [k, v] of Object.entries(fileVars)) {
    if (out[k] === undefined || out[k] === "") out[k] = v;
  }
  return out;
}

/**
 * Chaves cujo valor no ambiente (não vazio) difere do `.env` — o ambiente
 * vence (precedência inalterada); isto só alimenta o aviso. Mesma lógica de
 * `warnOnEnvDivergence` (`scripts/lib/env-loader.ts`), reimplementada aqui
 * porque aquela lê o `.env` inteiro e avisaria sobre chaves que o servidor
 * nem recebe (ex.: `GOOGLE_CLIENT_ID` injetado pelo app desktop, #8237).
 */
export function divergentKeys(env, fileVars) {
  return Object.entries(fileVars)
    .filter(([k, v]) => env[k] !== undefined && env[k] !== "" && env[k] !== v)
    .map(([k]) => k);
}

/**
 * Procura um executável no PATH. No Windows testa as extensões de PATHEXT
 * (`google-ads-mcp.exe`, `npx.cmd`). Retorna o caminho absoluto ou `null`.
 */
export function findOnPath(name, { env = process.env, platform = process.platform, exists = existsSync } = {}) {
  const isWin = platform === "win32";
  const p = isWin ? pathWin32 : pathPosix;
  const pathVar = isWin ? (env.Path ?? env.PATH ?? env.path ?? "") : (env.PATH ?? "");
  const dirs = pathVar.split(isWin ? ";" : ":").filter(Boolean);
  // No Windows só nome COM extensão executável conta (o `npx` sem extensão é script sh).
  const exts = isWin
    ? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean).map((e) => e.toLowerCase())
    : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = p.join(dir.replace(/^"|"$/g, ""), name + ext);
      if (exists(candidate)) return candidate;
    }
  }
  return null;
}

const MATERIALIZE_HINT = "rode `npx tsx scripts/materialize-google-ads-credentials.ts` (ver docs/google-ads-api-setup.md)";

/**
 * Decide como subir o google-ads-mcp. Primeiro a credencial: sem developer
 * token, ou com `GOOGLE_APPLICATION_CREDENTIALS` vazio/apontando pra arquivo
 * inexistente, devolve erro — subir o servidor assim reproduz o #8994.
 * Depois o comando: binário instalado (rápido) ou, se ausente,
 * `pipx run --spec ...` (re-resolve o spec git a cada start — medido no Neo
 * 54,5s com cache frio, acima do timeout de 30s do harness; 9,3s quente).
 */
export function resolveGoogleAdsLaunch(env, { find = (n) => findOnPath(n), exists = existsSync } = {}) {
  if (!env.GOOGLE_ADS_DEVELOPER_TOKEN) {
    return { error: `[run-google-ads-mcp] GOOGLE_ADS_DEVELOPER_TOKEN ausente — adicione ao .env do projeto.` };
  }
  const adc = env.GOOGLE_APPLICATION_CREDENTIALS;
  if (!adc) {
    return { error: `[run-google-ads-mcp] GOOGLE_APPLICATION_CREDENTIALS ausente — ${MATERIALIZE_HINT}.` };
  }
  if (!exists(adc)) {
    return {
      error: `[run-google-ads-mcp] GOOGLE_APPLICATION_CREDENTIALS aponta para arquivo inexistente (${adc}) — ${MATERIALIZE_HINT}.`,
    };
  }
  const bin = find(GOOGLE_ADS_MCP_BIN);
  if (bin) return { command: bin, args: [], warning: null };
  const pipx = find("pipx");
  if (!pipx) {
    return {
      error:
        `[run-google-ads-mcp] nem "${GOOGLE_ADS_MCP_BIN}" nem "pipx" estão no PATH. ` +
        `Instale com: pipx install ${GOOGLE_ADS_MCP_SPEC}`,
    };
  }
  return {
    command: pipx,
    args: ["run", "--spec", GOOGLE_ADS_MCP_SPEC, GOOGLE_ADS_MCP_BIN],
    warning:
      `[run-google-ads-mcp] "${GOOGLE_ADS_MCP_BIN}" não está instalado — caindo em "pipx run --spec", ` +
      `que re-resolve o repo git a cada start e, com cache frio, pode estourar o timeout do harness. ` +
      `Recomendado: pipx install ${GOOGLE_ADS_MCP_SPEC}`,
  };
}

/**
 * Decide como subir o MCP do Doppler. Sem `DOPPLER_MCP_TOKEN` (ambiente ou
 * `.env`), devolve erro — subir o servidor com token vazio é o que fazia o
 * harness reportar só `CONNECTION_CLOSED`, sem dizer o porquê.
 * O token vira `DOPPLER_TOKEN` só no ambiente do filho; nunca cai para um
 * `DOPPLER_TOKEN` pré-existente (escopo mais amplo — ver docs/setup.md 5a).
 * O servidor é o instalado junto com as dependências do projeto (devDependency com versão exata,
 * #16391), nunca `npx -y` (que baixaria o que o registry tiver no dia).
 */
export function resolveDopplerLaunch(env, { root = PROJECT_ROOT, exists = existsSync, node = process.execPath } = {}) {
  const token = env[DOPPLER_MCP_TOKEN_KEY];
  if (!token) {
    return {
      error:
        `[run-doppler-mcp] ${DOPPLER_MCP_TOKEN_KEY} ausente — adicione ao .env do projeto ` +
        `(Service Token SOMENTE LEITURA dedicado, ver docs/setup.md passo 5a).`,
    };
  }
  const entry = join(root, DOPPLER_MCP_ENTRY);
  if (!exists(entry)) {
    return {
      error:
        `[run-doppler-mcp] ${DOPPLER_MCP_ENTRY} não existe — rode \`npm install --no-save\` na raiz do projeto, ` +
        `com o Node do projeto (no Neo, \`npx tsx scripts/sync-code.ts\` instala sozinho).`,
    };
  }
  return { command: node, args: [entry, "--read-only"], childEnv: { DOPPLER_TOKEN: token } };
}

/**
 * Ambiente do filho (#16391): só `CHILD_ENV_BASE_KEYS` + `keys` do ambiente
 * recebido, com `childEnv` por cima. Nada mais atravessa — nem as outras
 * credenciais que o harness carregue, nem um `DOPPLER_TOKEN` de escopo amplo.
 */
export function buildChildEnv(base, keys = [], childEnv = {}) {
  const allowed = new Set([...CHILD_ENV_BASE_KEYS, ...keys].map((k) => k.toUpperCase()));
  const out = {};
  for (const [k, v] of Object.entries(base)) if (allowed.has(k.toUpperCase())) out[k] = v;
  return { ...out, ...childEnv };
}

/**
 * Headers do MCP `clarice` (#11251), consumidos pelo `headersHelper` de
 * `.mcp.json` (`scripts/mcp/clarice-headers.mjs`).
 *
 * Nunca falha: sem key utilizável devolve `headers: {}` + `warning`. Motivo:
 * o Claude Code tira do ambiente de um helper de repositório toda var com
 * `KEY`/`TOKEN`/`SECRET`/`PASSWORD`/`AUTH` no nome (doc oficial, "Use dynamic
 * headers for custom authentication"), então numa máquina com a key SÓ no
 * ambiente (não no `.env`) o helper não a vê — e um exit não-zero arriscaria
 * derrubar a conexão que o header estático `${CLARICE_API_KEY}` faria
 * funcionar. `{}` não acrescenta header nenhum (nunca um header vazio, que é
 * o 401 do #11251) e deixa o estático valer.
 *
 * Key com quebra de linha segue a mesma regra (`{}` + aviso), não exit 1:
 * viraria injeção de header, então não pode ir pro header dinâmico — mas um
 * `.env` malformado não deve matar o fallback estático, que pode ter uma key
 * boa vinda do ambiente. O aviso nunca carrega o valor da key.
 */
export function resolveClariceHeaders(env) {
  const key = (env[CLARICE_API_KEY_KEY] ?? "").trim();
  if (!key) {
    return {
      headers: {},
      warning:
        `[clarice-headers] ${CLARICE_API_KEY_KEY} ausente no .env do projeto (o ambiente de um headersHelper ` +
        `vem sem vars com KEY no nome) — sem header dinâmico; vale o \`\${${CLARICE_API_KEY_KEY}}\` estático do .mcp.json. ` +
        `Pra não depender dele, rode \`npm run sync-env\` (Doppler) ou adicione a key ao .env (ver docs/setup.md).`,
    };
  }
  if (/[\r\n]/.test(key)) {
    return {
      headers: {},
      warning:
        `[clarice-headers] ${CLARICE_API_KEY_KEY} contém quebra de linha — confira o .env. ` +
        `Sem header dinâmico; vale o estático do .mcp.json.`,
    };
  }
  return { headers: { [CLARICE_MCP_HEADER]: key } };
}

/**
 * Monta o spawn. `.cmd`/`.bat` no Windows não podem ser spawnados sem shell
 * (Node com o patch do CVE-2024-27980 recusa com EINVAL) — passa pelo
 * `cmd.exe` com o caminho entre aspas. Args aqui são sempre constantes
 * nossas (sem entrada externa).
 */
export function buildSpawnSpec(command, args, { platform = process.platform, env = process.env } = {}) {
  if (platform === "win32" && /\.(cmd|bat)$/i.test(command)) {
    const line = [`"${command}"`, ...args.map((a) => (/[\s"]/.test(a) ? `"${a}"` : a))].join(" ");
    return {
      command: env.ComSpec ?? env.COMSPEC ?? "cmd.exe",
      args: ["/d", "/s", "/c", `"${line}"`],
      options: { windowsVerbatimArguments: true },
    };
  }
  return { command, args, options: {} };
}

/**
 * Carrega do `.env` só `keys`, faz merge sem sobrescrever o ambiente e
 * devolve também as chaves divergentes (pra aviso em stderr, sem valor).
 * Lança `EnvFileReadError` se o `.env` existe mas é ilegível.
 */
export function envWithProjectKeys(keys, { root = PROJECT_ROOT, env = process.env, readFile = readEnvFile } = {}) {
  const fileVars = pickKeys(readFile(join(root, ".env")), keys);
  return { env: mergeEnvNoOverride(env, fileVars), divergent: divergentKeys(env, fileVars) };
}

/**
 * Cola dos entrypoints: carrega o env, avisa divergências (nome da chave,
 * nunca o valor) e converte `EnvFileReadError` em stderr + exit 1.
 */
export function loadEnvOrExit(keys) {
  try {
    const { env, divergent } = envWithProjectKeys(keys);
    for (const k of divergent) {
      process.stderr.write(`[mcp-wrapper] ${k}: ambiente e .env divergem — usando o do ambiente\n`);
    }
    return env;
  } catch (err) {
    if (!(err instanceof EnvFileReadError)) throw err;
    process.stderr.write(err.message + "\n");
    process.exit(1);
  }
}

/**
 * Cola com o processo real: spawn com stdio herdado, repassa sinais e o
 * código de saída. Só stderr para diagnóstico.
 *
 * Limite no Windows: o harness encerra o wrapper via TerminateProcess, que
 * não roda handler de sinal nenhum — o repasse abaixo não acontece e o filho
 * (ou o neto, quando há `cmd.exe` no meio) não é morto por nós. Ele termina
 * sozinho quando o stdin herdado fecha (EOF), que é como servidor MCP stdio
 * encerra. Por isso o guard `!child.killed` só existe no win32 (lá `kill`
 * é TerminateProcess e repetir não acrescenta nada); fora dele, todo sinal
 * recebido é repassado.
 */
export function launch(spec, env) {
  const child = spawn(spec.command, spec.args, { stdio: "inherit", env, ...spec.options });
  const forward = (sig) => {
    if (process.platform === "win32" && child.killed) return;
    child.kill(sig);
  };
  process.on("SIGINT", () => forward("SIGINT"));
  process.on("SIGTERM", () => forward("SIGTERM"));
  child.on("error", (err) => {
    process.stderr.write(`[mcp-wrapper] falha ao iniciar ${spec.command}: ${err.message}\n`);
    process.exit(1);
  });
  child.on("exit", (code, signal) => {
    process.exit(code ?? (signal ? 1 : 0));
  });
  return child;
}
