import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { removeCurrentHighlightRepeats } from "../scripts/apply-same-fact-removal.ts";
import {
  isGenericListingPage,
  isIndexPageOfHighlight,
  summaryNamesHighlightProduct,
} from "../scripts/lib/index-page-dedup.ts";

const D1 = {
  article: {
    url: "https://blog.google/innovation-and-ai/models-and-research/gemini-models/introducing-gemini-helium/",
    title: "Google lança o Gemini Helium, seu modelo mais rápido",
    summary: "O Gemini Helium chega ao app e à API.",
  },
};
// Caso real da 261222: página-índice com resumo sobre o Helium.
const INDEX = {
  url: "https://blog.google/innovation-and-ai/models-and-research/gemini-models/",
  title: "Gemini Models",
  summary: "O Gemini Helium é o modelo mais recente da família, com ganhos de latência.",
};

describe("#16104 página-índice no RADAR repete o D1", () => {
  it("261222: remove a página-índice e guarda o item completo para restauração", () => {
    const approved = { highlights: [D1], radar: [INDEX] };
    const r = removeCurrentHighlightRepeats(approved, "261222");
    assert.deepEqual(r.approved.radar, []);
    assert.equal(r.removed.length, 1);
    assert.equal(r.removed[0].evidence, "index-page");
    assert.deepEqual(r.removed[0].item, INDEX);
    assert.equal(r.removed[0].matched_url, D1.article.url);
  });

  it("sinal do resumo isolado: URL fora do índice, título genérico, resumo nomeia o produto", () => {
    const item = { url: "https://example.com/ai/modelos-do-google", title: "Modelos do Google", summary: "O Helium é a novidade." };
    const r = removeCurrentHighlightRepeats({ highlights: [D1], radar: [item] }, "261222");
    assert.equal(r.removed.length, 1);
    assert.equal(r.removed[0].evidence, "summary");
  });

  it("retry é estável", () => {
    const first = removeCurrentHighlightRepeats({ highlights: [D1], radar: [INDEX] }, "261222");
    assert.equal(removeCurrentHighlightRepeats(first.approved, "261222").removed.length, 0);
  });

  it("item pinado pelo editor nunca é removido", () => {
    const pinned = { ...INDEX, flag: "editor_submitted" };
    const r = removeCurrentHighlightRepeats({ highlights: [D1], radar: [pinned] }, "261222");
    assert.deepEqual(r.approved.radar, [pinned]);
  });

  it("falso positivo: item legítimo de outro assunto sobrevive", () => {
    const legit = [
      { url: "https://blog.google/technology/ai/gemini-helium-benchmarks-explained-by-researchers/", title: "Researchers dissect Gemini Helium benchmarks claim", summary: "x" },
      { url: "https://www.anthropic.com/news/claude-opus-5-5", title: "Introducing Claude Opus 5.5", summary: "Novo modelo da Anthropic com foco em código." },
      { url: "https://blog.google/products/maps/new-maps-feature/", title: "A new Maps feature for commuters", summary: "Rotas melhores no trânsito." },
      { url: "https://www.anthropic.com/claude-code", title: "Claude Code", summary: "Agente de código no terminal." },
    ];
    const r = removeCurrentHighlightRepeats({ highlights: [D1], radar: legit.slice(1) }, "261222");
    assert.equal(r.removed.length, 0, JSON.stringify(r.removed));
  });
});

describe("#16104 predicados", () => {
  it("isIndexPageOfHighlight exige ancestral de path no mesmo host", () => {
    assert.equal(isIndexPageOfHighlight(INDEX.url, D1.article.url), true);
    assert.equal(isIndexPageOfHighlight(D1.article.url, INDEX.url), false);
    assert.equal(isIndexPageOfHighlight("https://blog.google/", D1.article.url), false); // raiz
    assert.equal(isIndexPageOfHighlight("https://blog.google/innovation-and-ai/", D1.article.url), false); // 1 segmento
    assert.equal(isIndexPageOfHighlight(INDEX.url.replace("blog.google", "other.com"), D1.article.url), false);
    assert.equal(isIndexPageOfHighlight(undefined, D1.article.url), false);
  });

  it("isGenericListingPage: título == segmento de listagem; página de produto não casa", () => {
    assert.equal(isGenericListingPage(INDEX.url, "Gemini Models"), true);
    assert.equal(isGenericListingPage("https://example.com/company/blog/", "Blog"), true);
    assert.equal(isGenericListingPage(INDEX.url, "Gemini Models: what is new this week"), false);
    assert.equal(isGenericListingPage("https://www.anthropic.com/claude-code", "Claude Code"), false);
    assert.equal(isGenericListingPage("https://example.com/", "Blog"), false);
    assert.equal(isGenericListingPage("https://example.com/models", "Models"), false); // 1 segmento
  });

  it("summaryNamesHighlightProduct só vale com título genérico", () => {
    assert.equal(summaryNamesHighlightProduct(INDEX, D1.article), "helium");
    const specific = { url: "https://example.com/news/openai-sora-shutdown-explained", title: "OpenAI shuts down Sora video app after backlash", summary: "Comparado ao Helium do Google." };
    assert.equal(summaryNamesHighlightProduct(specific, D1.article), null);
    assert.equal(summaryNamesHighlightProduct({ ...INDEX, summary: "" }, D1.article), null);
  });
});
