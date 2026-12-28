/**
 * scripts/externalize-site-assets.ts (#13995)
 *
 * Aplica `externalizeInlineBlocks` a páginas do acervo já commitadas
 * (`workers/site/public/p/{slug}/index.html`) e grava os arquivos comuns em
 * `workers/site/public/assets/comum/`. A página nova já nasce assim
 * (`publish-edition-site-page.ts`, `gen-archive-pages.ts`). Idempotente.
 *
 * Serve também pra reaplicar depois de um script que reescreva o acervo com bloco inline.
 *
 * Uso:
 *   npx tsx scripts/externalize-site-assets.ts --slugs a,b,c [--dry-run]
 *   npx tsx scripts/externalize-site-assets.ts --all [--dry-run]
 *
 * @uso-manual: reaplicar no acervo depois de script que grave bloco inline
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { applyCliAction, getArg, hasFlag, isMainModule } from "./lib/cli-args.ts";
import { externalizeInlineBlocks, writeSharedAssets } from "./lib/site-shared-assets.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function externalizeSitePages(
  publicDir: string,
  slugs: readonly string[],
  dryRun = false,
): { changed: string[]; assets: string[] } {
  const changed: string[] = [];
  const assets = new Set<string>();
  for (const slug of slugs) {
    const file = join(publicDir, "p", slug, "index.html");
    // Slug errado tem que falhar: "0 páginas alteradas" pareceria lote já convertido.
    if (!existsSync(file)) throw new Error(`página inexistente: ${slug}`);
    const html = readFileSync(file, "utf8");
    const result = externalizeInlineBlocks(html);
    for (const name of result.assets.keys()) assets.add(name);
    if (result.html === html) continue;
    changed.push(slug);
    if (dryRun) continue;
    writeSharedAssets(publicDir, result.assets); // antes da página: nunca referência sem arquivo
    writeFileSync(file, result.html, "utf8");
  }
  return { changed, assets: [...assets].sort() };
}

function main(argv: string[]): void {
  const cliExit = applyCliAction(argv, {
    script: "scripts/externalize-site-assets.ts",
    booleans: ["all", "dry-run"],
    values: ["slugs"],
    usage: "uso: npx tsx scripts/externalize-site-assets.ts (--slugs a,b,c | --all) [--dry-run]",
    errorExit: 2,
  });
  if (cliExit !== null) {
    process.exitCode = cliExit;
    return;
  }
  const publicDir = resolve(ROOT, "workers", "site", "public");
  const all = hasFlag(argv, "all");
  const list = (getArg(argv, "slugs") || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (all === list.length > 0) {
    console.error("externalize-site-assets: passe --slugs a,b,c OU --all.");
    process.exitCode = 2;
    return;
  }
  const slugs = all
    ? readdirSync(join(publicDir, "p")).filter((s) => existsSync(join(publicDir, "p", s, "index.html"))).sort()
    : list;
  const dryRun = hasFlag(argv, "dry-run");
  const { changed, assets } = externalizeSitePages(publicDir, slugs, dryRun);
  console.log(
    `${dryRun ? "[dry-run] " : ""}${changed.length} de ${slugs.length} página(s) ${dryRun ? "seriam alteradas" : "alteradas"}; ` +
      `${assets.length} arquivo(s) comum(ns) referenciado(s).`,
  );
}

if (isMainModule(import.meta.url)) main(process.argv.slice(2));
