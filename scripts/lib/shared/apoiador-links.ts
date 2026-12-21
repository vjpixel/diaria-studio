/**
 * scripts/lib/shared/apoiador-links.ts (#15950)
 *
 * Merge tag dos links de ENTREGA dos e-mails de bônus (Manual de Bolso, convite
 * da Hora Prática). Só o rodapé (`buildApoioPrefFooterHtml`) leva o
 * `apoiador_token` de escrita; o link de conteúdo leva o token de CONTEÚDO
 * (#16024), que só lê.
 *
 * Durante a compatibilidade, o link leva o token de conteúdo quando o assinante
 * o tem e cai no `apoio_token` quando não: um único `href` por destinatário,
 * nunca `?t=` vazio. O gate de `retrospectiva.diar.ia.br` resolve os dois (o de
 * conteúdo pela entrada reversa `apoiadorconteudo:` no `ALLOWLIST`, o
 * `apoio_token` pela `apoiotoken:`).
 *
 * Módulo PURO e worker-safe (`lib/shared/`, #2747). Arquivo à parte de
 * `apoiador-token.ts` e `apoio-gate-token.ts` de propósito: não muda a API
 * pública deles.
 */
import { APOIADOR_CONTEUDO_KIT_FIELD } from "./apoiador-token.ts";
import { APOIO_GATE_TOKEN_KIT_FIELD } from "./apoio-gate-token.ts";

/**
 * Merge tag Liquid dos links de CONTEÚDO: `apoiador_conteudo_token` (só leitura)
 * quando preenchido, senão `apoio_token` (legado, também só leitura). NUNCA o
 * `apoiador_token` de escrita (#16024): link de conteúdo é encaminhável e não
 * pode gravar preferência de ninguém.
 */
export const CONTEUDO_OU_GATE_MERGE_TAG =
  `{% if subscriber.${APOIADOR_CONTEUDO_KIT_FIELD} != blank %}{{ subscriber.${APOIADOR_CONTEUDO_KIT_FIELD} }}` +
  `{% else %}{{ subscriber.${APOIO_GATE_TOKEN_KIT_FIELD} }}{% endif %}`;
