/**
 * paid-image-usage.ts (#17649): leitura do registro de uso da API paga de imagem
 * (`paid-image-ledger.js`), a linha de run-log e o aviso do gate e da prévia.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
// @ts-expect-error — módulo JS sem tipos
import { PAID_IMAGE_LEDGER } from "./paid-image-ledger.js";
import { logEvent, type RunLogEvent } from "./run-log.ts";

export interface PaidImageEntry {
  ts: string;
  use: string;
  target: string;
  model: string;
  image_size: string;
  cost_usd: number;
  ok: boolean;
}

export const paidImageLedgerPath = (editionDir: string): string => resolve(editionDir, PAID_IMAGE_LEDGER);

/** Linha ilegível não some em silêncio: vira entrada `?`, sem custo conhecido. */
export function readPaidImageUsage(editionDir: string): PaidImageEntry[] {
  const file = paidImageLedgerPath(editionDir);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter((l) => l.trim()).map((l) => {
    try {
      return JSON.parse(l) as PaidImageEntry;
    } catch {
      return { ts: "", use: "?", target: "linha ilegível", model: "", image_size: "", cost_usd: 0, ok: false };
    }
  });
}

const usd = (n: number) => `US$ ${n.toFixed(4)}`;

/** Aviso do gate da Etapa 4 e da prévia do carrossel; vazio sem uso. */
export function formatPaidImageNotice(editionDir: string): string {
  const all = readPaidImageUsage(editionDir);
  if (!all.length) return "";
  const images = all.filter((e) => e.ok);
  const failed = all.length - images.length;
  const total = all.reduce((acc, e) => acc + (e.cost_usd || 0), 0);
  return [
    `💸 API paga do Google usada como último recurso (#17649): ${images.length} imagem(ns)` +
      `${failed ? ` e ${failed} chamada(s) sem imagem (podem ter sido cobradas)` : ""}, custo estimado ${usd(total)}.`,
    `   ${all.map((e) => `${e.use}: ${e.target}${e.ok ? "" : " (sem imagem)"}`).join("; ")}`,
  ].join("\n");
}

/** Linha no run-log com a quantidade e o custo das chamadas feitas desde `before`. */
export function logPaidImageUsage(
  editionDir: string,
  before: number,
  ctx: { edition: string | null; stage: number; agent: string; rootDir?: string },
  log: (e: RunLogEvent, rootDir?: string) => unknown = logEvent,
): void {
  const fresh = readPaidImageUsage(editionDir).slice(before);
  if (!fresh.length) return;
  const count = fresh.filter((e) => e.ok).length;
  const cost = fresh.reduce((acc, e) => acc + (e.cost_usd || 0), 0);
  try {
    log({
      edition: ctx.edition,
      stage: ctx.stage,
      agent: ctx.agent,
      level: "warn",
      message: `API paga do Google (último recurso): ${count} imagem(ns), custo estimado ${usd(cost)}`,
      details: { count, calls: fresh.length, cost_usd: Number(cost.toFixed(4)), targets: fresh.map((e) => e.target) },
    }, ctx.rootDir);
  } catch (e) {
    console.error(`[aviso] run-log do uso pago não gravado: ${(e as Error).message}`);
  }
}
