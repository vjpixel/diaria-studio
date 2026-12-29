/**
 * test-suite-preload.mjs (#16506)
 *
 * Barreira da suíte de testes, pré-carregada (`--import`, via `NODE_OPTIONS`)
 * em TODO processo Node que o `scripts/run-tests.ts` dispara, inclusive netos
 * (`tsx`, `npx`, scripts chamados pelos testes). Só age com a marca
 * `DIARIA_TEST_SUITE=1`, que ninguém fora da suíte define.
 *
 * Sob a marca:
 *  - rede: conexão TCP/TLS (logo `fetch`, `http`, `https`) só para host local;
 *  - `data/` do checkout (e do checkout principal, num worktree): escrita
 *    recusada;
 *  - `.env` desses checkouts: invisível (`existsSync` falso, leitura ENOENT)
 *    e escrita recusada (#16618);
 *  - credencial OAuth: diretório de segredos e cache de token apontam para
 *    pastas vazias temporárias, e a cópia antiga em `data/` fica invisível como
 *    o `.env` (#17646);
 *  - filho criado com `env` próprio herda a marca e este preload.
 *
 * Com `DIARIA_TEST_CLOCK_OFFSET_DAYS`, o relógio anda adiantado (#17822).
 *
 * É `.mjs` sem dependência: roda antes do loader do `tsx`.
 *
 * Arquivo avulso passa pela mesma barreira com `npm run test:file` (#16618).
 *
 * `DIARIA_TEST_SUITE_LOG=<arquivo>` registra cada recusa (diagnóstico de qual
 * teste ainda tenta sair do isolamento, mesmo quando o código engole o erro).
 */
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join, resolve, sep, win32 } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** #17822: dias que o relógio dos processos da suíte anda à frente. */
export const CLOCK_OFFSET_ENV = "DIARIA_TEST_CLOCK_OFFSET_DAYS";
export const TEST_SUITE_ENV = "DIARIA_TEST_SUITE";
/** Arquivo de teste que originou a árvore de processos (para a mensagem de recusa). */
export const TEST_SUITE_FILE_ENV = "DIARIA_TEST_SUITE_FILE";
export const TEST_SUITE_LOG_ENV = "DIARIA_TEST_SUITE_LOG";
/** URL do preload de quem abriu a suíte; os descendentes herdam. */
export const TEST_SUITE_PRELOAD_ENV = "DIARIA_TEST_SUITE_PRELOAD";
/** Raiz temporária das pastas vazias de segredo e cache; os descendentes herdam (#17646). */
export const TEST_SUITE_EMPTY_DIR_ENV = "DIARIA_TEST_SUITE_EMPTY_DIR";

const SELF = pathToFileURL(fileURLToPath(import.meta.url)).href;
// A raiz protegida é a do checkout que abriu a suíte. Uma cópia deste módulo
// (teste que copia `scripts/` para um tmpdir) não se instala nem protege a
// própria raiz: tudo abaixo deriva do original.
// A variável só vale junto da marca: exportada solta num shell, apontaria a
// barreira para outro checkout e deixaria este aberto (#16618).
const inheritedPreload = (env) => (env[TEST_SUITE_ENV] === "1" ? env[TEST_SUITE_PRELOAD_ENV] : undefined);
const ORIGINAL = inheritedPreload(process.env) || SELF;
const HERE = fileURLToPath(ORIGINAL);
const ROOT = resolve(dirname(HERE), "..", "..");
export const PRELOAD_IMPORT_FLAG = `--import=${ORIGINAL}`;
export const EMPTY_DOTENV_PATH = join(dirname(HERE), "test-suite.empty");

let ownEmptyDir;

/** Uma raiz por árvore de processos, criada por quem abre a suíte e apagada na saída dele. */
function emptyDir(env) {
  const inherited = [env, process.env].find((e) => e[TEST_SUITE_ENV] === "1" && e[TEST_SUITE_EMPTY_DIR_ENV]);
  if (inherited) return inherited[TEST_SUITE_EMPTY_DIR_ENV];
  if (!ownEmptyDir) {
    const dir = fs.mkdtempSync(join(os.tmpdir(), "diaria-suite-sem-credencial-"));
    for (const sub of ["config", "cache"]) fs.mkdirSync(join(dir, sub));
    process.once("exit", () => {
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      } catch (e) {
        process.stderr.write(`[suíte] sobrou ${dir}: ${e.code}\n`); // não muda o código de saída
      }
    });
    ownEmptyDir = dir;
  }
  return ownEmptyDir;
}

