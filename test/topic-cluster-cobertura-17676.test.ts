/**
 * #17676: o topic-cluster descartava os links da mesma história sem creditar o
 * vencedor, e o bônus de cobertura nunca contava. Títulos e URLs do caso
 * principal são os do pool real da 261204 (alerta sobre criptografia).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { clusterBucket, rankWithinCluster, type Article } from "../scripts/topic-cluster.ts";
import { mergeChunks } from "../scripts/merge-scored-chunks.ts";

const STORY: Article[] = [
  { url: "https://openai.com/index/post-quantum-statement", title: "Joint statement on transition to post-quantum cryptography", published_at: "2026-12-02" },
  { url: "https://www.theguardian.com/technology/no-longer-a-drill", title: "‘No longer a drill’: OpenAI, Anthropic and Microsoft warn", source: "The Guardian (AI)" },
  { url: "https://canaltech.com.br/criptografia", title: "OpenAI, Google e Microsoft defendem reforço na segurança" },
  { url: "https://help.openai.com/post-quantum", title: "Post-quantum FAQ" },
];
const urls = (a: Article): string[] => ((a.cluster_sources ?? []) as Array<{ url: string }>).map((s) => s.url);

describe("cobertura no topic-cluster (#17676)", () => {
  it("os links dobrados viram cluster_sources do vencedor, um por veículo", () => {
    const { kept } = clusterBucket(STORY, 0.5, [[0, 1, 2, 3]]);
    assert.equal(kept.length, 1);
    assert.equal(kept[0].url, STORY[0].url);
    // help.openai.com é o mesmo veículo do vencedor: não é mais uma fonte.
    assert.deepEqual(urls(kept[0]), [STORY[1].url, STORY[2].url]);
  });

  it("a história coberta por 3 veículos ganha +10 na nota", () => {
    const { kept } = clusterBucket([...STORY, { url: "https://x.com.br/outro", title: "Outro assunto" }], 0.5, [[0, 1, 2, 3]]);
    const pool = { lancamento: [], radar: kept, use_melhor: [], video: [] };
    const scores = kept.map((a) => ({ url: a.url, score: 65 }));
    const out = mergeChunks(pool as never, [{ scored: scores }] as never, 15, 0);
    assert.deepEqual(out.all_scored.map((s) => s.score), [75, 65]);
  });

  it("mantém o que o dedup já tinha dobrado, no vencedor e no perdedor, sem repetir veículo", () => {
    const a = { ...STORY[0], cluster_sources: [{ url: "https://g1.globo.com/a" }] };
    const b = { ...STORY[1], cluster_sources: [{ url: "https://exame.com/b" }, { url: "https://g1.globo.com/c" }] };
    const { kept } = clusterBucket([a, b], 0.5, [[0, 1]]);
    assert.deepEqual(urls(kept[0]), ["https://g1.globo.com/a", STORY[1].url, "https://exame.com/b"]);
  });

  it("artigo sem grupo não ganha cluster_sources", () => {
    const { kept } = clusterBucket(STORY, 0.99, []);
    assert.ok(kept.every((a) => a.cluster_sources === undefined));
  });

  it("título placeholder de newsletter não vence a cobertura com título real", () => {
    const ranked = rankWithinCluster([
      { url: "https://t.co/abc", title: "(newsletter:AI Breakfast)" },
      { url: "https://www.politico.eu/dwp", title: "DWP hack was enabled by AI, Andy Burnham tells MPs" },
    ]);
    assert.equal(ranked[0].url, "https://www.politico.eu/dwp");
  });
});
