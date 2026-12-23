// Ambiente do subprocesso `agy`, compartilhado pela geração
// (`scripts/antigravity-image.js`) e pela sonda do preflight (#16294).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
/**
 * O prompt do `agy` leva texto de terceiros (descrição da Wikimedia). Por isso o ambiente é uma lista do que
 * PASSA, não do que sai: nenhuma chave do `.env` (Kit, Brevo, Cloudflare...)
 * nem roteamento de API paga chega ao subprocesso, inclusive as futuras.
 */
export const ALLOWED_ENV_VARS = [
  'PATH', 'PATHEXT', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA',
  'PROGRAMDATA', 'ALLUSERSPROFILE', 'PUBLIC', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432',
  'COMMONPROGRAMFILES', 'COMMONPROGRAMFILES(X86)', 'COMMONPROGRAMW6432', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'OS',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'USERNAME', 'USERDOMAIN', 'COMPUTERNAME',
  'TEMP', 'TMP', 'TMPDIR', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TERM',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS',
];

export function sanitizedEnv(env) {
  // Nome de variável não diferencia maiúsculas no Windows (`Path`, `SystemRoot`).
  return Object.fromEntries(Object.entries(env).filter(([k]) => ALLOWED_ENV_VARS.includes(k.toUpperCase())));
}

/**
 * Onde o `agy` guarda a credencial quando não usa o cofre do sistema, relativo
 * ao HOME. Nomes relatados por ferramentas de terceiros, não por documentação
 * do Google (#16382); no Windows e em sessão com cofre, nenhum deles existe e a
 * autenticação não depende do HOME.
 */
export const AGY_CREDENTIAL_FILES = [
  '.gemini/antigravity-cli/antigravity-oauth-token',
  '.gemini/antigravity-cli/antigravity-oauth-token-unified',
  '.gemini/jetski-standalone-oauth-token',
];

/** Pausa síncrona: a limpeza também roda em `exit` e em sinal, onde `await` não serve. */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Apaga um diretório temporário sem nunca lançar: uma falha de limpeza não pode
 * descartar imagem já gravada nem esconder o erro real (#16273, #16382). No
 * Windows, pasta que é cwd de um processo recém-morto dá EPERM por instantes; o
 * `maxRetries` do `rmSync` não teve efeito nesse caso, daí o laço próprio.
 * Devolve `false` (com aviso no stderr) se não conseguiu dentro de `retryMs`.
 */
export function removeDirBestEffort(dir, { rm = fs.rmSync, retryMs = 2000, quiet = false } = {}) {
  const deadline = Date.now() + retryMs;
  for (;;) {
    try {
      rm(dir, { recursive: true, force: true });
      return true;
    } catch (error) {
      if (Date.now() >= deadline) {
        if (quiet) return false;
        const note = path.basename(dir).startsWith('agy-home-') ? ' (pode conter cópia da credencial)' : '';
        console.error(`[aviso] pasta temporária do agy não removida${note}: ${dir}: ${error.message}`);
        return false;
      }
      sleepSync(100);
    }
  }
}

/** Limpezas dos HOMEs ainda em disco neste processo; um sinal tem de rodar todas. */
const pending = new Set();
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];

function cleanupAll() {
  for (const cleanup of [...pending]) cleanup();
}

function onSignal(signal) {
  cleanupAll();
  // Sem os nossos listeners, o sinal repassado volta a ter o efeito padrão.
  for (const s of SIGNALS) process.removeListener(s, onSignal);
  process.kill(process.pid, signal);
}

/** Um conjunto só de listeners, presente enquanto houver pasta por apagar. */
function syncListeners() {
  for (const s of SIGNALS) process.removeListener(s, onSignal);
  process.removeListener('exit', cleanupAll);
  if (!pending.size) return;
  for (const s of SIGNALS) process.on(s, onSignal);
  process.on('exit', cleanupAll);
}

/**
 * HOME descartável para o subprocesso `agy` (#16382): só a credencial dele
 * entra. Link simbólico, para a renovação de token ir ao arquivo original; sem
 * permissão de criar link (Windows), cópia 600 que nunca é escrita de volta.
 * `cleanup` apaga o diretório (o link, nunca o alvo) e nunca lança; o chamador
 * tem de chamá-la em qualquer saída. Se ela falhar, a saída do processo e os
 * sinais de término tentam de novo.
 */
export function createIsolatedHome(env, { symlink = fs.symlinkSync, rm, retryMs } = {}) {
  const realHome = env.HOME || env.USERPROFILE || os.homedir();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-home-'));
  let warned = false;
  function cleanup() {
    // Aviso só na 1ª falha: repetido na saída, empurraria a causa real para fora do run-log.
    const removed = removeDirBestEffort(home, { rm, retryMs, quiet: warned });
    warned = !removed;
    if (removed) {
      pending.delete(cleanup);
      syncListeners();
    }
    return removed;
  }
  pending.add(cleanup);
  syncListeners();
  try {
    for (const rel of AGY_CREDENTIAL_FILES) {
      const source = path.join(realHome, rel);
      if (!fs.existsSync(source)) continue;
      const target = path.join(home, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      try {
        symlink(source, target);
      } catch {
        fs.copyFileSync(source, target);
        fs.chmodSync(target, 0o600);
      }
    }
  } catch (error) {
    cleanup();
    throw error;
  }
  const isolated = Object.fromEntries(Object.entries(env).filter(([k]) => !HOME_VARS.includes(k.toUpperCase())));
  Object.assign(isolated, {
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
  });
  return { home, env: isolated, cleanup };
}

/** Variáveis que apontam para o perfil real e são trocadas pelo HOME isolado. */
const HOME_VARS = ['HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME'];
