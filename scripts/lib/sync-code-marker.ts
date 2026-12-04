/**
 * sync-code-marker.ts (#8690)
 *
 * O Passo -3 de `/diaria-5-publicacao` (sync-code.ts, #8684) era só prosa:
 * nada em código confirmava que ele rodou. `sync-code.ts --edition-dir <dir>`
 * grava este marker e o invariant `sync-code-ran` (stage 5) acusa a ausência
 * — mesmo padrão de `.close-poll-done.json` (#1367).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { InvariantViolation } from "./invariant-checks/types.ts";

export const SYNC_CODE_MARKER_FILENAME = "05-sync-code.json";

export interface SyncCodeMarker {
  ran_at: string;
  outcome: string;
  commits_behind: number;
  up_to_date: boolean;
}

/**
 * #14739: resultado do guard de código defasado (#9821/#9828) que
 * `publish-edition-site-page.ts` grava em `_internal/site-page-published.json`
 * sob esta chave. `stale: false` com `behind_by > 0` = o checkout estava
 * atrás, mas nenhum dos commits pendentes toca o gerador da página.
 */
export const SITE_PAGE_CODE_FRESHNESS_FIELD = "code_freshness";

export interface SitePageCodeFreshnessRecord {
  checked_at: string;
  stale: boolean;
  /** Commits em `origin/master` ausentes de `HEAD`; `-1` = não mediu. */
  behind_by: number;
  generator_files_changed?: string[];
}

/**
 * #14739: a medição do #9828 gravada pela página do site, quando ela prova
 * que a defasagem não afeta o gerador: `stale: false`, medição real
 * (`behind_by >= 0`) e feita DEPOIS do sync-code (`checked_at >= ran_at`),
 * então descreve o mesmo checkout (ou um mais novo). Qualquer outra coisa
 * (state ausente, ilegível, sem o campo, medição antiga) = `null`.
 */
export function readSitePageCodeFreshnessClearance(
  editionDir: string,
  syncRanAt: string | undefined,
): SitePageCodeFreshnessRecord | null {
  const path = resolve(editionDir, "_internal", "site-page-published.json");
  if (!existsSync(path)) return null;
  let rec: Partial<SitePageCodeFreshnessRecord> | undefined;
  try {
    const state = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    rec = state?.[SITE_PAGE_CODE_FRESHNESS_FIELD] as Partial<SitePageCodeFreshnessRecord> | undefined;
  } catch {
    return null;
  }
  if (!rec || typeof rec !== "object") return null;
  if (rec.stale !== false) return null;
  if (typeof rec.behind_by !== "number" || rec.behind_by < 0) return null;
  const checkedMs = typeof rec.checked_at === "string" ? Date.parse(rec.checked_at) : NaN;
  const ranMs = typeof syncRanAt === "string" ? Date.parse(syncRanAt) : NaN;
  if (!Number.isFinite(checkedMs) || !Number.isFinite(ranMs) || checkedMs < ranMs) return null;
  return rec as SitePageCodeFreshnessRecord;
}

export function syncCodeMarkerPath(editionDir: string): string {
  return resolve(editionDir, "_internal", SYNC_CODE_MARKER_FILENAME);
}

export function writeSyncCodeMarker(editionDir: string, marker: SyncCodeMarker): void {
  mkdirSync(resolve(editionDir, "_internal"), { recursive: true });
  writeFileSync(syncCodeMarkerPath(editionDir), JSON.stringify(marker, null, 2) + "\n", "utf8");
}

/**
 * Warning (não error) por padrão: o sync é fail-soft por desenho (#2686) — o
 * que este check garante é que pular o passo deixe rastro, não bloquear a
 * publicação.
 *
 * #9821: `staleIsError` promove a `error` o caso em que o sync RODOU e o
 * checkout ficou comprovadamente defasado (`commits_behind > 0`, ou outcome
 * `protected_config_dirty` do #9276). Usado pelo Stage 6, que sempre publica
 * a página do site (§6b-site) — e o site é gerado pelo código em disco
 * (incidente 261007: 97 commits atrás, seta `→` proibida regerada em 12
 * páginas). Marker ausente/ilegível/sem medição continua `warning`.
 */
