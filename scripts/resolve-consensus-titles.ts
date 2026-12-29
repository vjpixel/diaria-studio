/**
 * resolve-consensus-titles.ts (#15913)
 *
 * Uso: npx tsx scripts/resolve-consensus-titles.ts --edition-dir data/editions/AAMMDD
 *
 * Roda entre `audit-newsletter-intake.ts` e o dispatch do `scorer-chunk` do
 * consenso. Lê `_internal/newsletter-consensus-unscored.json`, busca o título
 * real dos itens com título placeholder e:
 *  - regrava o arquivo com os títulos resolvidos (insumo do scorer-chunk);
 *  - grava `_internal/newsletter-resolved-titles.json` (`[{url,title}]`), que a
 *    auditoria lê como metadado, para a re-auditoria não perder o título;
 *  - acrescenta as falhas em `_internal/newsletter-fetch-failures.json`
 *    (`[{url,reason}]`), sem duplicar URL, nunca inventando título.
 * Fail-soft: informativo, nunca bloqueia o gate.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { isMainModule, parseArgs, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { resolveConsensusTitles, type FetchLike } from "./lib/consensus-title-resolve.ts";
refuseDryRunEntrypoint(import.meta.url, "resolve-consensus-titles.ts"); // #17821

export const RESOLVED_TITLES_FILE = "newsletter-resolved-titles.json";
const readJson = (path: string): unknown => { try { return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined; } catch { return undefined; } };

export async function run(internal: string, fetchImpl?: FetchLike) {
  const unscoredPath = resolve(internal, "newsletter-consensus-unscored.json");
  const doc = readJson(unscoredPath) as {articles?: Array<Record<string, unknown>>; categorized?: Record<string, unknown>} | undefined;
  if (!doc || !Array.isArray(doc.articles)) return {resolved: 0, failed: 0, skipped: true};
  const {articles, resolved, failures} = await resolveConsensusTitles(doc.articles, {fetchImpl});
  if (resolved.length) {
    writeFileSync(unscoredPath, JSON.stringify({...doc, articles, categorized: {...doc.categorized, radar: articles, lancamento: [], use_melhor: [], video: []}}, null, 2) + "\n");
    const prevRaw = readJson(resolve(internal, RESOLVED_TITLES_FILE));
    const prev = (Array.isArray(prevRaw) ? prevRaw : []) as Array<{url: string; title: string}>;
    const byUrl = new Map(prev.map((p) => [p.url, p]));
    for (const r of resolved) byUrl.set(r.url, r);
    writeFileSync(resolve(internal, RESOLVED_TITLES_FILE), JSON.stringify([...byUrl.values()], null, 2) + "\n");
  }
  if (failures.length) {
    const prevRaw = readJson(resolve(internal, "newsletter-fetch-failures.json"));
    const prev = (Array.isArray(prevRaw) ? prevRaw : []) as Array<{url?: string; reason?: string}>;
    const seen = new Set(prev.map((p) => p.url));
    writeFileSync(resolve(internal, "newsletter-fetch-failures.json"),
      JSON.stringify([...prev, ...failures.filter((f) => !seen.has(f.url))], null, 2) + "\n");
  }
  return {resolved: resolved.length, failed: failures.length, skipped: false, failures};
}

if (isMainModule(import.meta.url)) {
  const {values} = parseArgs(process.argv.slice(2));
  if (!values["edition-dir"]) { console.error("uso: --edition-dir data/editions/AAMMDD"); process.exitCode = 1; }
  else run(resolve(values["edition-dir"], "_internal")).then((r) => console.log(JSON.stringify(r)))
    .catch((e) => console.error(`[resolve-consensus-titles] WARN ${String(e)}`));
}
