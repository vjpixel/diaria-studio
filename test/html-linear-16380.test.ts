/**
 * #16380: os extratores de HTML têm custo proporcional à entrada e devolvem o
 * mesmo que as regexes que substituíram.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  matchElement,
  matchTagAttr,
  matchTextElement,
  stripComments,
  stripElements,
  stripTags,
} from "../scripts/lib/html-linear.ts";
import { htmlToText } from "../scripts/fetch-source-text.ts";
import { extractOgFromBody } from "../scripts/lib/extract-og.ts";
import { enrichArticles, extractMetadata, extractMetaRefreshUrl } from "../scripts/enrich-inbox-articles.ts";
import { extractDateFromBody } from "../scripts/lib/extract-date.ts";
import { detectPaywallSignals } from "../scripts/lib/diaria/paywall-preview.ts";
import { extractPageTitle } from "../scripts/lib/consensus-title-resolve.ts";
import { extractFeedsFromHtml } from "../scripts/discover-rss.ts";
import { stripHtmlBasic } from "../scripts/lib/strip-html.ts";
import { enrichEntry } from "../scripts/lib/fetch-sitemap.ts";

const SIZE = 2 * 1024 * 1024;
/**
 * Folga para runner carregado: o medido local fica abaixo de 0,4 s, e a versão
 * quadrática levava horas nestas entradas.
 */
const BUDGET_MS = 3000;

const MALFORMED = [
  "<", "<meta ", "<!--", "<script>", "<li ", "<title", "<title>", "<p>", "<time ", "<article>",
  '<meta property="og:title" ', '<meta content="a" ', '<x class="byline">', "<link ",
  '<meta itemprop="isAccessibleForFree" ', '<script type="application/ld+json">',
  'class="a" ', '>class="publish" ', "<script ", '<a href=x><time datetime="a">', '<a x=">" ', "<li x='>' ", '<a x=">', '<a x="',
];

const EXTRACTORS: Record<string, (s: string) => unknown> = {
  htmlToText,
  extractOgFromBody,
  extractMetadata,
  extractMetaRefreshUrl: (s) => extractMetaRefreshUrl(s, "https://a.example/"),
  extractDateFromBody,
  detectPaywallSignals: (s) => detectPaywallSignals(s, ""),
  extractPageTitle,
  extractFeedsFromHtml: (s) => extractFeedsFromHtml(s, "https://a.example/"),
  stripHtmlBasic,
};

const fill = (piece: string) => piece.repeat(Math.ceil(SIZE / piece.length)).slice(0, SIZE);

describe("2 MB de entrada malformada (#16380)", () => {
  for (const [name, fn] of Object.entries(EXTRACTORS)) {
    it(name, () => {
      for (const piece of MALFORMED) {
        const input = fill(piece);
        const started = performance.now();
        fn(input);
        const ms = performance.now() - started;
        assert.ok(ms < BUDGET_MS, `${JSON.stringify(piece)}: ${ms.toFixed(0)} ms`);
      }
    });
  }
  it("título enorme passa pelos limpadores de título sem travar", async () => {
    for (const piece of [".", " ", "a ", " - ", "… "]) {
      const html = `<title>${fill(piece)}x</title>`;
      const started = performance.now();
      await enrichArticles([{ url: "https://a.example/p", source: "inbox" }], async () => html);
      const ms = performance.now() - started;
      assert.ok(ms < BUDGET_MS, `${JSON.stringify(piece)}: ${ms.toFixed(0)} ms`);
    }
  });
  it("enrichEntry (sitemap)", async () => {
    const original = globalThis.fetch;
    try {
      for (const piece of MALFORMED) {
        const input = fill(piece);
        globalThis.fetch = (async () => new Response(input)) as unknown as typeof fetch;
        const started = performance.now();
        await enrichEntry({ loc: "https://a.example/p", lastmod: null });
        const ms = performance.now() - started;
        assert.ok(ms < BUDGET_MS, `${JSON.stringify(piece)}: ${ms.toFixed(0)} ms`);
      }
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe("equivalência com as regexes substituídas, em sopa de tags (#16380)", () => {
  const PIECES = [
    "<meta ", "<meta", "<title", "<title>", "</title>", "<p", "</p>", "<script", "</script >", "<!--", "-->",
    "<", ">", " ", "a", "\n", '"', "'", "property=", "property='og:title'", 'property="og:title"',
    "content=", 'content="', "content='", 'content="x>y"', "<br>", "<x>", "<ol>",
  ];
  /** Gerador determinístico (LCG): a falha é reproduzível. */
  function soups(count: number): string[] {
    let seed = 16380;
    const next = (n: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % n;
    };
    return Array.from({ length: count }, () =>
      Array.from({ length: 1 + next(24) }, () => PIECES[next(PIECES.length)]).join(""),
    );
  }
  const spec = { tag: /<meta/gi, key: /property=["']og:title["']/gi, value: /content=["']/gi };
  const cases: Array<[string, (s: string) => unknown, (s: string) => unknown]> = [
    ["stripTags", (s) => s.replace(/<[^>]+>/g, " "), (s) => stripTags(s, " ")],
    ["stripComments", (s) => s.replace(/<!--[\s\S]*?-->/g, " "), (s) => stripComments(s, " ")],
    ["stripElements", (s) => s.replace(/<(script|p)\b[\s\S]*?<\/\1\s*>/gi, " "), (s) => stripElements(s, ["script", "p"], " ")],
    ["matchElement", (s) => s.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? null, (s) => matchElement(s, /<title/gi, /<\/title>/gi)],
    ["matchTextElement", (s) => s.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1] ?? null, (s) => matchTextElement(s, /<title/gi, "</title>")],
    [
      "matchTagAttr",
      (s) => s.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)?.[1] ?? null,
      (s) => matchTagAttr(s, spec),
    ],
    [
      "matchTagAttr (valor primeiro)",
      (s) => s.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i)?.[1] ?? null,
      (s) => matchTagAttr(s, { ...spec, valueFirst: true }),
    ],
  ];
  const inputs = soups(20000);
  for (const [name, regex, linear] of cases) {
    it(name, () => {
      for (const s of inputs) assert.deepEqual(linear(s), regex(s), JSON.stringify(s));
    });
  }
});
