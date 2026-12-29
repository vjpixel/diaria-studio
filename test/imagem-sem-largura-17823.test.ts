/** #17823: imagem sem largura fazia a página rolar para o lado no desktop. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { buildArchivePageHtml, constrainUnsizedImages } from "../scripts/lib/site-archive-pages.ts";

const PAGES = resolve(import.meta.dirname, "..", "workers/site/public/p");

describe("imagem sem largura no acervo (#17823)", () => {
  it("a geração limita a imagem, com ou sem style, e não toca a que tem largura", () => {
    const sized = '<img width="100%" src="b.jpg"><img style="width:40px" src="c.jpg">';
    const html = buildArchivePageHtml({
      slug: "x",
      title: "X",
      status: "confirmed",
      content: {
        free: {
          web: `<html><head></head><body><img style="margin:auto" src="a.jpg"/><img src="d.jpg">${sized}</body></html>`,
        },
      },
    });
    assert.ok(html.includes('<img style="max-width:100%;margin:auto" src="a.jpg"/>'));
    assert.ok(html.includes('<img style="max-width:100%;" src="d.jpg">'));
    assert.ok(html.includes(sized));
  });

  it("nenhuma página publicada tem imagem sem limite de largura", () => {
    const bad = readdirSync(PAGES).filter((slug) => {
      const file = resolve(PAGES, slug, "index.html");
      if (!existsSync(file)) return false;
      const html = readFileSync(file, "utf8");
      return constrainUnsizedImages(html) !== html;
    });
    assert.deepEqual(bad, []);
  });
});
