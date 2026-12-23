import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stripUnusedEmbedScripts } from "../scripts/lib/strip-embed-scripts.ts";
import { backfillStripEmbedScripts } from "../scripts/backfill-strip-embed-scripts-16412.ts";
import { buildArchivePageHtml } from "../scripts/lib/site-archive-pages.ts";

const PUBLIC = resolve(dirname(fileURLToPath(import.meta.url)), "..", "workers", "site", "public");
const TIKTOK = "<script async id='tiktok-script' src='https://www.tiktok.com/embed.js' type='text/javascript'></script>";
const X =
  "<script async defer id='twitter-wjs' src='https://platform.twitter.com/widgets.js' type='text/javascript'></script>";

function htmlFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? htmlFiles(join(dir, e.name)) : e.name.endsWith(".html") ? [join(dir, e.name)] : [],
  );
}

describe("#16412 — scripts de incorporação sem uso", () => {
  it("nenhuma página publicada carrega script do TikTok ou do X sem post incorporado", () => {
    const files = htmlFiles(PUBLIC);
    assert.ok(files.length > 200, "varredura não achou as páginas");
    const offenders = files.filter((f) => {
      const html = readFileSync(f, "utf8");
      return stripUnusedEmbedScripts(html) !== html;
    });
    assert.deepEqual(offenders, []);
  });

  it("remove só as duas tags, preservando CRLF e o entorno", () => {
    const html = `<head>\r\n</style>${TIKTOK}${X}<style>\r\n</head>`;
    const out = stripUnusedEmbedScripts(html);
    assert.equal(out, "<head>\r\n</style><style>\r\n</head>");
    assert.equal(stripUnusedEmbedScripts(out), out);
  });

  it("pega também aspas duplas, x.com e URL sem protocolo", () => {
    const html = '<script src="//platform.x.com/widgets.js"></script><script src="https://tiktok.com/embed.js">\n</script>';
    assert.equal(stripUnusedEmbedScripts(html), "");
  });

  it("mantém o script do provedor que tem post incorporado, e só o dele", () => {
    const tweet = `<blockquote class="twitter-tweet"></blockquote>${TIKTOK}${X}`;
    assert.equal(stripUnusedEmbedScripts(tweet), `<blockquote class="twitter-tweet"></blockquote>${X}`);
    const tiktok = `<blockquote class='x tiktok-embed'></blockquote>${TIKTOK}${X}`;
    assert.equal(stripUnusedEmbedScripts(tiktok), `<blockquote class='x tiktok-embed'></blockquote>${TIKTOK}`);
  });

  it("não mexe em outros scripts", () => {
    const html = '<script src="https://example.com/embed.js"></script><script src="/a.js?u=https://tiktok.com/x"></script>';
    assert.equal(stripUnusedEmbedScripts(html), html);
  });

  it("o gerador da página de edição não traz as tags de volta", () => {
    const html = buildArchivePageHtml({
      title: "Título",
      slug: "titulo",
      status: "confirmed",
      publish_date: 1_780_000_000,
      content: { free: { web: `<html><head>${TIKTOK}${X}</head><body><p>Oi</p></body></html>` } },
    });
    assert.doesNotMatch(html, /tiktok\.com\/embed\.js|platform\.twitter\.com\/widgets\.js/);
  });

  it("backfill: dry-run não grava; a execução grava e é idempotente", () => {
    const dir = mkdtempSync(join(tmpdir(), "strip-16412-"));
    try {
      mkdirSync(join(dir, "a"));
      const file = join(dir, "a", "index.html");
      writeFileSync(file, `<p>ação</p>${TIKTOK}`);
      assert.deepEqual(backfillStripEmbedScripts(dir, true).changed, ["a"]);
      assert.equal(readFileSync(file, "utf8"), `<p>ação</p>${TIKTOK}`);
      assert.deepEqual(backfillStripEmbedScripts(dir, false).changed, ["a"]);
      assert.equal(readFileSync(file, "utf8"), "<p>ação</p>");
      assert.deepEqual(backfillStripEmbedScripts(dir, false).changed, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
