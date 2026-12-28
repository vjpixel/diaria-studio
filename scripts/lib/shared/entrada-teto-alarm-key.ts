/**
 * scripts/lib/shared/entrada-teto-alarm-key.ts (#17248)
 *
 * Marca de "teto global de links mágicos da retrospectiva atingido" no KV
 * `RATE_LIMIT`: o Worker grava (`workers/retrospectiva/src/entrada.ts`), o
 * alarme lê (`scripts/lib/retrospectiva-entrada-limit-alarm.ts`).
 */
export const ENTRADA_TETO_KV_TTL_SEC = 7 * 24 * 60 * 60;

/** `day` é o dia UTC (`AAAA-MM-DD`). */
export function entradaTetoGlobalKey(day: string): string {
  return `alarm:retrospectiva-entrada:teto-global:${day}`;
}
