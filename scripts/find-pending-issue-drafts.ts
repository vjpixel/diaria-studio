/**
 * find-pending-issue-drafts.ts
 *
 * Encontra edições anteriores à atual que têm `_internal/issues-draft.json`
 * com signals não-processados (i.e., sem `issues-reported.json` correspondente
 * OU `issues-reported.json` tem signals pendentes).
 *
 * Usado no Stage 0 do orchestrator (#90) pra surfacear sinais órfãos que
 * ficaram pra trás quando editor pulou o auto-reporter no Stage final de
 * alguma edição anterior.
 *
 * Uso:
 *   npx tsx scripts/find-pending-issue-drafts.ts --current AAMMDD [--window 3]
 *
 * Output (stdout JSON): array de { edition, draft_path, signal_count, has_report }.
 * Vazio se nada pendente.
 */

import { existsSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ERROR_LOG_KIND,
  errorLogHandled,
  errorLogKey,
  handledEntries,
  readErrorLog,
  signalKey,
  type ReportFile,
} from "./lib/auto-reporter-keys.ts";
import { parseArgsSimple as parseArgs, isMainModule } from "./lib/cli-args.ts";
import { editionsRoot } from "./lib/edition-paths.ts";
import { enumerateEditionDirs } from "./lib/find-current-edition.ts";

export interface PendingDraft {
  edition: string;
  draft_path: string;
  signal_count: number;
  has_report: boolean;
  /** Resumo legível (ex: "1 source_streak, 2 chrome_disconnects"). */
  summary: string;
}

interface Signal {
  kind?: string;
  [key: string]: unknown;
}

interface DraftFile {
  edition?: string;
  signals?: Signal[];
}

function summarizeSignals(signals: Signal[]): string {
  const counts: Record<string, number> = {};
  for (const s of signals) {
    const k = s.kind ?? "unknown";
    counts[k] = (counts[k] ?? 0) + 1;
  }
  return Object.entries(counts)
    .map(([k, n]) => `${n} ${k}`)
    .join(", ");
}

/**
 * Retorna true se o draft foi totalmente processado: nenhuma falha em aberto e
 * cada sinal coberto pela própria chave (#16737) ou por uma entrada do formato
 * antigo, sem chave (#4346, contadas uma a uma).
 */
export function isDraftProcessed(
  draftSignals: Signal[],
  reportedFile: ReportFile | null,
  edition = "",
): boolean {
  if (!reportedFile) return draftSignals.length === 0;
  if (reportedFile.dismissed) return true;
  const keys = draftSignals.map((s) => signalKey(edition, s));
  // Falha de um sinal que já não está no draft não prende o draft, nem a do
  // `error.md`: quem decide essa é o `errorLogHandled`, pelo conteúdo atual.
  const openFailure = (reportedFile.failed ?? []).some(
    (e) => e.signal_kind !== ERROR_LOG_KIND && (!e.signal_keys || e.signal_keys.some((k) => keys.includes(k))),
  );
  if (openFailure) return false;
  const handled = handledEntries(reportedFile);
  const sent = new Set(handled.flatMap((e) => e.signal_keys ?? []));
  const legacy = handled.filter((e) => !e.signal_keys).length;
  return keys.filter((k) => !sent.has(k)).length <= legacy;
}

export function findPendingDrafts(
  editionsDir: string,
  currentEdition: string,
  window = 3,
): PendingDraft[] {
  if (!existsSync(editionsDir)) return [];

  // #2463: enumera ambos os layouts (flat legado + nested novo).
  const editionDirsByAammdd = enumerateEditionDirs(editionsDir);
  const dirs = [...editionDirsByAammdd.keys()]
    .filter((d) => d < currentEdition)
    .sort()
    .reverse()
    .slice(0, window);

  const pending: PendingDraft[] = [];

  for (const edition of dirs) {
    const editionDir = editionDirsByAammdd.get(edition)!;
    const draftPath = resolve(editionDir, "_internal/issues-draft.json");
    if (!existsSync(draftPath)) continue;

    let draft: DraftFile;
    try {
      draft = JSON.parse(readFileSync(draftPath, "utf8"));
    } catch {
      continue; // draft malformado, ignorar
    }
    const signals = draft.signals ?? [];
    const reportedPath = resolve(editionDir, "_internal/issues-reported.json");
    let reported: ReportFile | null = null;
    if (existsSync(reportedPath)) {
      try {
        reported = JSON.parse(readFileSync(reportedPath, "utf8")) as ReportFile;
      } catch {
        reported = null;
      }
    }

    const origin = draft.edition ?? edition;
    const errorLog = readErrorLog(editionDir);
    const errorPending = errorLog !== "" && !errorLogHandled(reported ?? {}, errorLogKey(origin, errorLog));
    if (!errorPending && isDraftProcessed(signals, reported, origin)) continue;

    pending.push({
      edition,
      draft_path: draftPath,
      signal_count: signals.length + (errorPending ? 1 : 0),
      has_report: reported !== null,
      summary: [summarizeSignals(signals), errorPending ? "1 error.md" : ""].filter(Boolean).join(", "),
    });
  }

  return pending;
}

function main(): void {
  const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const args = parseArgs(process.argv.slice(2));
  const current = args.current;
  if (!current || !/^\d{6}$/.test(current)) {
    console.error("Uso: find-pending-issue-drafts.ts --current AAMMDD [--window 3]");
    process.exit(1);
  }
  const window = args.window ? parseInt(args.window, 10) : 3;
  const editionsDir = resolve(ROOT, editionsRoot());
  const result = findPendingDrafts(editionsDir, current, window);
  process.stdout.write(JSON.stringify(result, null, 2));
}

if (isMainModule(import.meta.url)) {
  main();
}
