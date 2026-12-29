#!/usr/bin/env node
/**
 * scripts/weekly-feed-post-review.ts (#12794)
 *
 * Guard do post de feed do `/diaria-linkedin-semanal` (Passo 8d → Passo 9).
 * Lógica em `scripts/lib/weekly-feed-post-review.ts`.
 *
 * --mark: grava `data/weekly/{cycle}/_internal/ln-feed-post-review.json` com
 *   o hash do texto atual de `_internal/ln-feed-post.txt`. Rodar DEPOIS do
 *   humanizador e da Clarice (sugestões filtradas por `clarice-filter.ts
 *   --source-text _internal/ln-feed-post-clarice-input.txt`, #12794) terem
 *   sido aplicados e o resultado gravado no arquivo. O filtrado tem de ser
 *   do texto enviado à Clarice (sidecar `.source.json`) e o texto final tem
 *   de ser esse texto com as sugestões aplicadas. Não roda nenhuma
 *   das duas passadas: só registra e confere.
 * --mark --clarice-skipped --reason "motivo" (#15387): Clarice indisponível e
 *   o editor decidiu seguir sem ela. Grava o marcador com `clarice: false` e o
 *   motivo; `--reason` é obrigatório e o modo não combina com
 *   `--clarice-filtered`/`--allow-unapplied`.
 * --check: confere o texto contra o marcador e, se passar, imprime o texto
 *   no stdout. É esse texto, e só ele, que vai pro editor no Passo 9. Com o
 *   marcador sem Clarice, imprime no stderr uma linha `AVISO:` com o motivo,
 *   que a skill repassa ao editor junto com o texto (nunca aprovação
 *   silenciosa).
 *
 * Uso:
 *   npx tsx scripts/weekly-feed-post-review.ts --cycle 26w45 --mark --humanizador --clarice-filtered S-filtrado.json [--allow-unapplied "motivo"]
 *   npx tsx scripts/weekly-feed-post-review.ts --cycle 26w45 --mark --humanizador --clarice-skipped --reason "motivo"
 *   npx tsx scripts/weekly-feed-post-review.ts --cycle 26w45 --check
 *
 * Exit: 0 ok · 1 argumento inválido · 2 guard recusou (texto sem revisão,
 * revisão velha, travessão, sugestão da Clarice não aplicada, filtrado de
 * outro texto ou edição depois da Clarice).
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getStringArg, hasFlag, isMainModule, parseArgs, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { writeFileAtomic } from "./lib/atomic-write.ts";
import { parseClariceSuggestions, type ClariceSuggestion } from "./lib/schemas/clarice-suggestions.ts";
import { isValidWeeklyCycle, weeklyLinkedinRelDir } from "./lib/weekly-linkedin-cycle.ts";
import { clariceSourceSidecarPath } from "./lib/clarice-source-binding.ts";
import {
  buildFeedPostReviewMarker,
  checkFeedPostReview,
  feedPostClariceInputPath,
  feedPostPath,
  feedPostReviewPath,
  type ClariceBinding,
} from "./lib/weekly-feed-post-review.ts";
refuseDryRunEntrypoint(import.meta.url, "weekly-feed-post-review.ts"); // #17821

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOG_PREFIX = "[weekly-feed-post-review]";

export class FeedPostGuardError extends Error {}

export interface RunOptions {
  cycleDir: string;
  mode: "mark" | "check";
  humanizador: boolean;
  clariceFilteredPath?: string;
  allowUnapplied?: string;
  /** Modo sem Clarice (#15387): motivo declarado; presente = `--clarice-skipped`. */
  clariceSkippedReason?: string;
  now: Date;
  log: (msg: string) => void;
}

function readOptional(path: string): string | null {
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}

function readMarker(path: string): unknown {
  const raw = readOptional(path);
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return { invalido: raw.slice(0, 80) };
  }
}

