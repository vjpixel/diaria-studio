/**
 * scripts/backfill-strip-embed-scripts-16412.ts (#16412)
 *
 * Aplica `stripUnusedEmbedScripts` nas páginas do acervo já commitadas
 * (`workers/site/public/p/{slug}/index.html`). A regeneração
 * (`buildArchivePageHtml`) aplica a mesma função, então as tags não voltam.
 *
 * Lê e grava em `latin1` (1 byte = 1 caractere): a codificação e o fim de
 * linha do arquivo passam intocados, e o único diff é a tag removida.
 * Idempotente.
 *
 * @one-off-validity: expira=2027-03-31 pergunta="as 259 páginas já foram limpas e o gerador filtra as tags?"
 *
 * Uso:
 *   npx tsx scripts/backfill-strip-embed-scripts-16412.ts [--dir workers/site/public/p] [--dry-run]
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { hasFlag, getArg, isMainModule, refuseDryRunValue } from "./lib/cli-args.ts";
import { stripUnusedEmbedScripts } from "./lib/strip-embed-scripts.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_DIR = resolve(ROOT, "workers", "site", "public", "p");

/** Devolve os slugs alterados (ou que seriam alterados, com `dryRun`). */
export function backfillStripEmbedScripts(dir: string, dryRun: boolean): { total: number; changed: string[] } {
  let total = 0;
  const changed: string[] = [];
  for (const slug of readdirSync(dir).sort()) {
    const file = join(dir, slug, "index.html");
    if (!existsSync(file)) continue;
    total++;
    const html = readFileSync(file, "latin1");
    const out = stripUnusedEmbedScripts(html);
    if (out === html) continue;
    changed.push(slug);
    if (!dryRun) writeFileSync(file, out, "latin1");
  }
  return { total, changed };
}

if (isMainModule(import.meta.url)) {
  if (refuseDryRunValue(process.argv.slice(2), "backfill-strip-embed-scripts-16412")) process.exit(2); // #17711
  const argv = process.argv.slice(2);
  const dryRun = hasFlag(argv, "dry-run");
  const { total, changed } = backfillStripEmbedScripts(resolve(getArg(argv, "dir") || DEFAULT_DIR), dryRun);
  console.log(`${dryRun ? "[dry-run] " : ""}${changed.length} de ${total} página(s) ${dryRun ? "seriam alteradas" : "alteradas"}.`);
}
