import assert from "node:assert/strict";
import { it } from "node:test";
import { buildNewsletterConsensus, type ConsensusLink } from "../scripts/lib/newsletter-consensus.ts";
import { joinKey } from "../scripts/audit-newsletter-intake.ts";

const url = "https://www.cnbc.com/2026/12/01/nvidia-nemotron-4-open-models.html";
const title = "Nvidia announces Nemotron 4 with open-model champion Huang back at the helm";
const other = "https://www.theverge.com/policy/1049204/tim-teter-jensen-huang-congress-interview";
const links: ConsensusLink[] = ["a@example.com", "b@example.com"].map((newsletter) =>
  ({ url, title, newsletter, score: 81, destino: "fora da edição", in_pool: true }));

it("#14728: corte por título de outra URL não vira motivo da CNBC aprovada no pool", () => {
  const [result] = buildNewsletterConsensus(links, [], [], [
    { url: other, title: "Nvidia’s head lawyer just made Jensen Huang look even worse", dedup_note: "fonte em blacklist editorial (#1760)" },
  ], joinKey);
  assert.equal(result.url, url);
  assert.match(result.destino, /^fora da edição: não selecionado após scoring/);
  assert.ok(result.destino.includes(`cortes de outras URLs associadas: ${other}: fonte em blacklist editorial (#1760)`));
});

it("#14728: motivo da própria URL tem precedência e normaliza tracking", () => {
  const [result] = buildNewsletterConsensus(links, [], [], [
    { url: `${url}?utm_source=test`, dedup_note: "já publicado na janela" },
    { url: other, title, reason: "fonte em blacklist editorial (#1760)" },
  ], joinKey);
  assert.match(result.destino, /^fora da edição: já publicado na janela;/);
  assert.ok(result.destino.includes(`${other}: fonte em blacklist editorial (#1760)`));
});
