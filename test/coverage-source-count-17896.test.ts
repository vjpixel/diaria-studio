import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { coverageSourceCount } from "../scripts/lib/coverage-bonus.ts";
import { mergeChunks } from "../scripts/merge-scored-chunks.ts";

// Grupos reais da edição 261230.
const guardian = {
  url: "https://www.theguardian.com/technology/video/2026/dec/28/black-box-the-chatbots-spirals-episode-1",
  title: "Black Box: The Chatbots",
  cluster_sources: [
    { url: "https://www.theguardian.com/news/audio/2026/dec/28/black-box-the-chatbots-spirals-podcast", title: "Black Box: The Chatbots" },
    { url: "https://www.theguardian.com/news/audio/2026/dec/29/black-box-the-chatbots-14-days-podcast", title: "Black Box: The Chatbots" },
    { url: "https://www.theguardian.com/technology/video/2026/dec/29/black-box-the-chatbots-14-days-episode-2", title: "Black Box: The Chatbots" },
  ],
};
const agentFirst = {
  url: "https://agentfirst.ai/?shad=1",
  title: "AgentFirst: Is your business agent-first?",
  cluster_sources: [{ url: "https://agentgrader.org/?x=1", title: "AgentFirst: Is your business agent-first?" }],
};
const independent = {
  url: "https://www.theguardian.com/us-news/2026/dec/27/trump-chip-export-sales-china-legislation",
  title: "Trump says he will not veto bill to toughen controls on AI chip exports",
  cluster_sources: [
    {
      url: "https://www.pbs.org/newshour/politics/trump-says-he-wont-sign-ai-chips-export-control-bill",
      title: "Trump says he won’t sign AI chips export control bill but it will become law without him",
    },
  ],
};

describe("coverageSourceCount (#17896)", () => {
  it("links do mesmo veículo não contam", () => {
    assert.equal(coverageSourceCount(guardian), 0);
    // mesmo sem a coincidência de título, o domínio basta
    const retitled = guardian.cluster_sources.map((s, i) => ({ ...s, title: `Outro título ${i}` }));
    assert.equal(coverageSourceCount({ ...guardian, cluster_sources: retitled }), 0);
  });

  it("espelho de mesmo título em outro domínio não conta", () => {
    assert.equal(coverageSourceCount(agentFirst), 0);
  });

  it("cobertura independente conta, um por domínio registrável", () => {
    assert.equal(coverageSourceCount(independent), 1);
    const twice = [
      ...independent.cluster_sources,
      { url: "https://video.pbs.org/outro", title: "Outra página da PBS" },
    ];
    assert.equal(coverageSourceCount({ ...independent, cluster_sources: twice }), 1);
  });

  it("título placeholder não prova espelho", () => {
    const article = {
      url: "https://a.com/x",
      title: "(inbox)",
      cluster_sources: [
        { url: "https://b.com/x", title: "(inbox)" },
        { url: "https://c.com/x", title: "(inbox)" },
      ],
    };
    assert.equal(coverageSourceCount(article), 2);
  });

  it("merge-scored-chunks: só a cobertura independente leva o bônus", () => {
    const pool = [guardian, agentFirst, independent].map((a) => structuredClone(a));
    const result = mergeChunks(
      { radar: pool } as never,
      [{ all_scored: pool.map((a) => ({ url: a.url, score: 60 })) }],
      10,
    );
    const score = new Map(result.all_scored.map((p) => [p.url, p.score]));
    assert.equal(score.get(guardian.url), 60);
    assert.equal(score.get(agentFirst.url), 60);
    assert.equal(score.get(independent.url), 65);
    // os links continuam em cluster_sources
    assert.equal(pool[0].cluster_sources.length, 3);
  });
});
