/**
 * stats-do-resync.ts (#17331)
 *
 * Depois de remover votos, o contador do DO `StatsCounter` segue maior que o KV,
 * e o `/stats` fica com o maior total. Aqui o script fala com o DO pela rota
 * assinada `POST /admin/stats-resync`: a remoção manda o DESCONTO (idempotente
 * por `opId`); o rebuild manda o valor absoluto junto do estado que leu antes,
 * e o DO recusa se ele mudou. Falha marca `stats-do-stale` e grava
 * `stats-do-pending`, que só um rebuild (ou `/admin/correct`) apaga. A remoção
 * também grava a pendência antes de apagar votos e a retira com o desconto
 * confirmado (#17399, `purge-vote-stats.ts`).
 */

import { createHmac, randomUUID } from "node:crypto";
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
}

export type StatsKvPut = (key: string, value: string) => Promise<void>;

export type StatsResyncRequest = { brand: Brand; edition: string } & (
  | { action: "read" }
  | { action: "subtract"; opId: string; delta: StatsTotals }
  | { action: "set"; stats: StatsTotals; expected: StatsTotals | null }
);

const prefix = (brand: Brand) => (brand === "diaria" ? "" : `${brand}:`);

export function statsDoPendingKey(brand: Brand, edition: string): string {
  return `${prefix(brand)}stats-do-pending:${edition}`;
}

export function recoveryCommand(brand: Brand, edition: string): string {
  const flag = brand === "diaria" ? "" : ` --brand ${brand}`;
  return `npx tsx scripts/rebuild-stats.ts --edition ${edition}${flag} --execute`;
}

/** Espelhada em `handleAdminStatsResync` (workers/poll/src/index.ts). */
export function statsResyncSig(secret: string, payload: string): string {
  return createHmac("sha256", secret).update(`stats-resync:${payload}`).digest("hex");
}

interface CallResult {
  ok: boolean;
  status: number;
  stats?: StatsTotals | null;
  error: string;
}

/** Nunca lança. */
async function call(request: StatsResyncRequest, target: StatsResyncTarget): Promise<CallResult> {
  const payload = JSON.stringify(request);
  try {
    const res = await target.fetchFn(`${target.workerUrl}/admin/stats-resync`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ payload, sig: statsResyncSig(target.secret, payload) }),
    });
    const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; stats?: StatsTotals | null };
    const ok = res.ok && data.ok === true;
    return { ok, status: res.status, stats: data.stats, error: `HTTP ${res.status}${data.error ? ` ${data.error}` : ""}` };
  } catch (e) {
    return { ok: false, status: 0, error: (e as Error).message };
  }
}

/** Marca o contador como pendente e devolve a mensagem com o comando. Nunca lança. */
export async function markStatsDoPending(
  brand: Brand,
  edition: string,
  put: StatsKvPut,
  reason: string,
): Promise<string> {
  let message = `contador do É IA? de ${brand}:${edition} não foi acertado (${reason}). Rodar: ${recoveryCommand(brand, edition)}`;
  for (const [key, value] of [
    [`${prefix(brand)}stats-do-stale:${edition}`, "1"],
    [statsDoPendingKey(brand, edition), JSON.stringify({ at: new Date().toISOString(), reason })],
  ]) {
    try {
      await put(key, value);
    } catch (e) {
      message += ` — ${key} NÃO foi gravada: ${(e as Error).message}`;
    }
  }
  return message;
}

/**
 * Pendências de qualquer rodada anterior, uma mensagem por edição. A listagem do
 * KV atrasa até ~60 s, então cada chave listada é relida: a já retirada não
 * conta (#17399). Releitura que falha conta como pendente.
 */
export async function listStatsDoPending(
  brand: Brand,
  ops: { list: (p: string) => Promise<string[]>; get: (k: string) => Promise<string | null> },
): Promise<Array<{ command: string; message: string }>> {
  const keyPrefix = statsDoPendingKey(brand, "");
  const keys: string[] = [];
  for (const key of await ops.list(keyPrefix)) {
    if ((await ops.get(key).catch(() => "?")) !== null) keys.push(key);
  }
  return keys.map((key) => {
    const edition = key.slice(keyPrefix.length);
    const command = recoveryCommand(brand, edition);
    return { command, message: `contador do É IA? de ${brand}:${edition} pendente. Rodar: ${command}` };
  });
}

/** `null` se descontou; senão a mensagem da pendência. Repete uma vez com o mesmo `opId`. */
export async function subtractStatsDo(
  brand: Brand,
  edition: string,
  delta: StatsTotals,
  target: StatsResyncTarget & { put: StatsKvPut },
): Promise<string | null> {
  const request = { action: "subtract", brand, edition, opId: randomUUID(), delta } as const;
  let res = await call(request, target);
  if (!res.ok && (res.status === 0 || res.status >= 500)) res = await call(request, target);
  return res.ok ? null : markStatsDoPending(brand, edition, target.put, res.error);
}

/** Estado gravado no DO (`null` = nunca inicializado). */
export async function readStatsDo(
  brand: Brand,
  edition: string,
  target: StatsResyncTarget,
): Promise<{ ok: true; stats: StatsTotals | null } | { ok: false; error: string }> {
  const res = await call({ action: "read", brand, edition }, target);
  return res.ok ? { ok: true, stats: res.stats ?? null } : { ok: false, error: res.error };
}

/** `conflict` = o DO mudou desde a leitura de `expected`; nada foi gravado. */
export async function setStatsDo(
  brand: Brand,
  edition: string,
  stats: StatsTotals,
  expected: StatsTotals | null,
  target: StatsResyncTarget,
): Promise<{ result: "ok" } | { result: "conflict" } | { result: "failed"; error: string }> {
  const res = await call({ action: "set", brand, edition, stats, expected }, target);
  if (res.ok) return { result: "ok" };
  return res.status === 409 ? { result: "conflict" } : { result: "failed", error: res.error };
}
