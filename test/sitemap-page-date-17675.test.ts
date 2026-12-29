/**
 * #17675: a Anthropic não tem RSS e o Stage 1 passou a ler o sitemap oficial.
 * Datas e `lastmod` abaixo são os do sitemap e das páginas reais, lidos em
 * 29/12/2026 (https://www.anthropic.com/sitemap.xml). São inventadas `fora-do-ar`,
 * `no-limite`, `fora-do-limite`, `sem-tag` e `p1` a `p4`.
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import Papa from "papaparse";
import { effectiveDate, fetchSitemapEntries } from "../scripts/lib/fetch-sitemap.ts";
import { DEFAULT_WINDOW_DAYS } from "../scripts/lib/research-window.ts";
import { sitemapPathPrefix } from "../scripts/fetch-rss-batch.ts";

type Pages = Record<string, { lastmod: string; published?: string; title: string; status?: number }>;
const PAGES: Pages = {
  "/research/acceleration-in-ai-capabilities": { lastmod: "2026-12-16T11:39:59.860Z", published: "2026-12-10T00:00:00.000Z", title: "Understanding the acceleration in AI capabilities" },
  "/research/contextual-retrieval": { lastmod: "2026-12-22T19:16:50.574Z", published: "2024-09-19T00:00:00.000Z", title: "Contextual Retrieval" },
  "/research/team/economics": { lastmod: "2026-12-14T21:26:47.998Z", title: "Economics" },
  "/research/fora-do-ar": { lastmod: "2026-12-14T10:00:00.000Z", title: "", status: 500 },
  "/news/risk-report-updates": { lastmod: "2026-12-15T19:04:52.121Z", published: "2026-12-10T00:00:00.000Z", title: "Updating the risk assessments" },
};
const HOST = "https://www.anthropic.com";
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function stub(pages: Pages = PAGES): void {
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    if (url.endsWith("sitemap.xml")) {
      const urls = Object.entries(pages).map(([p, v]) => `<url><loc>${HOST}${p}</loc><lastmod>${v.lastmod}</lastmod></url>`);
      return new Response(`<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.join("")}</urlset>`);
    }
    const page = pages[new URL(url).pathname];
    const date = page.published ? `<meta property="article:published_time" content="${page.published}"/>` : "";
    return new Response(`<html><head><title>${page.title}</title>${date}</head></html>`, { status: page.status ?? 200 });
  }) as typeof fetch;
}

describe("sitemap com data de publicação na página (#17675)", () => {
  it("traz o post novo com a data dele; deixa fora o antigo reeditado e a página de equipe", async () => {
    stub();
    const r = await fetchSitemapEntries({
      url: `${HOST}/sitemap.xml`,
      sourceName: "Anthropic Research",
      days: DEFAULT_WINDOW_DAYS,
      now: new Date("2026-12-14T17:36:00Z"),
      pathPrefix: "/research",
    });
    assert.deepEqual(
      r.articles.map((a) => [a.url.replace(HOST, ""), a.published_at]).sort(),
      [
        ["/research/acceleration-in-ai-capabilities", "2026-12-10T00:00:00.000Z"],
        // Página que não abriu fica com o lastmod: perder post seria pior.
        ["/research/fora-do-ar", "2026-12-14T10:00:00.000Z"],
      ],
    );
  });

  const fetchAll = (pages: Pages) => {
    stub(pages);
    return fetchSitemapEntries({ url: `${HOST}/sitemap.xml`, sourceName: "t", days: DEFAULT_WINDOW_DAYS, now: new Date("2026-12-14T17:36:00Z"), pathPrefix: "/research" });
  };

  it("página de equipe sozinha na janela também fica fora", async () => {
    const r = await fetchAll({ "/research/team/economics": PAGES["/research/team/economics"] });
    assert.deepEqual(r.articles, []);
    assert.equal(r.error, undefined, "semana sem post não é falha");
  });

  it("site que perde a tag de data, ou não abre nenhuma página, vira falha", async () => {
    const semTag = await fetchAll({ "/research/sem-tag": { lastmod: "2026-12-14T10:00:00.000Z", title: "Post sem a tag" } });
    const fora = await fetchAll({ "/research/fora-do-ar": PAGES["/research/fora-do-ar"] });
    for (const r of [semTag, fora]) {
      assert.deepEqual(r.articles, []);
      assert.match(r.error ?? "", /1 post\(s\) do sitemap sem data/);
    }
  });

  it("muitas páginas que não abriram ficam fora: podem ser antigas reeditadas em massa", async () => {
    const down = Object.fromEntries([1, 2, 3, 4].map((n) => [`/research/p${n}`, PAGES["/research/fora-do-ar"]]));
    const r = await fetchAll(down);
    assert.deepEqual(r.articles, []);
    assert.match(r.error ?? "", /4 post\(s\) do sitemap sem data/, "bloqueio do site é falha, não fonte sem novidade");
  });

  it("post do dia-limite entra mesmo sem reedição e com lastmod antes da hora da rodada", async () => {
    const r = await fetchAll({
      "/research/no-limite": { lastmod: "2026-12-10T10:00:00.000Z", published: "2026-12-10T00:00:00.000Z", title: "No limite" },
      "/research/fora-do-limite": { lastmod: "2026-12-09T23:00:00.000Z", published: "2026-12-09T00:00:00.000Z", title: "Fora" },
    });
    assert.deepEqual(r.articles.map((a) => a.title), ["No limite"]);
  });

  it("data no caminho continua valendo mais que a da página", () => {
    const e = { loc: "https://docs.replit.com/updates/2026/10/23/changelog", lastmod: null, published_time: "2026-12-01T00:00:00Z" };
    assert.equal(effectiveDate(e), "2026-10-23T00:00:00.000Z");
  });

  it("as fontes da Anthropic leem o sitemap, cada uma na sua seção", () => {
    const csv = readFileSync(new URL("../seed/sources.csv", import.meta.url), "utf8");
    const rows = Papa.parse<{ Nome: string; URL: string; RSS: string }>(csv, { header: true, skipEmptyLines: true }).data;
    const got = ["Anthropic", "Anthropic Research"].map((n) => {
      const r = rows.find((x) => x.Nome === n)!;
      return [r.RSS, sitemapPathPrefix(r.URL)];
    });
    assert.deepEqual(got, [
      [`${HOST}/sitemap.xml`, "/news"],
      [`${HOST}/sitemap.xml`, "/research"],
    ]);
  });
});