/**
 * `DIARIA_SECRETS_DIR` (credenciais OAuth, `secret-files.ts`) e `XDG_CACHE_HOME`
 * (cache do access token, `google-auth.ts`) vazios por padrão (#17646). Valor
 * do shell de quem abre a suíte é descartado; o que um teste passa de dentro
 * dela é respeitado.
 */
function emptySecretsEnv(env) {
  const insideSuite = env[TEST_SUITE_ENV] === "1" || process.env[TEST_SUITE_ENV] === "1";
  const root = emptyDir(env);
  return {
    [TEST_SUITE_EMPTY_DIR_ENV]: root,
    DIARIA_SECRETS_DIR: (insideSuite && env.DIARIA_SECRETS_DIR) || join(root, "config"),
    XDG_CACHE_HOME: (insideSuite && env.XDG_CACHE_HOME) || join(root, "cache"),
  };
}

/**
 * Ambiente com a barreira: marca, `dotenv` apontado para arquivo vazio, pastas
 * vazias de segredo e cache, e o preload somado ao `NODE_OPTIONS` existente.
 * Não remove credencial (isso é do `run-tests.ts`: um teste pode passar
 * credencial fictícia ao próprio filho).
 */
export function withTestSuiteBarrier(env) {
  const current = env.NODE_OPTIONS ?? "";
  const preload = inheritedPreload(env) || ORIGINAL;
  const flag = `--import=${preload}`;
  return {
    ...env,
    ...emptySecretsEnv(env),
    // #17822: filho com `env` próprio continua no relógio adiantado.
    ...(process.env[CLOCK_OFFSET_ENV] && env[CLOCK_OFFSET_ENV] === undefined
      ? { [CLOCK_OFFSET_ENV]: process.env[CLOCK_OFFSET_ENV] }
      : {}),
    [TEST_SUITE_ENV]: "1",
    [TEST_SUITE_PRELOAD_ENV]: preload,
    DOTENV_CONFIG_PATH: env.DOTENV_CONFIG_PATH ?? EMPTY_DOTENV_PATH,
    NODE_OPTIONS: current.includes(flag) ? current : `${current} ${flag}`.trim(),
  };
}

/** Host local (servidor de teste). Vazio/ausente conta como local, como no `net.connect`. */
export function isLocalHost(host) {
  if (host === undefined || host === null || host === "") return true;
  const h = String(host).toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  return (
    h === "localhost" ||
    h.endsWith(".localhost") ||
    h === "::1" ||
    h === "::" ||
    h === "0.0.0.0" ||
    /^(::ffff:)?127(\.\d{1,3}){3}$/.test(h)
  );
}

/** Checkout principal quando `root` é um worktree vinculado (`.git` é arquivo). */
function mainCheckoutOf(root) {
  try {
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(join(root, ".git"), "utf8"));
    if (!m) return null;
    const gitdir = resolve(root, m[1]);
    const marker = `${sep}.git${sep}worktrees${sep}`;
    const at = gitdir.indexOf(marker);
    return at === -1 ? null : gitdir.slice(0, at);
  } catch {
    return null; // `.git` é diretório (checkout principal) ou não existe
  }
}

const fold = (p) => (process.platform === "win32" ? p.toLowerCase() : p);

/**
 * Alvo real de `p`, ou `null`. No Windows só lê o link, que fica no disco local:
 * `realpath` abre o alvo a partir da raiz de `H:`, e o driver do Google Drive às
 * vezes não devolve essa abertura (#17142, #17681). O preço: um segundo link já
 * no outro disco não é seguido, e o alvo final dele fica fora da barreira.
 */
