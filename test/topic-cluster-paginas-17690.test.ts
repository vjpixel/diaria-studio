import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { agyGroupsByBucket, clusterCategorized, type CategorizedInput } from "../scripts/topic-cluster.ts";
import { isGenericListingPage } from "../scripts/lib/index-page-dedup.ts";
import { hfModelName, splitByModelPage } from "../scripts/lib/model-page.ts";

const G = "https://www.theguardian.com";
const bucket = (radar: CategorizedInput["radar"]): CategorizedInput => ({ lancamento: [], radar, use_melhor: [], video: [] });
const groupsFor = (radar: number[][]) => ({ lancamento: [], radar, use_melhor: [], video: [] });
const card = (slug: string, size: string) => ({
  url: `https://huggingface.co/${slug}`,
  title: slug,
  summary: `Text Generation model with ${size} parameters. Download, explore files and run on Hugging Face.`,
});

describe("#17690 — página de listagem fora do pool", () => {
  it("reconhece seção e tag pela URL, sem depender do título", () => {
    for (const u of [
      `${G}/technology/artificialintelligenceai`,
      `${G}/technology/technology+artificialintelligenceai`,
      `${G}/technology/internet`,
      `${G}/us/technology`,
      "https://es.wired.com/tag/inteligencia-artificial",
      "https://venturebeat.com/category/infrastructure",
    ]) assert.equal(isGenericListingPage(u, "AI (artificial intelligence)"), true, u);
  });

  it("não derruba matéria do Guardian nem release do GitHub", () => {
    for (const u of [
      `${G}/technology/2026/dec/28/openai-model-launch`,
      `${G}/technology/video/2026/dec/28/black-box-the-chatbots-spirals-episode-1`,
      "https://github.com/anthropics/claude-code/releases/tag/v2.1.323",
      "https://example.com/topics/how-we-built-our-agent",
      "https://openai.com/index/sora/",
    ]) assert.equal(isGenericListingPage(u, "Sora"), false, u);
  });

  const listing = { url: `${G}/technology/artificialintelligenceai`, title: "AI (artificial intelligence)", summary: "Anthropic raises", score: 15 };
  const news = { url: `${G}/technology/2026/dec/03/anthropic-ipo`, title: "Anthropic files for IPO", summary: "Anthropic files", score: 67, discovered_source: true };

  it("não vence o grupo nem vira fonte de cobertura", () => {
    // índices do agy valem sobre o pool já sem a listagem
    const out = clusterCategorized(bucket([listing, news]), 0.5, groupsFor([]));
    assert.deepEqual(out.radar.map((a) => a.url), [news.url]);
    assert.equal(out.radar[0].cluster_sources, undefined);
    assert.deepEqual(out.listing_pages_removed, [listing.url]);
  });

  it("o agy recebe o mesmo pool sem a listagem", async () => {
    const seen: string[][] = [];
    await agyGroupsByBucket(bucket([listing, news]), async (texts) => { seen.push(texts); return []; });
    assert.equal(seen.flat().length, 1);
  });

  it("link pinado pelo editor fica", () => {
    for (const pin of [{ flag: "editor_submitted" }, { flag: "editor_added" }, { editor_submitted: true }]) {
      assert.equal(clusterCategorized(bucket([{ ...listing, ...pin }]), 0.5).radar.length, 1, JSON.stringify(pin));
    }
  });
});

describe("#17690 — modelos distintos do Hugging Face", () => {
  const trio = [
    card("nvidia/Nemotron-Labs-Cascade-3-30B-A3B", "32B"),
    card("perplexity-ai/hydra-1-flash", "321B"),
    card("PrimeIntellect/INTELLECT-4", "400B"),
  ];

  it("não se agrupam, nem pelo agy nem pelo Jaccard do resumo de molde", () => {
    assert.equal(clusterCategorized(bucket(trio), 0.5, groupsFor([[0, 1, 2]])).radar.length, 3);
    assert.equal(clusterCategorized(bucket(trio), 0.5).radar.length, 3);
  });

  it("o mesmo modelo por links diferentes continua agrupado", () => {
    const hy = [
      card("tencent/Hy4-flash", "220B"),
      card("unsloth/Hy4-flash-GGUF", "220B"),
      { url: "https://example.com/tencent-hy4", title: "Tencent lança o Hy4-flash", summary: "modelo aberto" },
    ];
    const out = clusterCategorized(bucket(hy), 0.5, groupsFor([[0, 1, 2]]));
    assert.equal(out.radar.length, 1);
    assert.equal(out.clusters[0].member_urls.length, 3);
  });

  it("num grupo misto, cada notícia segue o modelo que cita", () => {
    const groups = splitByModelPage([
      card("zai-org/GLM-5.4", "700B"),
      card("zai-org/GLM-5.4-Flash", "30B"),
      { url: "https://a.com/x", title: "GLM-5.4 Flash chega", summary: "" },
      { url: "https://b.com/y", title: "Z.ai anuncia o GLM-5.4", summary: "" },
    ]);
    assert.deepEqual(groups.map((g) => g.map((m) => new URL(m.url).pathname)), [["/zai-org/GLM-5.4", "/y"], ["/zai-org/GLM-5.4-Flash", "/x"]]);
  });

  it("blog, paper e space não contam como página de modelo", () => {
    for (const p of ["blog/allenai/molmo3", "papers/2611.34232", "spaces/google/cellgemma", "OVHcloud"]) {
      assert.equal(hfModelName(`https://huggingface.co/${p}`), null, p);
    }
  });
});