export function checkSyncCodeMarker(
  editionDir: string,
  opts: { staleIsError?: boolean } = {},
): InvariantViolation[] {
  const path = syncCodeMarkerPath(editionDir);
  if (!existsSync(path)) {
    return [
      {
        rule: "sync-code-ran",
        message:
          `_internal/${SYNC_CODE_MARKER_FILENAME} ausente — o Passo -3 de /diaria-5-publicacao ` +
          `(\`npx tsx scripts/sync-code.ts --edition-dir {EDITION_DIR}\`) não rodou nesta sessão. ` +
          `Scripts da Etapa 5/6 podem estar rodando com código defasado (#8684).`,
        source_issue: "#8690",
        severity: "warning",
        file: path,
      },
    ];
  }
  let marker: Partial<SyncCodeMarker>;
  try {
    marker = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    return [
      {
        rule: "sync-code-ran",
        message: `_internal/${SYNC_CODE_MARKER_FILENAME} ilegível: ${(e as Error).message}`,
        source_issue: "#8690",
        severity: "warning",
        file: path,
      },
    ];
  }
  if (marker.commits_behind === -1) {
    return [
      {
        rule: "sync-code-ran",
        message:
          `sync-code.ts rodou mas não conseguiu medir a defasagem contra origin/master ` +
          `(outcome '${marker.outcome}') — não há confirmação de código atualizado.`,
        source_issue: "#8690",
        severity: "warning",
        file: path,
      },
    ];
  }
  const behind = typeof marker.commits_behind === "number" && marker.commits_behind > 0;
  if (behind || marker.outcome === "protected_config_dirty") {
    // #14739: no Stage 6 o `error` existe porque a página do site sai do
    // código em disco. Se a própria publicação da página mediu DEPOIS do sync
    // que nenhum commit pendente toca o gerador (#9828), essa razão não vale:
    // vira warning, com o rastro da medição.
    const clearance = opts.staleIsError === true ? readSitePageCodeFreshnessClearance(editionDir, marker.ran_at) : null;
    if (clearance) {
      return [
        {
          rule: "sync-code-ran",
          message:
            (behind
              ? `sync-code.ts rodou mas o checkout ficou ${marker.commits_behind} commit(s) atrás de ` +
                `origin/master (outcome '${marker.outcome}')`
              : `sync-code.ts saiu '${marker.outcome}' (#9276)`) +
            ` — a publicação da página do site mediu em ${clearance.checked_at} que os ` +
            `${clearance.behind_by} commit(s) pendentes não tocam o gerador (#9828); aviso, não bloqueio (#14739).`,
          source_issue: "#14739",
          severity: "warning",
          file: path,
        },
      ];
    }
    const staleError = opts.staleIsError === true;
    return [
      {
        rule: "sync-code-ran",
        message:
          (behind
            ? `sync-code.ts rodou mas o checkout ficou ${marker.commits_behind} commit(s) atrás de ` +
              `origin/master (outcome '${marker.outcome}') — Etapa 5/6 rodou com código defasado.`
            : `sync-code.ts saiu '${marker.outcome}' (#9276) — o ff foi recusado e o código pode ter ficado defasado.`) +
          (staleError
            ? " Stage 6 publica a página do site com o código em disco: commite/descarte a edição local de " +
              "platform.config.json, rode `npx tsx scripts/sync-code.ts --edition-dir {EDITION_DIR}` até " +
              "`commits_behind: 0` e re-rode publish-edition-site-page.ts (#9821)."
            : ""),
        source_issue: staleError ? "#9821" : "#8690",
        severity: staleError ? "error" : "warning",
        file: path,
      },
    ];
  }
  return [];
}
