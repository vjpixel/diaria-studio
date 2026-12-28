/**
 * #13995: blocos <style>/<script> comuns das páginas de edição viram arquivos
 * em /assets/comum, com nome versionado pelo conteúdo.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import {
  externalizeInlineBlocks,
  sharedAssetName,
  writeSharedAssets,
  SHARED_ASSETS_REL_DIR,
} from "../scripts/lib/site-shared-assets.ts";
import { generateArchivePages } from "../scripts/gen-archive-pages.ts";
import { externalizeSitePages } from "../scripts/externalize-site-assets.ts";
import { commitAndPushSitePage } from "../scripts/publish-edition-site-page.ts";
import { backfillDestaqueAnchors } from "../scripts/lib/site-destaque-anchors.ts";
import { editionCtaScript } from "../scripts/lib/edition-page-cta.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PUBLIC = join(ROOT, "workers", "site", "public");
const INLINE_RE = /<style\b[^>]*>|<script(?![^>]*(?:\bsrc=|application\/ld\+json))[^>]*>/gi;

/** #16907: só conta o bloco que o externalizador extrairia; o que ele deixa inline de propósito não. */
function leftover(html: string): string[] {
  return [...externalizeInlineBlocks(html).assets.values()];
}

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "site-assets-13995-"));
}

test("externaliza no mesmo lugar, na mesma ordem, e é idempotente", () => {
  const html =
    `<head><style>a{}</style><script type="application/ld+json">{"a":1}</script></head>` +
    `<body><!-- <style>x{}</style> --><style type='text/css' media="print">b{}</style>` +
    `<script>var s = "<style>";</script><script src="/x.js" defer></script><script type="module">1</script></body>`;
  const { html: out, assets } = externalizeInlineBlocks(html);
  const a = sharedAssetName("a{}", "css");
  const b = sharedAssetName("b{}", "css");
  const js = sharedAssetName('var s = "<style>";', "js");
  assert.equal(
    out,
    `<head><link rel="stylesheet" href="/assets/comum/${a}"><script type="application/ld+json">{"a":1}</script></head>` +
      `<body><!-- <style>x{}</style> --><link rel="stylesheet" href="/assets/comum/${b}" media="print">` +
      `<script src="/assets/comum/${js}"></script><script src="/x.js" defer></script><script type="module">1</script></body>`,
  );
  assert.deepEqual([...assets.values()], ["a{}", "b{}", 'var s = "<style>";']);
  assert.deepEqual(externalizeInlineBlocks(out), { html: out, assets: new Map() });
});

