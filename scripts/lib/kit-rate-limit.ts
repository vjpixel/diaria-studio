/**
 * scripts/lib/kit-rate-limit.ts (#16666)
 *
 * Espera depois de um 429 do Kit que sobreviveu ao retry curto do `kitFetch`.
 *
 * Fonte (https://developers.kit.com/api-reference/rate-limits, conferida em
 * 24/12/2026): API key aceita 120 requisições em 60 s; o 429 NÃO traz
 * `Retry-After`; "a wait of up to 60 seconds resets the limit" e, se vier
 * outro 429, a espera cresce. O cabeçalho, se um dia vier, é respeitado.
 *
 * Três tetos, pra execução não crescer sem limite (#13268): esperas por
 * requisição (`KIT_429_ESPERAS_MS`), cada espera (`KIT_429_ESPERA_MAX_MS`) e a
 * soma da execução inteira (`KIT_429_ORCAMENTO_MS`). Esgotado o orçamento, o
 * 429 sobe como antes.
 */

import { KitApiError } from "./kit-client.ts";

export const KIT_429_ESPERAS_MS: readonly number[] = [60_000, 120_000];
export const KIT_429_ESPERA_MAX_MS = 120_000;
export const KIT_429_ORCAMENTO_MS = 10 * 60_000;

export type Retry429 = <T>(fn: () => Promise<T>) => Promise<T>;

/** 1 por execução: o orçamento e a espera em curso são compartilhados, então
 *  chamadas concorrentes barradas juntas esperam (e gastam) uma vez só. */
export function createKitRetry429(sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))): Retry429 {
  let restante = KIT_429_ORCAMENTO_MS;
  let emCurso: Promise<void> | null = null;
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    for (let i = 0; ; i++) {
      try {
        return await fn();
      } catch (e) {
        if (!(e instanceof KitApiError) || e.status !== 429 || i >= KIT_429_ESPERAS_MS.length) throw e;
        if (!emCurso) {
          const espera = Math.max(KIT_429_ESPERAS_MS[i], Math.min(e.retryAfterMs ?? 0, KIT_429_ESPERA_MAX_MS));
          if (espera > restante) throw e;
          restante -= espera;
          console.error(`  ⏳ Kit 429 — esperando ${espera / 1000}s antes de repetir (#16666).`);
          emCurso = sleep(espera).finally(() => {
            emCurso = null;
          });
        }
        await emCurso;
      }
    }
  };
}
