// #16277: os scripts de imagem por API paga (gemini, openai, cloudflare) só
// rodam com opt-in explícito na linha de comando. A pipeline nunca passa esta
// flag; o último recurso (#17649) usa a própria, aceita só pelo gemini-image.js.
// Sem variável de ambiente de propósito: ela vazaria para toda sessão.
export const ALLOW_PAID_FLAG = '--allow-paid-api';
// #17649: só quem confirmou a falha de todos os geradores anteriores a passa.
export const PIPELINE_LAST_RESORT_FLAG = '--pipeline-last-resort';

/**
 * Devolve os argumentos sem a flag; sem a flag, sai com exit 3 antes de
 * qualquer chamada de rede.
 */
export function requirePaidImageOptIn(argv, script, exit = process.exit, log = console.error, extraFlags = []) {
  const accepted = [ALLOW_PAID_FLAG, ...extraFlags];
  if (!accepted.some((f) => argv.includes(f))) {
    log(`${script}: API paga de imagem recusada (#16277). Toda imagem sai por assinatura (scripts/codex-image.js ou scripts/antigravity-image.js). Uso manual pago: repetir com ${ALLOW_PAID_FLAG}.`);
    exit(3);
  }
  return argv.filter((a) => !accepted.includes(a));
}
