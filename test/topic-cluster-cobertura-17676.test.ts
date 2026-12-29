/**
 * #17676: o topic-cluster descartava os links da mesma história sem creditar o
 * vencedor, e o bônus de cobertura nunca contava. Os 3 primeiros
 * itens de STORY são do pool real da 261204 (alerta sobre criptografia); o 4º e
 * os outros casos são inventados.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { clusterBucket, rankWithinCluster, type Article } from "../scripts/topic-cluster.ts";
import { mergeChunks } from "../scripts/merge-scored-chunks.ts";

const STORY: Article[] = [
  { url: "https://openai.com/index/joint-statement-post-quantum-cryptography", title: "Joint statement on transition to post-quantum cryptography" },
  { url: "https://www.theguardian.com/technology/2026/dec/03/microsoft-google-apple-anthropic-open-ai-joint-statement-urge-to-switch-to-advanced-encryption", title: "‘No longer a drill’: OpenAI, Anthropic and Microsoft call for urgent switch to advanced encryption" },
  { url: "https://g1.globo.com/tecnologia/ciberseguranca/noticia/2026/12/03/openai-google-seguranca-digital.ghtml", title: "OpenAI, Google e Microsoft defendem reforço na segurança digital" },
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
    const a = { ...STORY[0], cluster_sources: [{ url: "https://folha.uol.com.br/a" }] };
    const b = { ...STORY[1], cluster_sources: [{ url: "https://exame.com/b" }, { url: "https://folha.uol.com.br/c" }] };
    const { kept } = clusterBucket([a, b], 0.5, [[0, 1]]);
    assert.deepEqual(urls(kept[0]), ["https://folha.uol.com.br/a", STORY[1].url, "https://exame.com/b"]);
  });

  it("artigo sem grupo não ganha cluster_sources", () => {
    const { kept } = clusterBucket(STORY, 0.99, []);
    assert.ok(kept.every((a) => a.cluster_sources === undefined));
  });

  it("repositório não conta como veículo, e placeholder não vira título de fonte", () => {
    const { kept } = clusterBucket(
      [STORY[0], { url: "https://github.com/x/y", title: "x/y" }, { url: "https://qz.com/z", title: "(newsletter:AI Breakfast)" }],
      0.5,
      [[0, 1, 2]],
    );
    assert.deepEqual(urls(kept[0]), ["https://qz.com/z"]);
    assert.equal((kept[0].cluster_sources as Array<{ title?: string }>)[0].title, undefined);
  });

  it("menção em newsletter do link dobrado do mesmo site segue com o vencedor", () => {
    const { kept } = clusterBucket(
      [{ ...STORY[0], newsletter_mentions: ["TLDR AI"] }, { ...STORY[3], newsletter_mentions: ["AI Breakfast"] }],
      0.5,
      [[0, 1]],
    );
    assert.deepEqual(kept[0].newsletter_mentions, ["tldr ai", "ai breakfast"]);
  });

  it("página paga não vence a aberta da mesma história, nem com título melhor ou fonte cadastrada", () => {
    const open: Article = { url: "https://qz.com/a", title: "(newsletter:X)", verify_verdict: "accessible", discovered_source: true };
    const paid: Article = { url: "https://www.businessinsider.com/a", title: "Título real", verify_verdict: "paywall", highlight_only: true };
    assert.equal(rankWithinCluster([paid, open])[0].url, open.url);
  });

  it("página paga cadastrada não perde para página que ninguém confirmou aberta, nem para repositório", () => {
    const paid: Article = { url: "https://www.bloomberg.com/a", title: "Furo", verify_verdict: "paywall", highlight_only: true };
    for (const other of [
      { url: "https://qz.com/a", verify_verdict: "anti_bot" },
      { url: "https://qz.com/a", verify_verdict: "needs_reverify" },
      { url: "https://github.com/x/y", verify_verdict: "accessible" },
    ]) {
      const ranked = rankWithinCluster([{ ...other, title: "Outro", discovered_source: true }, paid]);
      assert.equal(ranked[0].url, paid.url, other.verify_verdict);
    }
  });

  it("não altera os artigos de entrada", () => {
    const input = [STORY[0], { ...STORY[1], cluster_sources: [{ url: "https://qz.com/z", title: "(newsletter:X)" }] }];
    const before = structuredClone(input);
    clusterBucket(input, 0.5, [[0, 1]]);
    assert.deepEqual(input, before);
  });

  it("título placeholder de newsletter não vence a cobertura com título real", () => {
    const ranked = rankWithinCluster([
      { url: "https://t.co/abc", title: "(newsletter:AI Breakfast)" },
      { url: "https://www.politico.eu/dwp", title: "DWP hack was enabled by AI, Andy Burnham tells MPs" },
    ]);
    assert.equal(ranked[0].url, "https://www.politico.eu/dwp");
  });
});
