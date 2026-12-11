/**
 * test/newsletter-consensus-repeated-15261.test.ts (#15261)
 *
 * Corte por repetição (`dedup_destaque_only` sem virar destaque) aparece no
 * consenso do intake e no Status do gate 4 como "repetido" com a edição de
 * origem, inclusive no item fundido (`intra_bucket`) no representante.
 * Caso real 261211: "New Gemini agent integrated in Google Workspace apps".
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildNewsletterConsensus, consensusStatus, type ConsensusLink } from "../scripts/lib/newsletter-consensus.ts";
import { joinKey } from "../scripts/audit-newsletter-intake.ts";

const rep = "https://workspace.google.com/blog/product-announcements/gemini-agent-workspace-apps";
const fused = "https://www.theverge.com/news/2026/12/10/google-gemini-agent-workspace";
const title = "New Gemini agent integrated in Google Workspace apps";
const marker = {
  dedup_destaque_only: "URL publicada em 2026-12-10 fora dos destaques",
  dedup_destaque_only_origin: [{ date: "2026-12-10", section: "RADAR" }],
};
const linksFor = (url: string, score: number): ConsensusLink[] => ["a@example.com", "b@example.com"].map((newsletter) =>
  ({ url, title, newsletter, score, destino: "fora da edição", in_pool: true }));
const okFunnel = (exit_stage: string) => ({ status: "ok" as const, items: [{ url: rep, outcome: "dropped", exit_stage }, { url: fused, outcome: "dropped", exit_stage: "cluster" }] });

describe("#15261 consenso: corte por repetição", () => {
  it("representante com dedup_destaque_only fora da edição: repetido com a origem, nunca 'motivo não registrado'", () => {
    const [row] = buildNewsletterConsensus(linksFor(rep, 80), [{ url: rep, title, ...marker }], [], [], joinKey);
    assert.equal(row.url, rep);
    assert.doesNotMatch(row.destino, /motivo específico não registrado/);
    assert.match(row.destino, /repetido: já saiu em 2026-12-10 \(RADAR\)/);
    assert.equal(row.repeated, "já saiu em 2026-12-10 (RADAR)");
    assert.equal(consensusStatus(row, okFunnel("gate1"), joinKey), "Saiu: repetido (já saiu em 2026-12-10 (RADAR))");
    assert.equal(consensusStatus(row, { status: "missing" }, joinKey), "Saiu: repetido (já saiu em 2026-12-10 (RADAR))");
  });

  it("item fundido por intra_bucket no representante repetido herda o motivo", () => {
    const [row] = buildNewsletterConsensus(linksFor(fused, 70), [{ url: rep, title, ...marker }, { url: fused, title }], [], [
      { url: fused, title, bucket: "radar", match_type: "intra_bucket", matched_highlight: rep, score: 1 },
    ], joinKey);
    assert.equal(row.url, fused);
    assert.match(row.destino, /intra_bucket; fundido em https:\/\/workspace\.google\.com\/\S+, que saiu como repetido: já saiu em 2026-12-10 \(RADAR\)/);
    assert.equal(row.repeated, "já saiu em 2026-12-10 (RADAR)");
    assert.equal(consensusStatus(row, okFunnel("score"), joinKey), "Saiu: repetido (já saiu em 2026-12-10 (RADAR))");
  });

  it("representante que virou destaque: o fundido não é 'repetido'", () => {
    const [row] = buildNewsletterConsensus(linksFor(fused, 70), [{ url: rep, title: "Outro título bem diferente sobre nada", ...marker }],
      [{ url: rep, title: "Outro título bem diferente sobre nada", destination: "D1" }],
      [{ url: fused, match_type: "intra_bucket", matched_highlight: rep, score: 1 }], joinKey);
    assert.equal(row.repeated, undefined);
    assert.match(row.destino, /^fora da edição: intra_bucket$/);
  });

  it("sem o marcador, segue o texto antigo e o Status do funil", () => {
    const [row] = buildNewsletterConsensus(linksFor(rep, 80), [{ url: rep, title }], [], [], joinKey);
    assert.equal(row.repeated, undefined);
    assert.match(row.destino, /motivo específico não registrado/);
    assert.equal(consensusStatus(row, okFunnel("finalize"), joinKey), "Saiu: score");
  });

  it("marcador sem origem gravada: repetido sem data", () => {
    const [row] = buildNewsletterConsensus(linksFor(rep, 80), [{ url: rep, title, dedup_destaque_only: "x" }], [], [], joinKey);
    assert.equal(row.repeated, "já saiu fora dos destaques na janela");
  });
});