test("gerador: 12 páginas sem nenhum bloco comum embutido, e toda referência existe", () => {
  const dir = tmp();
  try {
    const web =
      `<html><head><style>p{color:red}</style></head><body><h1>T</h1>` +
      `<script>window.x=1</script></body></html>`;
    const posts = Array.from({ length: 12 }, (_, i) => ({
      slug: `edicao-${i}`,
      title: `Edição ${i}`,
      status: "confirmed",
      publish_date: 1_700_000_000 + i * 86_400,
      content: { free: { web } },
    }));
    const pages = join(dir, "public", "p");
    generateArchivePages(posts, pages, join(dir, "public", "sitemap.xml"));
    for (const slug of readdirSync(pages)) {
      const html = readFileSync(join(pages, slug, "index.html"), "utf8");
      assert.deepEqual(html.match(INLINE_RE), null, slug);
      const refs = [...html.matchAll(/\/assets\/comum\/([^"]+)/g)].map((m) => m[1]);
      assert.ok(refs.length >= 4, slug);
      for (const ref of refs) assert.ok(existsSync(join(dir, "public", "assets", "comum", ref)), ref);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("acervo commitado: nome = hash do conteúdo, referência existe e página convertida não tem bloco inline", () => {
  const assetsDir = join(PUBLIC, "assets", "comum");
  const names = readdirSync(assetsDir);
  for (const name of names) {
    const ext = name.endsWith(".css") ? "css" : "js";
    assert.equal(sharedAssetName(readFileSync(join(assetsDir, name), "utf8"), ext), name);
  }
  let converted = 0;
  for (const slug of readdirSync(join(PUBLIC, "p"))) {
    const file = join(PUBLIC, "p", slug, "index.html");
    if (!existsSync(file)) continue;
    const html = readFileSync(file, "utf8");
    const refs = [...html.matchAll(/\/assets\/comum\/([^"]+)/g)].map((m) => m[1]);
    if (refs.length === 0) continue;
    converted++;
    for (const ref of refs) assert.ok(names.includes(ref), `${slug}: falta ${ref}`);
    assert.deepEqual(leftover(html), [], slug);
  }
  assert.ok(converted >= 5);
});

test("acervo convertido: bloco deixado inline de propósito passa, bloco comum esquecido não", () => {
  const onPurpose =
    `<!--[if mso]><style>a{}</style><![endif]--><style data-x="1">b{}</style>` +
    `<script type="module">1</script><script id="y">2</script>`;
  assert.deepEqual(leftover(externalizeInlineBlocks(onPurpose + "<style>c{}</style>").html), []);
  assert.deepEqual(leftover(onPurpose + "<style>c{}</style>"), ["c{}"]);
});

test("#16907: backfill troca a versão ANTIGA do script do modal em arquivo comum", () => {
  const old = `\nvar modal = document.getElementById("diaria-cta-modal");\n/* versão antiga */\n`;
  const oldName = sharedAssetName(old, "js");
  const otherName = sharedAssetName("window.x=1", "js");
  const files = new Map([[oldName, old], [otherName, "window.x=1"]]);
  const tag = (name: string) => `<script src="/assets/comum/${name}"></script>`;
  const page = `<body><a class="headline"><h2>Um</h2></a>${tag(otherName)}${tag(oldName)}</body>`;

  const r = backfillDestaqueAnchors(page, (name) => files.get(name));
  const current = externalizeInlineBlocks(editionCtaScript());
  assert.equal(r.changed, true);
  assert.ok(r.html.includes(`${tag(otherName)}${current.html}</body>`), r.html);
  assert.ok(!r.html.includes(oldName));
  assert.match(r.html, /<h2 id="d1"/);
  assert.deepEqual(r.assets, current.assets);
  assert.equal(backfillDestaqueAnchors(r.html, (name) => files.get(name)).skipped, "ja-atualizada");
  // Referência sem arquivo: não reconhece, e a página fica sem âncora.
  assert.equal(backfillDestaqueAnchors(page, () => undefined).skipped, "sem-script-do-modal");
});

test("_headers: cache imutável para os arquivos comuns", () => {
  const headers = readFileSync(join(PUBLIC, "_headers"), "utf8");
  assert.match(headers, /^\/assets\/comum\/\*\n\s+Cache-Control: public, max-age=31536000, immutable$/m);
});

test("lote: slug inexistente falha; dry-run não grava", () => {
  const dir = tmp();
  try {
    mkdirSync(join(dir, "p", "a"), { recursive: true });
    writeFileSync(join(dir, "p", "a", "index.html"), "<style>a{}</style>");
    assert.throws(() => externalizeSitePages(dir, ["nao-existe"]), /inexistente/);
    assert.deepEqual(externalizeSitePages(dir, ["a"], true).changed, ["a"]);
    assert.equal(existsSync(join(dir, "assets")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("publicação: arquivos comuns entram no commit, e a cópia pro worktree nunca apaga os que já existem", () => {
  const root = tmp();
  const wt = tmp();
  try {
    mkdirSync(join(root, "workers", "site", "public", "p", "s"), { recursive: true });
    writeFileSync(join(root, "workers", "site", "public", "p", "s", "index.html"), "x");
    writeSharedAssets(join(root, "workers", "site", "public"), new Map([["novo.css", "n"]]));
    writeSharedAssets(join(wt, "workers", "site", "public"), new Map([["antigo.css", "a"]]));
    const calls: string[][] = [];
    commitAndPushSitePage(
      root,
      "s",
      (args) => {
        calls.push(args);
        return args[0] === "status" ? "" : "";
      },
      undefined,
      () => "[]",
      () => ({ ok: true, stdout: "", stderr: "" }),
      () => {},
      wt,
    );
    assert.ok(calls.some((c) => c[0] === "add" && c[2] === SHARED_ASSETS_REL_DIR));
    assert.deepEqual(readdirSync(join(wt, ...SHARED_ASSETS_REL_DIR.split("/"))).sort(), ["antigo.css", "novo.css"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(wt, { recursive: true, force: true });
  }
});

test("backfill de âncoras reconhece o script do modal já em arquivo comum", () => {
  const page =
    `<body><h1>T</h1><a href="https://exemplo.com/a"><h2>Um</h2></a>` +
    externalizeInlineBlocks(editionCtaScript()).html +
    `</body>`;
  const first = backfillDestaqueAnchors(page);
  assert.notEqual(first.skipped, "sem-script-do-modal");
  assert.equal(backfillDestaqueAnchors(first.html).changed, false);
});

test("acervo /p: nenhum bloco <style>/<script> idêntico embutido em 10 páginas ou mais", () => {
  const pages = new Map<string, number>(); // nome por conteúdo → em quantas páginas aparece embutido
  let total = 0;
  for (const slug of readdirSync(join(PUBLIC, "p"))) {
    const file = join(PUBLIC, "p", slug, "index.html");
    if (!existsSync(file)) continue;
    total++;
    for (const name of externalizeInlineBlocks(readFileSync(file, "utf8")).assets.keys()) {
      pages.set(name, (pages.get(name) ?? 0) + 1);
    }
  }
  assert.ok(total > 300, `acervo encolheu: ${total}`);
  assert.deepEqual(
    [...pages].filter(([, n]) => n >= 10),
    [],
    "rode `npx tsx scripts/externalize-site-assets.ts --all`",
  );
});
