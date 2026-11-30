/**
 * gate-url-past-edition-check.ts (#14502)
 *
 * Dedup por URL contra `data/past-editions.md` (janela `DEDUP_URL_WINDOW_DAYS`)
 * para o item que ENTRA no gate do Stage 4 por comando: `add-pool-item.ts`,
 * `swap-destaque.ts --promote` e `swap-destaques.ts --d{N}-url`. O dedup do
 * Stage 1 (`dedup.ts`) não vê esses itens, e até aqui só o invariante
 * `no-duplicate-urls-vs-past-editions` (warning, depois do render) acusava —
 * caso 261130: o GPT-6 já publicado em 26/11 entrou no RADAR por
 * `add-pool-item.ts` sem aviso nenhum.
 *
 * Os comandos recusam a URL repetida (exit 2/1, nada gravado) e aceitam
 * `--force` quando a repetição é intencional (atualização da mesma história).
 *
 * Mesma chave do dedup e do invariante: `dedupUrlKey` sobre o mapa de
 * `extractPastUrlsWithOriginWithinDays`, ancorado no AAMMDD da pasta da
 * edição. Sem `past-editions.md` (clone fresco, bootstrap) não há o que
 * comparar e nada é recusado.
 */

import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEDUP_URL_WINDOW_DAYS,
  extractPastUrlsWithOriginWithinDays,
  readPastEditionsMd,
} from "./past-editions-extract.ts";
import { dedupUrlKey } from "./url-utils.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

export interface PastEditionRepeat {
  url: string;
  /** YYYY-MM-DD da edição mais recente em que a URL saiu. */
  originDate: string;
}

/** Pure: URLs de `urls` que já saíram na janela de `pastMd` (1 por URL). */
export function findPastEditionRepeats(
  urls: string[],
  pastMd: string,
  edition?: string,
  days: number = DEDUP_URL_WINDOW_DAYS,
): PastEditionRepeat[] {
  if (!pastMd.trim() || urls.length === 0) return [];
  const pastByKey = new Map<string, string>();
  for (const [u, date] of extractPastUrlsWithOriginWithinDays(pastMd, days, edition)) {
    const k = dedupUrlKey(u);
    if (!pastByKey.has(k)) pastByKey.set(k, date);
  }
  const out: PastEditionRepeat[] = [];
  const seen = new Set<string>();
  for (const url of urls) {
    const k = dedupUrlKey(url);
    const originDate = pastByKey.get(k);
    if (!originDate || seen.has(k)) continue;
    seen.add(k);
    out.push({ url, originDate });
  }
  return out;
}

/** AAMMDD da pasta da edição (`.../261130`), ou undefined fora desse layout. */
export function editionFromEditionDir(editionDir: string): string | undefined {
  const b = basename(editionDir.replace(/[\\/]+$/, ""));
  return /^\d{6}$/.test(b) ? b : undefined;
}

/**
 * Lê `past-editions.md` (default `data/past-editions.md`; `pastEditionsPath`
 * explícito ausente é erro, mesmo contrato de `readPastEditionsMd`) e devolve
 * as repetições de `urls` na janela da edição de `editionDir`.
 */
export function checkGateUrlsAgainstPastEditions(
  urls: string[],
  editionDir: string,
  pastEditionsPath?: string,
): PastEditionRepeat[] {
  const path = pastEditionsPath ?? resolve(ROOT, "data", "past-editions.md");
  const pastMd = readPastEditionsMd(path, { required: pastEditionsPath !== undefined });
  return findPastEditionRepeats(urls, pastMd, editionFromEditionDir(editionDir));
}

/** Mensagem da recusa (ou do aviso, com `--force`). */
export function formatPastEditionRepeat(r: PastEditionRepeat, forced: boolean): string {
  const base =
    `URL já publicada na edição de ${r.originDate} (janela de ${DEDUP_URL_WINDOW_DAYS} dias de ` +
    `data/past-editions.md): ${r.url}. Regra "sem links repetidos dos últimos ~30 dias" (#14502).`;
  return forced
    ? `${base} Mantida por --force (repetição intencional).`
    : `${base} Troque o item ou, se a repetição for intencional (atualização da mesma história), re-rode com --force.`;
}
