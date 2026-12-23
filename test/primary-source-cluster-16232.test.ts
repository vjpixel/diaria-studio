/**
 * #16232: item com URL de agregador e página oficial só em `cluster_sources`
 * precisa chegar ao scorer com `primary_source`. Quem resolve é a troca de URL
 * no dedup (#16222); aqui a cadeia inteira, dedup e depois a marca, com o caso
 * da 261223. Cobertura jornalística agrupada com a oficial não ganha a marca.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { dedup } from "../scripts/dedup.ts";
import { annotatePrimarySourceAllBuckets } from "../scripts/lib/audience-affinity.ts";

const OFFICIAL = "https://www.anthropic.com/news/piloting-a-speed-limit";
const TITLE = "Piloting a speed limit on AI self-improvement";

function scoringInput(url: string): Array<{ url: string; primary: boolean }> {
  const { kept } = dedup(
    [{ url, title: TITLE, cluster_sources: [{ url: OFFICIAL, title: TITLE }] }] as never,
    new Set(),
    0.85,
  );
  annotatePrimarySourceAllBuckets({ radar: kept });
  return kept.map((a) => ({
    url: a.url,
    primary:
      (a as { audience_affinity?: { matched: string[] } }).audience_affinity?.matched.includes(
        "primary_source:true",
      ) ?? false,
  }));
}

describe("fonte primária que estava só em cluster_sources (#16232)", () => {
  it("261223: o item do tldr.tech/story vai ao score na URL da Anthropic, com a marca", () => {
    assert.deepEqual(scoringInput("https://tldr.tech/story/58eb0a80-2ba6-44f0-aa8f-ebfcf07f0c7b"), [
      { url: OFFICIAL, primary: true },
    ]);
  });

  it("reportagem com a página oficial no cluster segue na própria URL, sem a marca", () => {
    const url = "https://canaltech.com.br/inteligencia-artificial/anthropic-testa-limite-de-velocidade/";
    assert.deepEqual(scoringInput(url), [{ url, primary: false }]);
  });
});
