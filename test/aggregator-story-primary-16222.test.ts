/**
 * #16222: `tldr.tech/story/{uuid}` é resumo com link pro original — sai como
 * agregador, e o fato fica na URL primária quando ela é conhecida.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isAggregator } from "../scripts/lib/aggregators.ts";
import { isAggregator as isBlocked } from "../scripts/lib/aggregator-blocklist.ts";
import { promotePrimarySource, type ClusterArticle } from "../scripts/lib/cluster-sources.ts";
import { dedup } from "../scripts/dedup.ts";

const TLDR = "https://tldr.tech/story/58eb0a80-2ba6-44f0-aa8f-ebfcf07f0c7b";
const ORIGINAL = "https://www.anthropic.com/news/piloting-a-speed-limit";
const TITLE = "Piloting a speed limit on AI self-improvement";

describe("tldr.tech/story é agregador (#16222)", () => {
  it("as duas listas bloqueiam /story e preservam o resto do domínio", () => {
    assert.equal(isAggregator(TLDR), true);
    assert.equal(isBlocked(TLDR).blocked, true);
    assert.equal(isAggregator("https://tldr.tech/storytelling"), false);
    assert.equal(isBlocked("https://tldr.tech/storytelling").blocked, false);
  });
});

describe("fonte primária no lugar do agregador (#16222)", () => {
  it("item com o original em cluster_sources troca de URL, domínio oficial primeiro", () => {
    const art: ClusterArticle = {
      url: TLDR,
      title: TITLE,
      source: "TLDR AI",
      cluster_sources: [
        { url: "https://exame.com/x", source: "exame.com" },
        { url: ORIGINAL, source: "Anthropic" },
      ],
    };
    assert.equal(promotePrimarySource(art), true);
    assert.equal(art.url, ORIGINAL);
    assert.equal(art.source, "Anthropic");
    assert.equal(art.aggregator_url, TLDR);
    assert.deepEqual(art.cluster_sources?.map((c) => c.url), ["https://exame.com/x"]);
  });

  it("sem original conhecido (ou fora de agregador) não mexe", () => {
    const only: ClusterArticle = { url: TLDR, cluster_sources: [{ url: "https://tldr.tech/ai/2026-12-20" }] };
    assert.equal(promotePrimarySource(only), false);
    assert.equal(only.url, TLDR);
    const normal: ClusterArticle = { url: "https://exame.com/x", cluster_sources: [{ url: ORIGINAL }] };
    assert.equal(promotePrimarySource(normal), false);
    assert.equal(normal.url, "https://exame.com/x");
  });

  it("dedup: o item do TLDR com o original no cluster sobrevive na URL primária", () => {
    const { kept } = dedup(
      [{ url: TLDR, title: TITLE, cluster_sources: [{ url: ORIGINAL, title: TITLE }] }] as never,
      new Set(),
      0.85,
    );
    assert.deepEqual(kept.map((a) => a.url), [ORIGINAL]);
  });

  it("dedup: os dois no pool (caso 261223) deixam só o original", () => {
    const { kept } = dedup(
      [
        { url: TLDR, title: TITLE, summary: "resumo longo do agregador sobre a espera de 14 dias" },
        { url: ORIGINAL, title: TITLE },
      ] as never,
      new Set(),
      0.85,
    );
    assert.deepEqual(kept.map((a) => a.url), [ORIGINAL]);
    assert.equal(kept[0].cluster_sources, undefined);
  });
});
