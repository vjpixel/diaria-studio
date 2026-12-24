/**
 * scripts/lib/shared/kit-audience-verification.ts (#7659; movido de
 * `publish-artigo-especial-kit.ts` no #16524)
 *
 * Conferência do `subscriber_filter` relido de um broadcast Kit: o 2xx da
 * criação não prova que o filtro pegou, e filtro ausente é a base inteira
 * (#6126). Usado por `publish-circle-stack-email-kit.ts` e
 * `publish-claude-semanal-kit.ts`.
 */
import type { KitSubscriberFilter } from "../kit-broadcasts.ts";

export type AudienceVerification =
  | { verified: true }
  | { verified: false; reason: string }
  | { verified: null; reason: string };

/**
 * Estado da conferência como fica GRAVADO. Nomes em vez de `boolean | null`
 * porque os 3 estados não têm a mesma gravidade: `diverged` é incidente
 * acionável (rascunho possivelmente mirando a base inteira), `unconfirmed` é
 * ausência de confirmação. A `reason` vai junto para a auditoria depois.
 */
export type PersistedAudienceVerification =
  | { status: "confirmed" }
  | { status: "diverged"; reason: string }
  | { status: "unconfirmed"; reason: string };

/** Pura: projeta a verificação em memória no shape gravado. @pure */
export function toPersistedVerification(v: AudienceVerification): PersistedAudienceVerification {
  if (v.verified === true) return { status: "confirmed" };
  if (v.verified === false) return { status: "diverged", reason: v.reason };
  return { status: "unconfirmed", reason: v.reason };
}

/**
 * Pura: compara o `subscriber_filter` relido contra o esperado. Três
 * resultados, e a distinção entre os dois últimos importa:
 *   - `true` — a API ecoou exatamente o filtro enviado.
 *   - `false` — ecoou algo DIFERENTE: existe um rascunho com audiência
 *     possivelmente ERRADA (no pior caso, a base inteira). É incidente.
 *   - `null` — não confirmável (o campo não veio). Registrar isso como `true`
 *     seria afirmar uma verificação que não aconteceu.
 *
 * @pure
 */
export function verifyAudienceFilter(rereadFilter: unknown, expected: KitSubscriberFilter): AudienceVerification {
  if (rereadFilter === undefined) {
    return {
      verified: null,
      reason: "a releitura do broadcast não trouxe 'subscriber_filter' — audiência NÃO confirmada por esta camada.",
    };
  }
  if (JSON.stringify(rereadFilter) === JSON.stringify(expected)) return { verified: true };
  return {
    verified: false,
    reason:
      "a releitura mostra subscriber_filter DIVERGENTE do enviado — o Kit respondeu 2xx sem aplicar o filtro " +
      `certo. Esperado ${JSON.stringify(expected)}, recebido ${JSON.stringify(rereadFilter)}.`,
  };
}