export function linkTarget(p, { platform = process.platform, readlink = fs.readlinkSync, realpath = fs.realpathSync } = {}) {
  if (platform === "win32") {
    let at = p;
    for (let i = 0; i < 8; i++) {
      let target;
      try {
        target = win32.resolve(win32.dirname(at), String(readlink(at)).replace(/^\\\\\?\\/, "")).replace(/\\$/, "");
      } catch {
        break; // não é link (ou não existe)
      }
      at = target;
      // link para link só se segue no mesmo disco: ler o de fora já o abriria
      if (win32.parse(at).root.toLowerCase() !== win32.parse(p).root.toLowerCase()) return at;
    }
  }
  try {
    return realpath(p);
  } catch {
    return null;
  }
}

/** `data/` deste checkout e do principal, com os alvos reais (junção do Drive). */
function realDataDirs(roots) {
  return roots.flatMap((r) => [join(r, "data"), linkTarget(join(r, "data"))]).filter(Boolean).map(fold);
}

const checkoutRoots = () => [ROOT, mainCheckoutOf(ROOT)].filter(Boolean);

/** Caminho absoluto comparável, ou `null` quando não é caminho (descritor, URL inválida). */
function asPath(p) {
  try {
    if (p instanceof URL) return fold(fileURLToPath(p));
    if (typeof p === "string" || Buffer.isBuffer(p)) return fold(resolve(String(p)));
  } catch {
    return null;
  }
  return null;
}

const isUnder = (abs, dirs) => abs !== null && dirs.some((d) => abs === d || abs.startsWith(d + sep));

/** O caminho cai no `data/` real? Para gravador nativo (SQLite), que não passa pelo `fs`. */
export function isRealDataPath(p) {
  return isUnder(asPath(p), realDataDirs(checkoutRoots()));
}

const INSTALLED = Symbol.for(`diaria.testSuiteBarrier:${ROOT}`);

/** Troca `holder[key]` preservando `realpath.native`, `util.promisify.custom` etc. */
function wrap(holder, key, make) {
  const original = holder[key];
  if (typeof original !== "function") return;
  const wrapped = make(original);
  // Leva também as propriedades não enumeráveis.
  const { length: _l, name: _n, prototype: _p, ...extras } = Object.getOwnPropertyDescriptors(original);
  Object.defineProperties(wrapped, extras);
  holder[key] = wrapped;
}

