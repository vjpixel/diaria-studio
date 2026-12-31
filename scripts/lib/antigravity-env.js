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
  // Em sessão SSH o `agy` só lê o token em arquivo se souber que está em SSH; sem isto, "authentication required".
  'SSH_CONNECTION',
];

export function sanitizedEnv(env) {
  // Nome de variável não diferencia maiúsculas no Windows (`Path`, `SystemRoot`).
  return Object.fromEntries(Object.entries(env).filter(([k]) => ALLOWED_ENV_VARS.includes(k.toUpperCase())));
}

/**
 * #16382: o que barra leitura fora da pasta de trabalho é o `deny`; tirar
 * `--dangerously-skip-permissions` sozinho não basta (o modo `auto` lê igual).
 * `read_file` negado também nega escrita, e subagentes herdam as regras. A
 * geração de imagem não passa por nenhuma delas.
 */
export const DENY_RULES = ['read_file(*)', 'command(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)'];

/**
 * Onde o `agy` guarda a credencial quando não usa o cofre do sistema, relativo
 * ao HOME. Nomes relatados por ferramentas de terceiros, não por documentação
 * do Google (#16382); no Windows e em sessão com cofre, nenhum deles existe e a
 * autenticação não depende do HOME.
 */
export const AGY_CREDENTIAL_FILES = [
  '.gemini/antigravity-cli/antigravity-oauth-token',
  '.gemini/antigravity-cli/antigravity-oauth-token-unified',
  // Sem este, o token unificado não basta: "authentication timed out" (Linux, agy 1.6.4).
  '.gemini/antigravity-cli/antigravity-oauth-token-unified-session',
  '.gemini/jetski-standalone-oauth-token',
];

/**
 * Marcador vazio que faz o `agy` buscar o login no cofre do sistema. Sem ele no
 * HOME isolado, a máquina logada responde "Authentication required" (medido no
 * Windows, agy 1.6.4, #16604). Recriado vazio: nada do perfil é copiado.
 */
export const AGY_SESSION_MARKER = '.gemini/antigravity-unified-session';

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
        const note = path.basename(dir).startsWith(HOME_PREFIX) ? ' (pode conter cópia da credencial)' : '';
        console.error(`[aviso] pasta temporária do agy não removida${note}: ${dir}: ${error.message}`);
        return false;
      }
      sleepSync(100);
    }
  }
}

/** Limpezas das pastas ainda em disco neste processo; um sinal tem de rodar todas. */
const pending = new Set();
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
/** Prazo da nova tentativa de uma pasta que já gastou o prazo inteiro (#16501). */
const LAST_CHANCE_MS = 200;

function cleanupAll() {
  // Mais nova primeiro: o HOME (com a credencial) não espera o prazo de uma pasta presa registrada antes.
  for (const cleanup of [...pending].reverse()) cleanup();
}

function removeSignalListeners() {
  for (const s of SIGNALS) process.removeListener(s, onSignal);
}

function onSignal(signal) {
  cleanupAll();
  // Sem os nossos listeners, o sinal repassado volta a ter o efeito padrão.
  removeSignalListeners();
  process.kill(process.pid, signal);
}

/**
 * Um conjunto só de listeners, presente enquanto houver pasta por apagar. Os de
 * sinal saem com atraso: um sinal recebido durante trecho síncrono
 * (`spawnSync`) só chega ao JS no próximo giro do event loop, e remover o
 * último listener antes disso o descarta (#16501). Dois `setImmediate` garantem
 * uma fase de poll no meio. Nunca remover e recolocar, pelo mesmo motivo.
 */
function syncListeners() {
  process.removeListener('exit', cleanupAll);
  if (!pending.size) {
    setImmediate(() => setImmediate(() => { if (!pending.size) removeSignalListeners(); }));
    return;
  }
  process.on('exit', cleanupAll);
  for (const s of SIGNALS) {
    if (!process.listeners(s).includes(onSignal)) process.on(s, onSignal);
  }
}

/**
 * Registra uma pasta temporária para ser apagada e devolve o `cleanup` dela, que
 * nunca lança; o chamador tem de chamá-la em qualquer saída. Se ela falhar, a
 * saída do processo e os sinais de término tentam de novo, com prazo curto.
 */
export function trackTempDir(dir, { rm, retryMs = 2000 } = {}) {
  let failed = false;
  function cleanup() {
    // Aviso só na 1ª falha: repetido na saída, empurraria a causa real para fora do run-log.
    const removed = removeDirBestEffort(dir, {
      rm, retryMs: failed ? Math.min(retryMs, LAST_CHANCE_MS) : retryMs, quiet: failed,
    });
    failed = !removed;
    if (removed) {
      pending.delete(cleanup);
      syncListeners();
    }
    return removed;
  }
  pending.add(cleanup);
  syncListeners();
  return cleanup;
}

