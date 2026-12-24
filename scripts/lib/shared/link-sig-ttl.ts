/**
 * link-sig-ttl.ts (#16371)
 *
 * Prazos das assinaturas por pessoa que viajam em link de e-mail (formulário do
 * onboarding e `reativar`). Puro, sem dependências.
 */

/** Validade de uma assinatura nova. */
export const LINK_SIG_TTL_SEC = 180 * 24 * 60 * 60;

/** Quem grava a assinatura no ESP reaproveita a que já está lá enquanto sobrar
 * pelo menos isto (idade de até 30 dias), para não regravar a base a cada rodada
 * e para o link de um e-mail novo não sair quase vencido. */
export const LINK_SIG_MIN_REMAINING_SEC = 150 * 24 * 60 * 60;

/** Fim da janela do formato sem validade, o dos links já enviados: mais de
 * 180 dias depois da troca. Depois disto ele é recusado. */
export const LEGACY_LINK_SIG_UNTIL = Date.parse("2027-06-30T23:59:59-03:00");
