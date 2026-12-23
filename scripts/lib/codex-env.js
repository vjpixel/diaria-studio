// Ambiente dos subprocessos do Codex CLI (#16566): imagem e carrossel
// (`scripts/codex-image.js`), monitor GEO (`scripts/lib/geo-codex-provider.ts`)
// e as sondas de login do preflight e do rodízio.
import { ALLOWED_ENV_VARS } from './antigravity-env.js';

/**
 * O prompt leva texto de terceiros e a consulta GEO faz busca web ao vivo, então
 * o ambiente é uma lista do que PASSA, como no `agy` (#16294): nenhuma chave do
 * `.env` nem roteamento de API paga (`OPENAI_*`, `CODEX_API_KEY`, #5608) chega
 * ao subprocesso. Além da lista do `agy`, entram o perfil do Codex
 * (`CODEX_HOME`), certificado e proxy, e variáveis de sistema sem credencial que
 * o CLI ou o shell que ele abre podem ler no Linux e no Windows.
 */
export const CODEX_ALLOWED_ENV_VARS = [
  ...ALLOWED_ENV_VARS,
  'CODEX_HOME', 'CODEX_CA_CERTIFICATE', 'NODE_EXTRA_CA_CERTS', 'ALL_PROXY',
  'HOSTNAME', 'LANGUAGE', 'LC_MESSAGES', 'COLORTERM', 'XDG_STATE_HOME', 'XDG_DATA_DIRS', 'XDG_CONFIG_DIRS',
  'PSMODULEPATH', 'LOGONSERVER', 'SESSIONNAME', 'PROCESSOR_IDENTIFIER', 'PROCESSOR_LEVEL',
  'PROCESSOR_REVISION', 'DRIVERDATA', 'USERDOMAIN_ROAMINGPROFILE',
];

export function sanitizedCodexEnv(env) {
  // Nome de variável não diferencia maiúsculas no Windows (`Path`, `SystemRoot`).
  return Object.fromEntries(Object.entries(env).filter(([k]) => CODEX_ALLOWED_ENV_VARS.includes(k.toUpperCase())));
}