function install() {
  const roots = checkoutRoots();
  const dataDirs = realDataDirs(roots);
  const envFiles = new Set(roots.map((r) => fold(join(r, ".env"))));

  // Caminho antigo das credenciais (`secret-files.ts`), que o redirecionamento
  // por ambiente não cobre.
  const isLegacySecret = (p) => {
    const abs = asPath(p);
    return isUnder(abs, dataDirs) && /^\.(fb-)?credentials\./.test(basename(abs));
  };
  const isHidden = (p) => isEnvFile(p) || isLegacySecret(p);

  const argvTest = /\.test\.[cm]?[jt]s$/.test(process.argv[1] ?? "") ? process.argv[1] : null;
  if (argvTest) process.env[TEST_SUITE_FILE_ENV] = argvTest;
  const origin = () => process.env[TEST_SUITE_FILE_ENV] || process.argv[1] || "(processo sem arquivo)";

  const logPath = process.env[TEST_SUITE_LOG_ENV];
  const appendFile = fs.appendFileSync.bind(fs);
  const refuse = (what, code = "ETESTSUITE") => {
    const message = `[suíte #16506] ${what} bloqueado sob ${TEST_SUITE_ENV} — teste: ${origin()}`;
    if (logPath) {
      try {
        appendFile(logPath, `${message}\n`);
      } catch {
        // diagnóstico opcional: a recusa abaixo vale de qualquer forma
      }
    }
    return Object.assign(new Error(message), { code });
  };

  // ── rede ────────────────────────────────────────────────────────────────
  const originalConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function connect(...args) {
    // `net.createConnection` entrega os argumentos já normalizados num array.
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    let host;
    if (typeof first === "object" && first !== null) host = first.path ? undefined : first.host;
    else if (typeof first === "number" || /^\d+$/.test(String(first))) host = typeof args[1] === "string" ? args[1] : undefined;
    if (!isLocalHost(host)) throw refuse(`conexão de rede para "${host}"`);
    return originalConnect.apply(this, args);
  };

  // O `fetch` não é barrado aqui: o real passa pelo `connect` acima, e um
  // `MockAgent` do undici responde sem abrir socket. Só troca o "fetch failed"
  // genérico pela recusa, que cita o teste.
  const originalFetch = globalThis.fetch;
  if (typeof originalFetch === "function") {
    globalThis.fetch = async function fetch(input, init) {
      try {
        return await originalFetch.call(this, input, init);
      } catch (error) {
        for (let cause = error?.cause; cause; cause = cause.cause) {
          if (cause.code === "ETESTSUITE") throw cause;
        }
        throw error;
      }
    };
  }

  // ── disco ───────────────────────────────────────────────────────────────
  const inData = (p) => isUnder(asPath(p), dataDirs);
  const isEnvFile = (p) => {
    const abs = asPath(p);
    return abs !== null && envFiles.has(abs);
  };
  const exists = fs.existsSync.bind(fs);
  const writesWithFlags = (flags) =>
    typeof flags === "number"
      ? (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC)) !== 0
      : /[wa+]/.test(String(flags ?? "r"));

  // Por operação: quais argumentos são alvo de escrita, e quando a chamada é
  // inócua (não mudaria nada no disco) e por isso passa.
  const WRITE_OPS = {
    writeFile: [[0]],
    appendFile: [[0]],
    truncate: [[0]],
    mkdir: [[0], (args) => exists(args[0]) && Boolean(args[1]?.recursive)],
    rm: [[0], (args) => !exists(args[0])],
    rmdir: [[0], (args) => !exists(args[0])],
    unlink: [[0], (args) => !exists(args[0])],
    rename: [[0, 1]],
    copyFile: [[1]],
    cp: [[1]],
    symlink: [[1]],
    link: [[1]],
    open: [[0], (args) => !writesWithFlags(typeof args[1] === "function" ? "r" : args[1])],
    mkdtemp: [[0]],
    mkdtempDisposable: [[0]],
    utimes: [[0]],
    lutimes: [[0]],
    chmod: [[0]],
    lchmod: [[0]],
    chown: [[0]],
    lchown: [[0]],
  };
  // `.env` também não se escreve: ele parece ausente, e um "cria se não
  // existe" sobrescreveria o real (#16618).
  const protectedLabel = (p) => (inData(p) ? "data/" : isEnvFile(p) ? ".env" : null);
  // Um link para o `.env` deixaria escrever nele por outro nome: a origem
  // também conta. A de `symlink` é relativa ao diretório do link.
  const linkSource = (name, [from, to]) =>
    name === "symlink" && typeof from === "string" && typeof to === "string" ? resolve(dirname(to), from) : from;
  const blocked = (name, args) => {
    if (name === "link" || name === "symlink") {
      const source = linkSource(name, args);
      const what = isEnvFile(source) ? ".env real" : isLegacySecret(source) ? "credencial real" : null;
      if (what) return refuse(`${name} do ${what} (${String(args[0])})`);
    }
    const [targets, harmless] = WRITE_OPS[name];
    const hit = targets.find((i) => protectedLabel(args[i]));
    if (hit === undefined || harmless?.(args)) return null;
    return refuse(`${name} em ${protectedLabel(args[hit])} real (${String(args[hit])})`);
  };
  for (const name of Object.keys(WRITE_OPS)) {
    wrap(fs, `${name}Sync`, (original) => (...args) => {
      const error = blocked(name, args);
      if (error) throw error;
      return original(...args);
    });
    wrap(fs, name, (original) => (...args) => {
      const error = blocked(name, args);
      const callback = args[args.length - 1];
      if (error && typeof callback === "function") return void process.nextTick(callback, error);
      if (error) throw error;
      return original(...args);
    });
    wrap(fs.promises, name, (original) => async (...args) => {
      const error = blocked(name, args);
      if (error) throw error;
      return original(...args);
    });
  }
  const refuseStream = (api, path) => {
    const label = protectedLabel(path);
    if (label) throw refuse(`${api} em ${label} real (${String(path)})`);
  };
  wrap(fs, "createWriteStream", (original) => (path, options) => {
    refuseStream("createWriteStream", path);
    return original(path, options);
  });

  // Função, não `class`: bibliotecas no estilo `graceful-fs` chamam
  // `WriteStream` sem `new`, com `this` herdado do protótipo (#16618).
  wrap(fs, "WriteStream", (Original) => {
    function WriteStream(path, options) {
      refuseStream("WriteStream", path);
      if (new.target) return Reflect.construct(Original, [path, options], new.target);
      if (this instanceof WriteStream) return Reflect.apply(Original, this, [path, options]);
      return new WriteStream(path, options);
    }
    WriteStream.prototype = Original.prototype;
    return Object.setPrototypeOf(WriteStream, Original);
  });

  // ── `.env` e credencial antiga invisíveis ────────────────────────────────────────────────────
  // Leitura e consulta são desviadas para um caminho que não existe: cada API
  // dá o próprio ENOENT (callback, `throwIfNoEntry`, evento do stream).
  // Ficam de fora: a listagem do diretório e `node --env-file` (lido antes do preload).
  const hidden = (p) => (isHidden(p) ? `${asPath(p)}.oculto-na-suite-16506` : p);
  const hideFirstArg = (holder, key) =>
    wrap(holder, key, (original) => (...args) => {
      const opensToWrite = /^open/.test(key) && typeof args[1] !== "function" && writesWithFlags(args[1]);
      if (args.length && !opensToWrite) args[0] = hidden(args[0]);
      return original(...args);
    });
  for (const name of ["readFile", "stat", "lstat", "access", "open", "copyFile", "cp"]) {
    hideFirstArg(fs, name);
    hideFirstArg(fs, `${name}Sync`);
    hideFirstArg(fs.promises, name);
  }
  hideFirstArg(fs, "existsSync");
  hideFirstArg(fs, "createReadStream");
  if (typeof process.loadEnvFile === "function") {
    const loadEnvFile = process.loadEnvFile.bind(process);
    process.loadEnvFile = (path = ".env") => loadEnvFile(hidden(path));
  }

  // ── filhos com `env` próprio ────────────────────────────────────────────
  // Sem isto, `spawn(node, ..., { env: { PATH } })` nasceria sem a barreira.
  // Vale também para quem traz a marca "1" com `NODE_OPTIONS` próprio. Outro
  // valor (mesmo vazio) é saída explícita da barreira, e é respeitado.
  const wantsBarrier = (env) => env[TEST_SUITE_ENV] === undefined || env[TEST_SUITE_ENV] === "1";
  const inherit = (env) => (env && wantsBarrier(env) ? withTestSuiteBarrier(env) : env);
  const withInheritedOptions = (args) => {
    const i = args.findIndex((a, at) => at > 0 && a && typeof a === "object" && !Array.isArray(a) && a.env);
    if (i === -1) return args;
    const copy = [...args];
    copy[i] = { ...copy[i], env: inherit(copy[i].env) };
    return copy;
  };
  // Assíncronos (`spawn`, `exec`, `execFile`, `fork`, promisificados ou não)
  // passam todos por `ChildProcess.prototype.spawn`; os síncronos, não.
  const originalSpawn = childProcess.ChildProcess.prototype.spawn;
  childProcess.ChildProcess.prototype.spawn = function guardedSpawn(options) {
    const pairs = options?.envPairs;
    if (Array.isArray(pairs)) {
      const env = Object.fromEntries(pairs.map((p) => [p.slice(0, p.indexOf("=", 1)), p.slice(p.indexOf("=", 1) + 1)]));
      if (wantsBarrier(env)) {
        options = { ...options, envPairs: Object.entries(withTestSuiteBarrier(env)).map(([k, v]) => `${k}=${v}`) };
      }
    }
    return originalSpawn.call(this, options);
  };
  for (const name of ["spawnSync", "execFileSync", "execSync"]) {
    wrap(childProcess, name, (original) => (...args) => {
      return original(...withInheritedOptions(args));
    });
  }

  syncBuiltinESMExports();
}

