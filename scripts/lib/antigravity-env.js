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

/**
 * HOME descartável para o subprocesso `agy` (#16382): só a credencial dele
 * entra. Link simbólico, para a renovação de token ir ao arquivo original; sem
 * permissão de criar link (Windows), cópia 600 que nunca é escrita de volta.
 * `cleanup` apaga o diretório (o link, nunca o alvo); o chamador tem de chamá-la
 * em qualquer saída. Um sinal de término também limpa, antes de repassá-lo.
 */
export function createIsolatedHome(env, { symlink = fs.symlinkSync } = {}) {
  const realHome = env.HOME || env.USERPROFILE || os.homedir();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-home-'));
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  const onSignal = (signal) => {
    cleanup();
    process.kill(process.pid, signal);
  };
  function cleanup() {
    for (const s of signals) process.removeListener(s, onSignal);
    process.removeListener('exit', cleanup);
    // No Windows um processo recém-morto ainda segura a pasta por um instante.
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  for (const s of signals) process.once(s, onSignal);
  process.once('exit', cleanup);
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
