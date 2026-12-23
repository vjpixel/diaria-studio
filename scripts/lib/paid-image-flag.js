// #16277: os scripts de imagem por API paga (gemini, openai, cloudflare) só
// rodam com opt-in explícito na linha de comando. A pipeline nunca passa a flag.
// Sem variável de ambiente de propósito: ela vazaria para toda sessão.
export const ALLOW_PAID_FLAG = '--allow-paid-api';

/**
 * Devolve os argumentos sem a flag; sem a flag, sai com exit 3 antes de
 * qualquer chamada de rede.
 */
export function requirePaidImageOptIn(argv, script, exit = process.exit, log = console.error) {
  if (!argv.includes(ALLOW_PAID_FLAG)) {
    log(`${script}: API paga de imagem recusada (#16277). Toda imagem sai por assinatura (scripts/codex-image.js ou scripts/antigravity-image.js). Uso manual pago: repetir com ${ALLOW_PAID_FLAG}.`);
    exit(3);
  }
  return argv.filter((a) => a !== ALLOW_PAID_FLAG);
}
