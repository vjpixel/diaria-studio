// Ambiente do subprocesso `agy`, compartilhado pela geração
// (`scripts/antigravity-image.js`) e pela sonda do preflight (#16294).
/**
 * O `agy` roda com `--dangerously-skip-permissions` e o prompt leva texto de
 * terceiros (descrição da Wikimedia). Por isso o ambiente é uma lista do que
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
