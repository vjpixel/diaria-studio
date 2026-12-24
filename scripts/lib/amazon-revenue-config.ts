/**
 * scripts/lib/amazon-revenue-config.ts (#8423 fleet review item 8)
 *
 * Extraído de `scripts/studio-ui/studio-metrics.ts`/`scripts/cac-report.ts`
 * — as duas cópias liam o mesmo `data/ltv/amazon-revenue.json` com a MESMA
 * lógica fail-soft (arquivo ausente/malformado nunca lança, só devolve
 * `valorMensalBrl: null` com `motivo`); a de `cac-report.ts` descartava o
 * `motivo` no caminho de sucesso. Este módulo faz o I/O (por isso não vive
 * em `scripts/lib/ltv.ts`, que é PURO — ver docstring de lá) e delega o
 * parse a `parseAmazonRevenueConfig` (puro, `ltv.ts`).
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseAmazonRevenueConfig, type AmazonRevenueConfig } from "./ltv.ts";
import { brtDayKey } from "./shared/brt.ts";

export interface AmazonRevenueConfigResult {
  valorMensalBrl: number | null;
  atualizadoEm: string | null;
  motivo: string | null;
  /** Valor presente mas velho ou de data ilegível (#16532) — o número segue
   *  valendo na conta. Sem valor, quem explica é o `motivo`. */
  aviso?: string;
}

/** Acima disto (em dias de calendário) o número manual é avisado como velho. */
export const AMAZON_REVENUE_STALE_DAYS = 45;

/** Aviso de frescor do `atualizadoEm`, ou `null` se está em dia. Data ausente,
 *  ilegível ou no futuro também avisa: um ano digitado errado silenciaria o
 *  aviso por meses. @pure */
export function amazonRevenueStaleWarning(atualizadoEm: string | null | undefined, now: Date): string | null {
  const day = atualizadoEm?.slice(0, 10) ?? "";
  const ms = /^\d{4}-\d{2}-\d{2}$/.test(day) ? Date.parse(`${day}T00:00:00Z`) : NaN;
  // `Date.parse` aceita 31/02 e rola pro mês seguinte: confere o retorno.
  const valid = Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === day;
  const age = valid ? Math.floor((Date.parse(`${brtDayKey(now)}T00:00:00Z`) - ms) / 86_400_000) : NaN;
  if (!valid || age < -1) {
    return `receita Amazon com data de atualização ausente ou inválida (${JSON.stringify(atualizadoEm ?? null)}) — conferir data/ltv/amazon-revenue.json`;
  }
  if (age > AMAZON_REVENUE_STALE_DAYS) {
    return `receita Amazon desatualizada: atualizadoEm ${day}, há ${age} dias (limite ${AMAZON_REVENUE_STALE_DAYS}) — atualizar data/ltv/amazon-revenue.json`;
  }
  return null;
}

/** Config manual da receita Amazon — fail-soft (arquivo ausente/malformado
 *  nunca lança, só devolve `valorMensalBrl: null` com `motivo`). */
export function loadAmazonRevenueConfig(rootDir: string, now: Date = new Date()): AmazonRevenueConfigResult {
  const path = resolve(rootDir, "data", "ltv", "amazon-revenue.json");
  if (!existsSync(path)) {
    return {
      valorMensalBrl: null,
      atualizadoEm: null,
      motivo: `config ausente em ${path} — receita Amazon não tem fonte automatizada (#8423); crie o arquivo com { "valorMensalBrl": <número>, "atualizadoEm": "<ISO>" }`,
    };
  }
  try {
    const parsed: AmazonRevenueConfig | null = parseAmazonRevenueConfig(JSON.parse(readFileSync(path, "utf8")));
    if (!parsed) {
      return { valorMensalBrl: null, atualizadoEm: null, motivo: `config malformada em ${path} — esperado { valorMensalBrl: number, atualizadoEm: string }` };
    }
    const aviso = amazonRevenueStaleWarning(parsed.atualizadoEm, now);
    return { valorMensalBrl: parsed.valorMensalBrl, atualizadoEm: parsed.atualizadoEm, motivo: null, ...(aviso ? { aviso } : {}) };
  } catch (e) {
    return { valorMensalBrl: null, atualizadoEm: null, motivo: `falha ao ler ${path}: ${(e as Error).message}` };
  }
}
