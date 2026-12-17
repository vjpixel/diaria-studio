/**
 * eia-poll-refresh.ts (#15934)
 *
 * Reatualiza o placar do É IA? ("Resultado da última edição: N% das pessoas
 * acertaram") perto do envio. O `fetch-poll-stats.ts` do Stage 1 grava
 * `_internal/04-eia-poll-stats.json` UMA vez (na 261218: 14:45 BRT, 46% em 35
 * votos; às 16:27 já eram 44% em 41), e os votos da edição anterior continuam
 * chegando até o envio das 06:00. Esta lib refaz o fetch e faz o
 * `02-reviewed.md` (e o `01-eia.md`) acompanharem o JSON; o HTML acompanha
 * porque `resolvePrevResultLine` prefere o JSON, desde que o caller re-renderize
 * (o `changed` do `sync-intro-count.ts` já dispara isso no gate).
 *
 * A que horário o número se refere: ao `fetched_at` do JSON (UTC), que o
 * `describePollAsOf` formata em horário de Brasília para o log e o stdout.
 *
 * Fail-soft por desenho: fetch que falha volta com `total_responses: 0`
 * (`fetchPollStats` nunca lança), e isso NUNCA sobrescreve um JSON que já tinha
 * votos — o número velho é melhor que um placar apagado.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

// `scripts/lib/**` não importa CLI de topo (lib-boundary regra 5, #14001): o
// formato da linha (`buildPrevResultLine`, `PREV_RESULT_LINE_PREFIX` de
// `eia-compose.ts`) chega por injeção, e continua com fonte única lá.
export interface StoredPollStats {
  edition?: string;
  fetched_at?: string;
  total_responses?: number;
  pct_correct?: number | null;
  below_threshold?: boolean;
  skipped?: string;
}

export interface PollRefreshDeps {
  /** Busca as stats da edição anterior (`fetchPollStats`). */
  fetch: (edition: string) => Promise<StoredPollStats>;
  /** `buildPrevResultLine` de eia-compose. */
  buildLine: (stats: StoredPollStats | null) => string | null;
  /** `PREV_RESULT_LINE_PREFIX` de eia-compose. */
  linePrefix: string;
}

export type PollRefreshStatus =
  | "refreshed" // fetch novo gravado
  | "skipped_no_stats" // sem JSON do Stage 1 (nada a atualizar)
  | "skipped_no_edition" // JSON sem `edition`
  | "kept_old_fetch_failed"; // fetch veio vazio e o JSON antigo tinha votos

export interface PollRefreshResult {
  status: PollRefreshStatus;
  edition?: string;
  /** true quando a linha do placar mudou em algum .md. */
  line_changed: boolean;
  line_before: string | null;
  line_after: string | null;
  md_updated: string[];
  fetched_at?: string;
  /** "votos até 16:27 BRT de 17/12" — o horário a que o número se refere. */
  as_of?: string;
}

/** `fetched_at` (ISO UTC) em horário de Brasília (UTC-3, sem horário de verão desde 2019). */
export function describePollAsOf(fetchedAtIso: string | undefined): string | undefined {
  if (!fetchedAtIso) return undefined;
  const d = new Date(fetchedAtIso);
  if (Number.isNaN(d.getTime())) return undefined;
  const brt = new Date(d.getTime() - 3 * 3600 * 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `votos até ${p(brt.getUTCHours())}:${p(brt.getUTCMinutes())} BRT de ${p(brt.getUTCDate())}/${p(brt.getUTCMonth() + 1)}`;
}

/**
 * Troca a linha do placar no texto. Sem a linha (o Stage 1 compôs o bloco com o
 * placar abaixo do piso de votos), insere logo depois do 1º parágrafo do bloco
 * `**É IA?**` (o crédito). Sem bloco É IA?, devolve o texto como veio.
 */
export function applyPrevResultLine(
  md: string,
  newLine: string,
  linePrefix: string,
): { md: string; changed: boolean } {
  const lineRe = new RegExp(`^${linePrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}.*$`, "m");
  const existing = md.match(lineRe);
  if (existing) {
    if (existing[0] === newLine) return { md, changed: false };
    return { md: md.replace(lineRe, () => newLine), changed: true };
  }
  const header = md.match(/^\*\*É IA\?\*\*[ \t]*\r?\n/m);
  if (!header || header.index === undefined) return { md, changed: false };
  const afterHeader = header.index + header[0].length;
  const rest = md.slice(afterHeader);
  // pula linhas em branco, acha o fim do 1º parágrafo (o crédito)
  const para = rest.match(/^(?:[ \t]*\r?\n)*([^\n]+(?:\r?\n[^\n\s][^\n]*)*)/);
  if (!para) return { md, changed: false };
  const insertAt = afterHeader + para[0].length;
  const nl = md.includes("\r\n") ? "\r\n" : "\n";
  return {
    md: md.slice(0, insertAt) + nl + nl + newLine + md.slice(insertAt),
    changed: true,
  };
}

function readJson(path: string): StoredPollStats | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as StoredPollStats;
  } catch {
    return null;
  }
}

/**
 * @param editionDir pasta da edição (`data/editions/{AAMMDD}`)
 * @param deps       fetch + formato da linha, injetados (testes e CLI)
 */
export async function refreshEiaPollStats(
  editionDir: string,
  deps: PollRefreshDeps,
): Promise<PollRefreshResult> {
  const statsPath = resolve(editionDir, "_internal/04-eia-poll-stats.json");
  const base = { line_changed: false, line_before: null, line_after: null, md_updated: [] as string[] };
  const old = readJson(statsPath);
  if (!old) return { status: "skipped_no_stats", ...base };
  if (!old.edition) return { status: "skipped_no_edition", ...base };

  const lineBefore = deps.buildLine(old);
  const fresh = await deps.fetch(old.edition);

  // Fetch falho vem como total 0 (fail-soft do fetchPollStats): não apaga o placar.
  if ((fresh.total_responses ?? 0) === 0 && (old.total_responses ?? 0) > 0) {
    return {
      status: "kept_old_fetch_failed",
      edition: old.edition,
      ...base,
      line_before: lineBefore,
      line_after: lineBefore,
      fetched_at: old.fetched_at,
      as_of: describePollAsOf(old.fetched_at),
    };
  }

  mkdirSync(dirname(statsPath), { recursive: true });
  writeFileSync(statsPath, JSON.stringify(fresh, null, 2), "utf8");

  const lineAfter = deps.buildLine(fresh);
  const mdUpdated: string[] = [];
  if (lineAfter) {
    for (const name of ["02-reviewed.md", "01-eia.md"]) {
      const p = resolve(editionDir, name);
      if (!existsSync(p)) continue;
      const cur = readFileSync(p, "utf8");
      const r = applyPrevResultLine(cur, lineAfter, deps.linePrefix);
      if (r.changed) {
        writeFileSync(p, r.md, "utf8");
        mdUpdated.push(name);
      }
    }
  }

  return {
    status: "refreshed",
    edition: old.edition,
    // O HTML lê o JSON: número novo no JSON já exige re-render mesmo se o .md não mudou.
    line_changed: lineAfter !== lineBefore || mdUpdated.length > 0,
    line_before: lineBefore,
    line_after: lineAfter,
    md_updated: mdUpdated,
    fetched_at: fresh.fetched_at,
    as_of: describePollAsOf(fresh.fetched_at),
  };
}