/**
 * Onde fica a pasta de trabalho do agente com imagem, ou `undefined` onde a
 * restrição de leitura não foi medida. Precisa de poucos irmãos em cada nível
 * (a lista de `denyAllBut` cabe num argumento) e de ficar fora das pastas que
 * ganham arquivo novo durante a chamada, porque o que nasce depois das regras
 * fica legível. No Windows, `Public` deixa o perfil e o `%TEMP%` (com a cópia
 * da credencial) negados por inteiro (#18006).
 */
export function agyImageCwdBase(platform = process.platform, env = process.env) {
  if (platform === 'linux') return '/dev/shm';
  if (platform === 'win32') return path.win32.join(env.PUBLIC || 'C:\\Users\\Public', 'diaria-agy-img');
  return undefined;
}

const HOME_PREFIX = 'agy-home-';
/** Valor local, só para o `agy` se achar em SSH (#17753). */
export const AGY_FAKE_SSH_CONNECTION = '127.0.0.1 1 127.0.0.1 22';
/** HOME isolado e pastas de trabalho das chamadas do `agy` (imagem, tópicos, agente, pergunta avulsa). */
const SWEPT_PREFIXES = [HOME_PREFIX, 'antigravity-img-', 'agy-topic-', 'agy-agent-', 'agy-ask-'];
/** Idade pelo mtime da raiz, que só muda quando algo é criado ou apagado direto nela; o maior timeout do `agy` é de minutos. */
const STALE_HOME_MS = 24 * 60 * 60 * 1000;

/**
 * #17689/#17721: apaga pastas do `agy` que ficaram de execuções anteriores (processo
 * morto à força não roda `cleanup`). Calada e sem insistir: outra execução tenta de novo.
 */
export function sweepStaleHomes({ tmpDir = os.tmpdir(), now = Date.now() } = {}) {
  let names;
  try { names = fs.readdirSync(tmpDir); } catch { return; }
  for (const name of names) {
    if (!SWEPT_PREFIXES.some((prefix) => name.startsWith(prefix))) continue;
    const dir = path.join(tmpDir, name);
    try {
      const stat = fs.lstatSync(dir);
      if (stat.isDirectory() && now - stat.mtimeMs > STALE_HOME_MS) fs.rmSync(dir, { recursive: true, force: true });
    } catch { /* presa ou de outro usuário */ }
  }
}

/**
 * HOME descartável para o subprocesso `agy` (#16382): só a credencial dele
 * entra. Link simbólico, para a renovação de token ir ao arquivo original; sem
 * permissão de criar link (Windows), cópia 600 que nunca é escrita de volta.
 * `cleanup` (de `trackTempDir`) apaga o diretório: o link, nunca o alvo.
 */
export function createIsolatedHome(env, { symlink = fs.symlinkSync, rm, retryMs, tmpDir, platform = process.platform } = {}) {
  const realHome = env.HOME || env.USERPROFILE || os.homedir();
  // A suíte não apaga nada da pasta temporária real; o teste passa a sua.
  if (tmpDir || !(process.env.NODE_TEST_CONTEXT || process.env.DIARIA_TEST_SUITE)) {
    sweepStaleHomes({ tmpDir });
    // O agente com imagem trabalha fora da pasta temporária.
    const imageBase = agyImageCwdBase();
    if (!tmpDir && imageBase) sweepStaleHomes({ tmpDir: imageBase });
  }
  const home = fs.mkdtempSync(path.join(tmpDir ?? os.tmpdir(), HOME_PREFIX));
  const cleanup = trackTempDir(home, { rm, retryMs });
  let tokenFile = false;
  try {
    for (const rel of AGY_CREDENTIAL_FILES) {
      const source = path.join(realHome, rel);
      if (!fs.existsSync(source)) continue;
      tokenFile = true;
      const target = path.join(home, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      try {
        symlink(source, target);
      } catch {
        fs.copyFileSync(source, target);
        fs.chmodSync(target, 0o600);
      }
    }
    if (fs.existsSync(path.join(realHome, AGY_SESSION_MARKER))) {
      const marker = path.join(home, AGY_SESSION_MARKER);
      fs.mkdirSync(path.dirname(marker), { recursive: true, mode: 0o700 });
      fs.writeFileSync(marker, '', { mode: 0o600 });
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
    // #17689: sem isto o `agy` deixa um `--bg-updater` vivo que segura o HOME e o
    // cwd no Windows (EPERM). Não documentada; medida no agy 1.6.4.
    AGY_CLI_DISABLE_AUTO_UPDATE: '1',
  });
  // #17753: no Linux, timer e systemd não têm SSH_CONNECTION, e sem ela o `agy` ignora o token em arquivo.
  // Só a presença conta; o valor é local e não aponta para conexão nenhuma (medido no `300`, agy 1.6.5).
  if (platform === 'linux' && tokenFile && !isolated.SSH_CONNECTION) isolated.SSH_CONNECTION = AGY_FAKE_SSH_CONNECTION;
  return { home, env: isolated, cleanup };
}

/** Variáveis que apontam para o perfil real e são trocadas pelo HOME isolado. */
const HOME_VARS = ['HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME'];