// ── relógio adiantado (#17822) ────────────────────────────────────────────
// Acha teste que vai vencer. Preload em vez de libfaketime: sem apt nem
// LD_PRELOAD, não mexe no relógio monotônico (timers) e roda no teste local.
// Desloca `Date` sem argumento, `Date()`, `Date.now()` e, no `stat`, os
// horários de arquivo recentes: sem isso, arquivo recém-escrito pareceria ter
// N dias. Não alcança processo que não é Node (bash, git, python), o `Intl` sem
// data nem `statfs`/`opendir`.

/** Dias → ms; vazio = 0. Valor ilegível é erro: relógio real calado passaria por verde. */
export function parseClockOffsetMs(raw) {
  if (raw === undefined || raw === "") return 0;
  const days = Number(raw);
  if (!Number.isFinite(days)) throw new Error(`${CLOCK_OFFSET_ENV} inválido: ${JSON.stringify(raw)}`);
  return Math.round(days * 86_400_000);
}

function shiftDate(offset) {
  const RealDate = globalThis.Date;
  const realNow = RealDate.now.bind(RealDate);
  const now = () => realNow() + offset;
  const Shifted = new Proxy(RealDate, {
    construct: (target, args, newTarget) => Reflect.construct(target, args.length ? args : [now()], newTarget),
    apply: () => new RealDate(now()).toString(),
  });
  RealDate.now = now; // no próprio `Date`: teste que troca `Date.now` continua mandando
  RealDate.prototype.constructor = Shifted;
  globalThis.Date = Shifted;
}

