import { test } from "node:test";
import assert from "node:assert/strict";
import { buildResearchQueries, runTitleResearch, formatGateBlock } from "../scripts/lib/diaria/youtube-title-research.ts";

const cases = [
  {
    d1: { title: "Câmara aprova urgência do Marco Legal da IA", url: "https://example.com/camara-marco-legal-ia" },
    relevant: "Marco Legal da Inteligência Artificial: Câmara aprova urgência",
    noise: ["Câmara fria", "Train Camera", "Nikolas em BH", "Câmara aprova urgência de projeto tributário"],
  },
  {
    d1: { title: "Gemini Decision 2 muda decisões com IA", url: "https://example.com/gemini-decision-2" },
    relevant: "Gemini Decision 2: novo modelo de AI",
    noise: ["Gêmeos: tarô de hoje", "Gemini tarot decision for your future"],
  },
];

for (const { d1, relevant, noise } of cases) {
  test(`queries preservam contexto e resumo exclui ruído: ${d1.title}`, async () => {
    const queries = buildResearchQueries(d1);
    assert.equal(queries[0], d1.title);
    assert.ok(queries.every((q) => q.split(/\s+/).length >= 3));
    const run = async (titles: string[]) => runTitleResearch(async (url) => new Response(JSON.stringify({
      items: url.includes("/search?")
        ? titles.map((_, i) => ({ id: { videoId: String(i) } }))
        : titles.map((title, i) => ({ id: String(i), snippet: { title }, statistics: { viewCount: String(10000 - i) } })),
    })), { d1, edition: null, accessToken: "test", apiBase: "https://yt", now: new Date("2026-12-17T00:00:00Z"), maxVideos: 1 });
    const result = await run([...noise, relevant]);
    assert.equal(result.status, "ok");
    assert.deepEqual(result.videos.map((v) => v.title), [relevant]);
    assert.deepEqual(result.top_terms, []);
    const empty = await run(noise);
    assert.equal(empty.status, "no_results");
    assert.deepEqual(empty.top_terms, []);
    assert.match(formatGateBlock(empty), /busca sem resultado relevante/);
  });
}
