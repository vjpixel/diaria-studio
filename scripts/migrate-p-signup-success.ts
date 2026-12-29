/**
 * migrate-p-signup-success.ts (#17714)
 *
 * As páginas `/p/` já publicadas apontam para versões antigas do script de
 * cadastro em `assets/comum/`, que diferem entre si no rastreio de conversão.
 * Este script troca SÓ o trecho do estado de sucesso em cada versão, grava o
 * resultado com o nome (hash) novo e reaponta as páginas. O arquivo antigo
 * fica: é imutável e há HTML em cache apontando para ele.
 *
 * Uso: npx tsx scripts/migrate-p-signup-success.ts [--dry-run]
 *
 * @uso-manual: conserto do acervo /p/; idempotente
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { applyCliAction, hasFlag, isMainModule } from "./lib/cli-args.ts";
import { signupSuccessCollapseJs } from "./lib/shared/signup-success-js.ts";
import { SHARED_ASSETS_URL, sharedAssetName, writeSharedAssets } from "./lib/site-shared-assets.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** O trecho de sucesso anterior à #17707, igual nas cinco versões publicadas. */
const OLD_SUCCESS_RE =
  /var fields = form\.querySelectorAll\("input, button"\);\s*for \(var i = 0; i < fields\.length; i\+\+\) \{\s*fields\[i\]\.disabled = true;\s*fields\[i\]\.style\.display = "none";\s*\}/;

/** `null` quando o script não tem o trecho antigo. */
export function patchSignupSuccess(js: string): string | null {
  return OLD_SUCCESS_RE.test(js) ? js.replace(OLD_SUCCESS_RE, () => signupSuccessCollapseJs()) : null;
}

export function migratePages(publicDir: string, dryRun = false): { pages: number; renamed: Map<string, string> } {
  const dir = join(publicDir, ...SHARED_ASSETS_URL.split("/").filter(Boolean));
  const renamed = new Map<string, string>();
  const assets = new Map<string, string>();
  for (const name of readdirSync(dir).filter((f) => f.endsWith(".js"))) {
    const patched = patchSignupSuccess(readFileSync(join(dir, name), "utf8"));
    if (patched === null) continue;
    const next = sharedAssetName(patched, "js");
    renamed.set(name, next);
    assets.set(next, patched);
  }
  if (!dryRun) writeSharedAssets(publicDir, assets); // antes das páginas: nunca referência sem arquivo
  let pages = 0;
  for (const slug of readdirSync(join(publicDir, "p"))) {
    const file = join(publicDir, "p", slug, "index.html");
    if (!existsSync(file)) continue;
    const html = readFileSync(file, "utf8");
    let out = html;
    for (const [from, to] of renamed) {
      out = out.replaceAll(`src="${SHARED_ASSETS_URL}/${from}"`, `src="${SHARED_ASSETS_URL}/${to}"`);
    }
    if (out === html) continue;
    pages++;
    if (!dryRun) writeFileSync(file, out, "utf8");
  }
  return { pages, renamed };
}

function main(argv: string[]): void {
  const cliExit = applyCliAction(argv, {
    script: "scripts/migrate-p-signup-success.ts",
    booleans: ["dry-run"],
    values: [],
    usage: "uso: npx tsx scripts/migrate-p-signup-success.ts [--dry-run]",
    errorExit: 2,
  });
  if (cliExit !== null) {
    process.exitCode = cliExit;
    return;
  }
  const dryRun = hasFlag(argv, "dry-run");
  const { pages, renamed } = migratePages(resolve(ROOT, "workers", "site", "public"), dryRun);
  for (const [from, to] of renamed) console.log(`${from} -> ${to}`);
  console.log(`${dryRun ? "[dry-run] " : ""}${pages} página(s) ${dryRun ? "seriam reapontadas" : "reapontadas"}.`);
}

if (isMainModule(import.meta.url)) main(process.argv.slice(2));
