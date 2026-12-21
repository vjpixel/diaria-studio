/**
 * scripts/lib/shared/apoiador-links.ts (#15950)
 *
 * Merge tag dos links de ENTREGA dos e-mails de bônus (Manual de Bolso, convite
 * da Hora Prática) para o token único do apoiador. Complementa o rodapé
 * (`buildApoioPrefFooterHtml`), que já usa o `apoiador_token`.
 *
 * Durante a compatibilidade (links e campos antigos continuam valendo), o link
 * leva o token único quando o assinante o tem e cai no `apoio_token` quando
 * não: um único `href` por destinatário, nunca `?t=` vazio. O gate de
 * `retrospectiva.diar.ia.br` resolve os dois (o `apoiador_token` pela entrada
 * reversa `apoiadortoken:` no `ALLOWLIST`, o `apoio_token` pela `apoiotoken:`).
 *
 * Módulo PURO e worker-safe (`lib/shared/`, #2747). Arquivo à parte de
 * `apoiador-token.ts` e `apoio-gate-token.ts` de propósito: não muda a API
 * pública deles.
 */
import { APOIADOR_TOKEN_KIT_FIELD } from "./apoiador-token.ts";
import { APOIO_GATE_TOKEN_KIT_FIELD } from "./apoio-gate-token.ts";

/** Merge tag Liquid: `apoiador_token` quando preenchido, senão `apoio_token`. */
export const APOIADOR_OU_GATE_MERGE_TAG =
  `{% if subscriber.${APOIADOR_TOKEN_KIT_FIELD} != blank %}{{ subscriber.${APOIADOR_TOKEN_KIT_FIELD} }}` +
  `{% else %}{{ subscriber.${APOIO_GATE_TOKEN_KIT_FIELD} }}{% endif %}`;
