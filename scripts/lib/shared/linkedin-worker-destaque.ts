/**
 * scripts/lib/shared/linkedin-worker-destaque.ts (movido de
 * `publish-artigo-especial-linkedin.ts` no #16524)
 *
 * Espelho do regex de validação do Worker LinkedIn (`QUEUE_DESTAQUE_RE` em
 * `workers/linkedin-cron/src/index.ts`, handler `/queue`), para falhar ANTES
 * do dispatch em vez de descobrir via HTTP 400 no meio da sequência (o 400
 * derruba a página no fallback Make, que publica na hora). Não cobre `um` e
 * `shorts`, que o Worker aceita e os consumidores daqui não enviam.
 */
export const WORKER_DESTAQUE_RE = /^(d[123]|weekly(-[a-z]+)?|especial(-[a-z]+)?)$/;
