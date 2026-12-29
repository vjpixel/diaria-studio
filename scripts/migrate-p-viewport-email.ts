/**
 * migrate-p-viewport-email.ts (#17734, #17735)
 *
 * Conserta as páginas `/p/` já publicadas, sem regerá-las:
 *   - inclui a tag viewport e o CSS de celular logo depois do charset;
 *   - nas versões do script de cadastro que punham o e-mail puro em
 *     `signedUp.email`, passa a mandar o SHA-256, grava com o nome (hash) novo
 *     e reaponta as páginas. O arquivo antigo fica: é imutável e há HTML em
 *     cache apontando para ele.
 *
 * Uso: npx tsx scripts/migrate-p-viewport-email.ts [--dry-run]
 *
 * @uso-manual: conserto do acervo /p/; idempotente
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { applyCliAction, hasFlag, isMainModule } from "./lib/cli-args.ts";
import { SHA256_EMAIL_JS } from "./lib/shared/seo-meta.ts";
import { MOBILE_FIX_STYLE, VIEWPORT_META } from "./lib/site-archive-pages.ts";
import { externalizeInlineBlocks, SHARED_ASSETS_URL, sharedAssetName, writeSharedAssets } from "./lib/site-shared-assets.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** O push das versões anteriores à #16371, com ou sem `event_id`. */
const PLAIN_EMAIL_PUSH_RE =
  /try \{ window\.dataLayer = window\.dataLayer \|\| \[\]; window\.dataLayer\.push\(\{ event: "signedUp", eventProps: \{ email: email(?=[ ,])/;

/** `null` quando o script não manda o e-mail puro. Só o campo `email` muda. */
export function patchSignupEmailHash(js: string): string | null {
  if (!PLAIN_EMAIL_PUSH_RE.test(js)) return null;
  // Mesmo formato de `pushSignupConversionEventJs`: hash em try próprio, o
  // cadastro e o push não dependem dele.
  return js.replace(
    PLAIN_EMAIL_PUSH_RE,
    (push) => `try { var emHash = (${SHA256_EMAIL_JS})(email); } catch (e) {} ${push.replace(/email: email$/, "email: emHash")}`,
  );
}

/** O mesmo `<link>` que o gerador produz ao externalizar `MOBILE_FIX_STYLE`. */
const MOBILE_FIX = externalizeInlineBlocks(MOBILE_FIX_STYLE);

/** Idempotente: o que a página já tem não entra de novo. */
export function addMobileHead(html: string): string {
  const viewport = /<meta[^>]+name=["']viewport["']/i.test(html) ? "" : VIEWPORT_META;
  const style = html.includes(MOBILE_FIX.html) ? "" : MOBILE_FIX.html;
  if (!viewport && !style) return html;
  return html.replace(/<meta charset="utf-8">/i, (charset) => `${charset}${viewport}${style}`);
}

export function migratePages(publicDir: string, dryRun = false): { pages: number; renamed: Map<string, string> } {
  const pDir = join(publicDir, "p");
  const files = readdirSync(pDir)
    .map((slug) => join(pDir, slug, "index.html"))
    .filter((f) => existsSync(f));
  const pages = new Map(files.map((f) => [f, readFileSync(f, "utf8")]));

  // Só as versões que alguma página referencia: as órfãs não ganham cópia.
  const referenced = new Set<string>();
  for (const html of pages.values()) {
    for (const m of html.matchAll(/<script src="\/assets\/comum\/([0-9a-f]+\.js)">/g)) referenced.add(m[1]);
  }
  const dir = join(publicDir, ...SHARED_ASSETS_URL.split("/").filter(Boolean));
  const renamed = new Map<string, string>();
  const assets = new Map<string, string>(MOBILE_FIX.assets);
  for (const name of [...referenced].sort()) {
    const patched = patchSignupEmailHash(readFileSync(join(dir, name), "utf8"));
    if (patched === null) continue;
    const next = sharedAssetName(patched, "js");
    renamed.set(name, next);
    assets.set(next, patched);
  }
  if (!dryRun) writeSharedAssets(publicDir, assets); // antes das páginas: nunca referência sem arquivo

  let changed = 0;
  for (const [file, html] of pages) {
    let out = addMobileHead(html);
    for (const [from, to] of renamed) {
      out = out.replaceAll(`src="${SHARED_ASSETS_URL}/${from}"`, `src="${SHARED_ASSETS_URL}/${to}"`);
    }
    if (out === html) continue;
    changed++;
    if (!dryRun) writeFileSync(file, out, "utf8");
  }
  return { pages: changed, renamed };
}

function main(argv: string[]): void {
  const cliExit = applyCliAction(argv, {
    script: "scripts/migrate-p-viewport-email.ts",
    booleans: ["dry-run"],
    values: [],
    usage: "uso: npx tsx scripts/migrate-p-viewport-email.ts [--dry-run]",
    errorExit: 2,
  });
  if (cliExit !== null) {
    process.exitCode = cliExit;
    return;
  }
  const dryRun = hasFlag(argv, "dry-run");
  const { pages, renamed } = migratePages(resolve(ROOT, "workers", "site", "public"), dryRun);
  for (const [from, to] of renamed) console.log(`${from} -> ${to}`);
  console.log(`${dryRun ? "[dry-run] " : ""}${pages} página(s) ${dryRun ? "seriam alteradas" : "alteradas"}.`);
}

if (isMainModule(import.meta.url)) main(process.argv.slice(2));
