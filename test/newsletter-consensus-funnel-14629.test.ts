/**
 * #14629 (follow-up da #14615): Status do consenso de newsletters no gate 4.
 * 1. A ordem do funil usada para escolher a saída mais adiantada vem de
 *    `FUNNEL_STAGES`, não de uma lista duplicada à mão.
 * 2. Link de newsletter que a verificação resolveu por redirect (`resolvedFrom`)
 *    casa com o item do funil pela URL de origem, em vez de cair em "desconhecido".
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  consensusStatus, EXIT_ORDER,
  type ConsensusFunnel, type ConsensusFunnelItem, type NewsletterConsensus,
} from "../scripts/lib/newsletter-consensus.ts";
import { buildStage1Funnel, FUNNEL_STAGES, type FunnelStageInput } from "../scripts/lib/stage1-funnel.ts";
import { joinKey } from "../scripts/audit-newsletter-intake.ts";

const group = (over: Partial<NewsletterConsensus> = {}): NewsletterConsensus => ({
  title: "Assunto", url: "https://a.test/x", urls: ["https://a.test/x"], count: 2, newsletters: ["A", "B"],
  score: 80, destino: "fora da edição: corte", the_news: false, ...over,
});
const funnel = (items: ConsensusFunnelItem[]): ConsensusFunnel => ({status: "ok", items});

describe("EXIT_ORDER derivado do funil #14629", () => {
  it("é a ordem de FUNNEL_STAGES sem a coleta", () => {
    assert.deepEqual([...EXIT_ORDER], FUNNEL_STAGES.map((s) => s.id).filter((id) => id !== "collected"));
  });
  it("grupo sem o melhor link escolhe a saída mais adiantada na ordem do funil", () => {
    const g = group({url: "https://a.test/x", urls: ["https://a.test/x", "https://b.test/y", "https://c.test/z"]});
    // verify < categorize < cluster: o mais adiantado é cluster ("duplicado").
    const f = funnel([
      {url: "https://b.test/y", outcome: "dropped", exit_stage: "verify"},
      {url: "https://c.test/z", outcome: "dropped", exit_stage: "cluster"},
    ]);
    assert.equal(consensusStatus(g, f), "Saiu: duplicado");
  });
});

describe("casamento pela URL de origem #14629", () => {
  const SHORT = "https://sho.rt/abc";
  const REAL = "https://real.test/noticia";

  it("link da newsletter = URL de origem do redirect casa com o item do funil", () => {
    const g = group({url: SHORT, urls: [SHORT]});
    const f = funnel([{url: REAL, outcome: "dropped", exit_stage: "dedup", source_urls: [SHORT]}]);
    assert.equal(consensusStatus(g, f, joinKey), "Saiu: repetido");
    // Regressão: sem source_urls o mesmo link caía em desconhecido.
    assert.equal(consensusStatus(g, funnel([{url: REAL, outcome: "dropped", exit_stage: "dedup"}]), joinKey), "Saiu: desconhecido");
  });

  it("URL de origem conta como melhor link do grupo", () => {
    const g = group({url: SHORT, urls: [SHORT, "https://b.test/y"]});
    const f = funnel([
      {url: REAL, outcome: "dropped", exit_stage: "verify", source_urls: [SHORT]},
      {url: "https://b.test/y", outcome: "dropped", exit_stage: "gate1"},
    ]);
    assert.equal(consensusStatus(g, f, joinKey), "Saiu: inacessível");
  });

  it("source_urls malformado no JSON não quebra o Status", () => {
    const f = funnel([{url: REAL, outcome: "dropped", exit_stage: "dedup", source_urls: "x" as unknown as string[]}]);
    assert.equal(consensusStatus(group({url: REAL, urls: [REAL]}), f), "Saiu: repetido");
  });

  it("buildStage1Funnel grava source_urls a partir do resolvedFrom da verificação", () => {
    const inputs: FunnelStageInput[] = FUNNEL_STAGES.map((s, i) => ({json: [], mtimeMs: 1_000_000 + i * 10_000}));
    inputs[0] = {json: [{url: SHORT, title: "t"}, {url: "https://plain.test/1", title: "p"}], mtimeMs: inputs[0].mtimeMs};
    inputs[1] = {json: [{url: REAL, title: "t", resolvedFrom: SHORT}, {url: "https://plain.test/1", title: "p"}], mtimeMs: inputs[1].mtimeMs};
    const m = buildStage1Funnel("261202", inputs);
    const real = m.items.find((i) => i.url === REAL);
    assert.ok(real, "item resolvido presente");
    assert.deepEqual(real!.source_urls, [SHORT]);
    assert.equal(m.items.some((i) => i.url === SHORT), false);
    assert.equal("source_urls" in m.items.find((i) => i.url === "https://plain.test/1")!, false);
  });
});
