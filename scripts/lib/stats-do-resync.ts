/**
 * stats-do-resync.ts (#17331)
 *
 * Depois de remover votos, o `stats:{edition}` do KV fica menor que o contador
 * do DO `StatsCounter`, e o `/stats` fica com o maior total. Regravar só o KV
 * não adianta: o voto seguinte ainda espelha o número do DO de volta no KV.
 * Aqui o DO recebe o agregado corrigido (`POST /admin/stats-resync`); se a
 * chamada falhar, marca `stats-do-stale` para o `/stats` ler o KV enquanto isso.
 */

import { createHmac } from "node:crypto";
import type { DohFetchInit, DohFetchResponse } from "./doh-fetch.ts";
import type { Brand } from "./shared/poll-core.ts";

export interface StatsTotals {
  total: number;
  voted_a: number;
  voted_b: number;
  correct_count: number;
}

export type StatsResyncFetchFn = (url: string, init?: DohFetchInit) => Promise<DohFetchResponse | Response>;

export interface StatsResyncTarget {
  secret: string;
  workerUrl: string;
  fetchFn: StatsResyncFetchFn;
  /** Grava a marca quando o DO não aceitou. */
  put: (key: string, value: string) => Promise<void>;
}

/** Espelhada em `handleAdminStatsResync` (workers/poll/src/index.ts). */
export function statsResyncSig(secret: string, brand: Brand, edition: string, s: StatsTotals): string {
  return createHmac("sha256", secret)
    .update(`stats-resync:${brand}:${edition}:${s.total}:${s.voted_a}:${s.voted_b}:${s.correct_count}`)
    .digest("hex");
}

/** Nunca lança: devolve `null` se o DO foi acertado, ou o motivo da falha. */
export async function resyncStatsDo(
  brand: Brand,
  edition: string,
  stats: StatsTotals,
  target: StatsResyncTarget,
): Promise<string | null> {
  const { total, voted_a, voted_b, correct_count } = stats;
  let failure: string;
  try {
    const res = await target.fetchFn(`${target.workerUrl}/admin/stats-resync`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        edition,
        brand,
        total,
        voted_a,
        voted_b,
        correct_count,
        sig: statsResyncSig(target.secret, brand, edition, stats),
      }),
    });
    const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
    if (res.ok && data.ok === true) return null;
    failure = `HTTP ${res.status}${data.error ? ` ${data.error}` : ""}`;
  } catch (e) {
    failure = (e as Error).message;
  }
  const staleKey = `${brand === "diaria" ? "" : `${brand}:`}stats-do-stale:${edition}`;
  try {
    await target.put(staleKey, "1");
    failure += ` (${staleKey} marcada)`;
  } catch (e) {
    failure += ` (e ${staleKey} não foi gravada: ${(e as Error).message})`;
  }
  return `contador do DO ${brand}:${edition} não foi acertado: ${failure}`;
}