/** Executa o modo pedido. Devolve o texto conferido (check) ou gravado (mark). */
export function runFeedPostReview(options: RunOptions): string {
  const { cycleDir, mode, now, log } = options;
  const textPath = feedPostPath(cycleDir);
  const markerPath = feedPostReviewPath(cycleDir);
  const text = readOptional(textPath);

  if (mode === "check") {
    const r = checkFeedPostReview(text, readMarker(markerPath));
    if (!r.ok) throw new FeedPostGuardError(r.reason);
    if ("clarice_sugestoes" in r.marker) {
      log(`post de feed revisado em ${r.marker.em} (hash confere, ${r.marker.clarice_sugestoes} sugestão(ões) da Clarice).`);
    } else {
      log(`post de feed revisado em ${r.marker.em} (hash confere, humanizador ok, SEM Clarice).`);
    }
    for (const w of r.warnings) log(w);
    return text as string;
  }

  if (text === null) throw new FeedPostGuardError(`${textPath} ausente — grave o texto final do post antes de marcar.`);
  if (options.clariceSkippedReason !== undefined && (options.clariceFilteredPath || options.allowUnapplied)) {
    throw new FeedPostGuardError(
      "--clarice-skipped não combina com --clarice-filtered nem com --allow-unapplied: escolha um dos modos.",
    );
  }
  let clariceFiltered: ClariceSuggestion[] | null = null;
  let clariceBinding: ClariceBinding | undefined;
  if (options.clariceFilteredPath) {
    if (!existsSync(options.clariceFilteredPath)) {
      throw new FeedPostGuardError(`--clarice-filtered ${options.clariceFilteredPath} não existe.`);
    }
    const filteredRaw = readFileSync(options.clariceFilteredPath, "utf8");
    clariceBinding = {
      inputText: readOptional(feedPostClariceInputPath(cycleDir)),
      filteredRaw,
      sidecar: readMarker(clariceSourceSidecarPath(options.clariceFilteredPath)),
    };
    try {
      clariceFiltered = parseClariceSuggestions(JSON.parse(filteredRaw));
    } catch (e) {
      throw new FeedPostGuardError(
        `--clarice-filtered não é um array de sugestões {from,to} válido: ${(e as Error).message.split("\n")[0]}`,
      );
    }
  }
  const built = buildFeedPostReviewMarker({
    text,
    humanizador: options.humanizador,
    clariceFiltered,
    clariceBinding,
    allowUnapplied: options.allowUnapplied,
    clariceSkippedReason: options.clariceSkippedReason,
    now,
  });
  if (!built.ok) throw new FeedPostGuardError(built.reason);
  writeFileAtomic(markerPath, JSON.stringify(built.marker, null, 2) + "\n");
  log(`marcador gravado (em ${built.marker.em}, hash ${built.marker.hash.slice(0, 12)}…).`);
  return text;
}

function main(): void {
  const argv = process.argv.slice(2);
  let cycle: string | undefined;
  try {
    cycle = getStringArg(argv, "cycle", { example: "26w45" });
  } catch (e) {
    process.stderr.write(`${LOG_PREFIX} ${(e as Error).message}\n`);
    process.exit(1);
  }
  const mark = hasFlag(argv, "mark");
  const check = hasFlag(argv, "check");
  if (!cycle || !isValidWeeklyCycle(cycle) || mark === check) {
    process.stderr.write(
      "Uso: npx tsx scripts/weekly-feed-post-review.ts --cycle {YY}w{WW} " +
        "(--mark --humanizador (--clarice-filtered F [--allow-unapplied MOTIVO] | --clarice-skipped --reason MOTIVO) | --check)\n",
    );
    process.exit(1);
  }
  // #15387: --clarice-skipped exige --reason; --reason sozinho, ou fora do --mark, é argumento inválido.
  if (parseArgs(argv).values["clarice-skipped"] !== undefined) {
    process.stderr.write(`${LOG_PREFIX} --clarice-skipped não leva valor: o motivo vai em --reason "<motivo>".\n`);
    process.exit(1);
  }
  const clariceSkipped = hasFlag(argv, "clarice-skipped");
  let skipReason: string | undefined;
  try {
    skipReason = getStringArg(argv, "reason", { example: '"Clarice fora do ar, editor decidiu seguir sem ela"' });
  } catch (e) {
    process.stderr.write(`${LOG_PREFIX} ${(e as Error).message}\n`);
    process.exit(1);
  }
  if (clariceSkipped && (!mark || !skipReason)) {
    process.stderr.write(
      `${LOG_PREFIX} --clarice-skipped só vale com --mark e exige --reason "<motivo>" (decisão do editor de seguir sem a Clarice).\n`,
    );
    process.exit(1);
  }
  if (skipReason !== undefined && !clariceSkipped) {
    process.stderr.write(`${LOG_PREFIX} --reason só vale junto com --clarice-skipped.\n`);
    process.exit(1);
  }
  try {
    const text = runFeedPostReview({
      cycleDir: resolve(ROOT, weeklyLinkedinRelDir(cycle)),
      mode: mark ? "mark" : "check",
      humanizador: hasFlag(argv, "humanizador"),
      clariceFilteredPath: getStringArg(argv, "clarice-filtered") || undefined,
      allowUnapplied: getStringArg(argv, "allow-unapplied") || undefined,
      clariceSkippedReason: clariceSkipped ? skipReason : undefined,
      now: new Date(),
      log: (msg) => process.stderr.write(`${LOG_PREFIX} ${msg}\n`),
    });
    if (check) process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
  } catch (e) {
    process.stderr.write(`${LOG_PREFIX} ${(e as Error).message}\n`);
    process.exit(e instanceof FeedPostGuardError ? 2 : 1);
  }
}

if (isMainModule(import.meta.url)) {
  main();
}