const TIMES = ["atime", "mtime", "ctime", "birthtime"];
/** Só horário perto do agora REAL é "arquivo escrito nesta run" (checkout,
 *  Node, shell). Data fixada de propósito (`utimes`, `touch -d`) fica como está.
 *  Ponto cego: horário fixado a ~N dias atrás do agora adiantado. */
const RECENT_MS = 2 * 3_600_000;

function shiftFileTimes(offset, realNow) {
  const RealDate = globalThis.Date; // só para `new` com argumento
  const shiftStats = (stats) => {
    if (!stats || stats.mtimeMs === undefined) return stats; // `throwIfNoEntry: false`
    const big = typeof stats.mtimeMs === "bigint";
    for (const name of TIMES) {
      const raw = stats[`${name}Ms`];
      if (Math.abs(realNow() - Number(raw)) > RECENT_MS) continue;
      const ms = big ? raw + BigInt(offset) : raw + offset;
      const props = { [`${name}Ms`]: ms, [name]: new RealDate(Number(ms)) };
      if (big) props[`${name}Ns`] = stats[`${name}Ns`] + BigInt(offset) * 1_000_000n;
      for (const [key, value] of Object.entries(props)) {
        Object.defineProperty(stats, key, { value, writable: true, enumerable: true, configurable: true });
      }
    }
    return stats;
  };
  for (const name of ["stat", "lstat", "fstat"]) {
    wrap(fs, `${name}Sync`, (original) => (...args) => shiftStats(original(...args)));
    wrap(fs, name, (original) => (...args) => {
      const callback = args.pop();
      if (typeof callback !== "function") return original(...args, callback);
      return original(...args, (error, stats) => callback(error, error ? stats : shiftStats(stats)));
    });
    wrap(fs.promises, name, (original) => async (...args) => shiftStats(await original(...args)));
  }
  // `FileHandle` não é exportado: o `stat` é trocado em cada handle aberto.
  wrap(fs.promises, "open", (original) => async (...args) => {
    const handle = await original(...args);
    const stat = handle.stat.bind(handle);
    handle.stat = async (...options) => shiftStats(await stat(...options));
    return handle;
  });
  syncBuiltinESMExports();
}

function installClockShift(offset) {
  if (offset === 0) return;
  const realNow = Date.now.bind(Date); // antes de adiantar e de qualquer mock
  shiftDate(offset);
  shiftFileTimes(offset, realNow);
}

if (process.env[TEST_SUITE_ENV] === "1" && ORIGINAL === SELF && !globalThis[INSTALLED]) {
  globalThis[INSTALLED] = true;
  install();
  installClockShift(parseClockOffsetMs(process.env[CLOCK_OFFSET_ENV]));
}
