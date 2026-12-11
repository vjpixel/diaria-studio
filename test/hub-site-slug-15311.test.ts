/**
 * test/hub-site-slug-15311.test.ts (#15311)
 *
 * O hub linkava o slug do ESP, e a página `/p/` do site (a que o sitemap
 * lista e o index-status do GSC acompanha) tinha outro slug em dois casos:
 * slug Beehiiv histórico corrigido (#7280, redirect 301 no antigo) e slug
 * Kit de título longo (o site corta em 60 caracteres). A trava do #4903
 * (`test/hub-index-coverage.test.ts`) via isso só onde existe `data/seo/`,
 * e pulava calada no CI. Aqui:
 *
 * - `hubSiteSlug` e `collectHubSources` emitem o slug do site;
 * - uma trava só com arquivos do repo, que roda igual local e no CI: toda
 *   entrada commitada de `scripts/lib/hubs/*-sources.generated.json` aponta
 *   para uma página que existe em `workers/site/public/p/`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  backfillEditionTitles,
  collectHubSources,
  hubSiteSlug,
  type HubSourceEntry,
} from "../scripts/lib/hub-sources.ts";
import type { RawCachedPost } from "../scripts/lib/raw-cached-post.ts";
import { LEGACY_SLUG_CORRECTIONS } from "../scripts/lib/site-archive-pages.ts";
import { titlesCacheEntryForSlug } from "../scripts/build-hub-page.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PATTERN = /\bclaude\b/i;
const KIT_LONG_SLUG = "so-o-claude-opus-5-5-supera-a-ia-aberta-da-mistral-no-teste-as-cegas";
const KIT_SITE_SLUG = "so-o-claude-opus-5-5-supera-a-ia-aberta-da-mistral-no-teste";

describe("hubSiteSlug (#15311)", () => {
  it("slug histórico corrigido (#7280) vira o slug da página, não o do redirect", () => {
    assert.equal(hubSiteSlug("claude-code-afunda-ac-o-es-da-ibm", "beehiiv"), "claude-code-afunda-acoes-da-ibm");
    assert.equal(hubSiteSlug("claude-code-afunda-ac-o-es-da-ibm"), "claude-code-afunda-acoes-da-ibm");
  });

  it("slug Kit acima de 60 caracteres é cortado como o site corta (seoSlug)", () => {
    assert.equal(hubSiteSlug(KIT_LONG_SLUG, "kit"), KIT_SITE_SLUG);
  });

  it("slug Kit curto e slug Beehiiv longo passam intactos", () => {
    assert.equal(hubSiteSlug("claude-faz-algo", "kit"), "claude-faz-algo");
    const beehiivLong = "pesquisa-aponta-que-ia-pode-agir-de-forma-maliciosa-ao-aprender-a-trapacear";
    assert.equal(hubSiteSlug(beehiivLong, "beehiiv"), beehiivLong);
    assert.equal(hubSiteSlug(beehiivLong), beehiivLong);
  });
});

describe("collectHubSources emite a URL da página do site (#15311)", () => {
  it("post Beehiiv de slug corrigido e post Kit de slug longo", () => {
    const posts: RawCachedPost[] = [
      {
        origin: "beehiiv",
        slug: "claude-code-afunda-ac-o-es-da-ibm",
        title: "Claude Code afunda ações da IBM",
        status: "confirmed",
        publish_date: Date.UTC(2026, 1, 24, 12) / 1000,
      },
      {
        origin: "kit",
        slug: KIT_LONG_SLUG,
        title: "Só o Claude Opus 5.5 supera a IA aberta da Mistral no teste às cegas",
        status: "confirmed",
        public: true,
        publish_date: Date.UTC(2026, 10, 3, 12) / 1000,
      },
    ];
    const { rows } = collectHubSources(posts, PATTERN);
    assert.deepEqual(
      rows.map((r) => [r.editionSlug, r.url]),
      [
        ["claude-code-afunda-acoes-da-ibm", "https://diar.ia.br/p/claude-code-afunda-acoes-da-ibm"],
        [KIT_SITE_SLUG, `https://diar.ia.br/p/${KIT_SITE_SLUG}`],
      ],
    );
  });
});

describe("backfillEditionTitles com slug corrigido (#15311)", () => {
  it("acha o título no titles-cache pelo slug Beehiiv antigo", () => {
    const rows: HubSourceEntry[] = [
      {
        date: "2026-02-24",
        editionSlug: "claude-code-afunda-acoes-da-ibm",
        url: "https://diar.ia.br/p/claude-code-afunda-acoes-da-ibm",
        matchedHeadlines: ["x"],
      },
    ];
    const out = backfillEditionTitles(rows, {
      "claude-code-afunda-ac-o-es-da-ibm": { title: "Claude Code afunda ações da IBM", publishDate: "2026-02-24" },
    });
    assert.equal(out[0].editionTitle, "Claude Code afunda ações da IBM");
  });
});

describe("titlesCacheEntryForSlug: título/capa pelo slug da página (#15311)", () => {
  it("slug corrigido acha a entrada do titles-cache pelo slug Beehiiv antigo", () => {
    // Sem o fallback, os links de prosa com slug corrigido perdiam o
    // `title="Na edição: ..."` (32 a menos no HTML dos hubs, medido no regen).
    assert.ok(titlesCacheEntryForSlug("claude-code-afunda-ac-o-es-da-ibm")?.title);
    assert.equal(
      titlesCacheEntryForSlug("claude-code-afunda-acoes-da-ibm")?.title,
      titlesCacheEntryForSlug("claude-code-afunda-ac-o-es-da-ibm")?.title,
    );
    assert.equal(titlesCacheEntryForSlug("slug-que-nao-existe-15311"), undefined);
  });
});

describe("dados commitados: toda fonte de hub tem página no site (#15311)", () => {
  const hubsDir = resolve(ROOT, "scripts", "lib", "hubs");
  const pagesDir = resolve(ROOT, "workers", "site", "public", "p");
  const files = readdirSync(hubsDir).filter((f) => f.endsWith("-sources.generated.json"));

  it("há arquivos de fontes de hub para conferir", () => {
    assert.ok(files.length > 0, `nenhum *-sources.generated.json em ${hubsDir}`);
  });

  for (const file of files) {
    it(`${file}: cada url aponta para workers/site/public/p/{slug}/index.html`, () => {
      const rows = JSON.parse(readFileSync(resolve(hubsDir, file), "utf8")) as HubSourceEntry[];
      const semPagina = rows
        .filter((r) => r.url.startsWith("https://diar.ia.br/p/"))
        .map((r) => r.url.slice("https://diar.ia.br/p/".length).replace(/\/$/, ""))
        .filter((slug) => !existsSync(resolve(pagesDir, slug, "index.html")));
      const legados = semPagina.filter((s) => LEGACY_SLUG_CORRECTIONS[s]);
      assert.deepEqual(
        semPagina,
        [],
        `${semPagina.length} fonte(s) de ${file} sem página no site: ${semPagina.join(", ")}` +
          (legados.length > 0 ? ` (${legados.length} com slug corrigido pelo #7280: passar por hubSiteSlug)` : ""),
      );
    });
  }
});
