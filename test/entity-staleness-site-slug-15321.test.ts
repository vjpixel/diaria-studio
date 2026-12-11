/**
 * test/entity-staleness-site-slug-15321.test.ts (#15321)
 *
 * Desde o #15311 `collectHubSources` devolve `editionSlug` no slug da página
 * do SITE (`hubSiteSlug`): a correção histórica de `LEGACY_SLUG_CORRECTIONS`
 * e o corte `seoSlug` dos broadcasts Kit. As menções commitadas das páginas
 * de entidade (`scripts/lib/entities/*.ts`) e `ENTITY_EXCLUDED_EDITIONS`
 * seguem citando o slug do ESP. Sem normalizar, `alibaba` e `xai` voltavam
 * como defasadas para a edição de 2025-09-24, já presente nas duas páginas,
 * e o `regenerate-entity-pages.ts` abria alarme `acao` ao editor.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  findStaleEntityMentions,
  computeEntityAlarmCoverage,
  siteSlugVariants,
  expandToSiteSlugs,
} from "../scripts/lib/entity-staleness-check.ts";
import { findFullTextStaleMentions, computeFullTextCoverage } from "../scripts/lib/entity-fulltext-scan.ts";
import { ENTITY_KEYWORD_PATTERNS } from "../scripts/lib/entities/patterns.ts";
import { ENTITY_LOADERS } from "../scripts/build-entity-page.ts";
import { LEGACY_SLUG_CORRECTIONS } from "../scripts/lib/site-archive-pages.ts";
import type { RawCachedPost } from "../scripts/lib/raw-cached-post.ts";
import type { PublishDateOverridesResult } from "../scripts/lib/beehiiv-publish-date.ts";

const NO_OVERRIDES: PublishDateOverridesResult = { overrides: {}, discarded: [] };
const LEGACY_ALIBABA = "alibaba-lanc-a-tre-s-modelos-de-open-source-e-quebra-32-recordes";
const SITE_ALIBABA = "alibaba-lanca-tres-modelos-de-open-source-e-quebra-32";

/** Mesma derivação de `regenerate-entity-pages.ts`: slug cru do `editionUrl`. */
function realMentionSlugs(): Record<string, Set<string>> {
  const out: Record<string, Set<string>> = {};
  for (const [slug, loader] of Object.entries(ENTITY_LOADERS)) {
    out[slug] = new Set(loader().mentions.map((m) => m.editionUrl.replace(/^https:\/\/diar\.ia\.br\/p\//, "")));
  }
  return out;
}

const noonUtc = (date: string) => Date.parse(`${date}T12:00:00Z`) / 1000;

describe("siteSlugVariants (#15321)", () => {
  it("slug Beehiiv com acento corrompido ganha a forma corrigida do site", () => {
    assert.equal(LEGACY_SLUG_CORRECTIONS[LEGACY_ALIBABA], SITE_ALIBABA);
    assert.ok(siteSlugVariants(LEGACY_ALIBABA).includes(SITE_ALIBABA));
    assert.ok(siteSlugVariants(LEGACY_ALIBABA).includes(LEGACY_ALIBABA));
  });

  it("slug Kit longo ganha o corte de 60 caracteres da página do site", () => {
    const longKit = "openai-anuncia-um-modelo-novo-com-raciocinio-mais-longo-e-mais-barato";
    const variants = siteSlugVariants(longKit);
    assert.ok(variants.some((v) => v.length <= 60 && longKit.startsWith(v)));
  });

  it("slug curto e já correto vira um só, sem repetição", () => {
    assert.deepEqual(siteSlugVariants("tudo-sobre-gemini-3"), ["tudo-sobre-gemini-3"]);
    assert.deepEqual([...expandToSiteSlugs(["a", "a"])], ["a"]);
  });
});

describe("findStaleEntityMentions com o slug do site (#15321)", () => {
  it("a edição de 2025-09-24 (slug Beehiiv legado) não volta como defasada para alibaba nem xai", () => {
    const posts: RawCachedPost[] = [
      {
        slug: LEGACY_ALIBABA,
        title: "Alibaba lança três modelos de open source e quebra 32 recordes",
        subtitle: "E o Grok da xAI ganha concorrência",
        status: "confirmed",
        publish_date: noonUtc("2025-09-24"),
      },
    ];
    const { stale } = findStaleEntityMentions(posts, realMentionSlugs(), NO_OVERRIDES);
    const hits = stale.filter((s) => s.editionSlug === SITE_ALIBABA || s.editionSlug === LEGACY_ALIBABA);
    assert.deepEqual(hits, [], `menções presentes voltaram como defasadas: ${JSON.stringify(hits)}`);
  });

  it("cruzamento: toda menção commitada, vista por collectHubSources, casa o próprio mentions", () => {
    const known = realMentionSlugs();
    let checked = 0;
    for (const [entitySlug, loader] of Object.entries(ENTITY_LOADERS)) {
      const pattern = ENTITY_KEYWORD_PATTERNS[entitySlug];
      if (!pattern) continue;
      const posts: RawCachedPost[] = [];
      const seen = new Set<string>();
      for (const m of loader().mentions) {
        const slug = m.editionUrl.replace(/^https:\/\/diar\.ia\.br\/p\//, "");
        // Menção só no corpo (#8350) não casa por título; o cruzamento é do
        // alarme por título/subtítulo.
        if (seen.has(slug) || !new RegExp(pattern.source, pattern.flags.replace("g", "")).test(m.headline)) continue;
        seen.add(slug);
        posts.push({ slug, title: m.headline, status: "confirmed", publish_date: noonUtc(m.date) });
      }
      checked += posts.length;
      const { stale } = findStaleEntityMentions(posts, known, NO_OVERRIDES);
      const own = stale.filter((s) => s.entitySlug === entitySlug);
      assert.deepEqual(own, [], `[${entitySlug}] menção commitada lida como defasada: ${own.map((s) => s.editionSlug).join(", ")}`);
    }
    assert.ok(checked > 0, "nenhuma menção cruzada — o teste não exercitou nada");
  });

  it("exclusão editorial citada no slug Beehiiv legado também é reconhecida no slug do site", () => {
    // A exclusão real usa o slug do ESP; aqui o mentions vazio força o caminho
    // da exclusão. `expandToSiteSlugs` é o mesmo que a função aplica nelas.
    const excluded = expandToSiteSlugs([LEGACY_ALIBABA]);
    assert.ok(excluded.has(SITE_ALIBABA));
  });

  it("a cobertura do alarme conta a menção de slug legado como visível", () => {
    const posts: RawCachedPost[] = [
      { slug: LEGACY_ALIBABA, title: "Alibaba lança três modelos", status: "confirmed", publish_date: noonUtc("2025-09-24") },
    ];
    const [cov] = computeEntityAlarmCoverage(posts, { alibaba: new Set([LEGACY_ALIBABA]) }, ["alibaba"], NO_OVERRIDES);
    assert.equal(cov.visible, 1);
    assert.equal(cov.total, 1);
  });
});

describe("scanner de texto completo com o slug do site (#15321)", () => {
  const edition = {
    editionSlug: SITE_ALIBABA,
    date: "2025-09-24",
    title: "Alibaba lança três modelos",
    html: "<html><body><article><p>A Alibaba lançou três modelos abertos.</p></article></body></html>",
  };

  it("menção no slug legado não volta como defasada contra a página do site", () => {
    const { stale } = findFullTextStaleMentions(
      [edition],
      { alibaba: /\balibaba\b/i },
      { alibaba: "2025-01-01" },
      { alibaba: new Set([LEGACY_ALIBABA]) },
    );
    assert.deepEqual(stale, []);
  });

  it("exclusão no slug legado vale contra a página do site", () => {
    const { stale } = findFullTextStaleMentions(
      [edition],
      { alibaba: /\balibaba\b/i },
      { alibaba: "2025-01-01" },
      { alibaba: new Set<string>() },
      { alibaba: [LEGACY_ALIBABA] },
    );
    assert.deepEqual(stale, []);
  });

  it("a cobertura de texto completo acha a página da menção de slug legado", () => {
    const cov = computeFullTextCoverage([edition], { alibaba: /\balibaba\b/i }, ["alibaba"], {
      alibaba: new Set([LEGACY_ALIBABA]),
    });
    assert.equal(cov.alibaba, 1);
  });
});
