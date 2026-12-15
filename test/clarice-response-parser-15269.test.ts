import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { extractSuggestions, probeClariceDetects } from "../scripts/lib/diaria/clarice-correct-engine.ts";
import { parseClariceSuggestions } from "../scripts/lib/schemas/clarice-suggestions.ts";
import { applyChunkSuggestions } from "../scripts/lib/diaria/clarice-chunk.ts";
import { snapshotRaw, markHumanized, runClariceRest } from "../scripts/weekly-summaries-passes.ts";
import type { WeeklySummariesFile } from "../scripts/lib/weekly-summaries.ts";

// Resposta REST real capturada em 15/12/2026 para este texto, sem credenciais.
const fixture = JSON.parse(readFileSync(new URL("./fixtures/clarice/corrections-response-15269.json", import.meta.url), "utf8"));

test("#15269: semanal passa pela sonda e aplica as correções reais", async () => {
  const data: WeeklySummariesFile = {
    carouselKey: "261215-clicked",
    items: [{ url: "https://example.com/a", title: "Teste", summary: "menino foi pra escola onten" }],
  };
  snapshotRaw(data);
  markHumanized(data);
  const result = await runClariceRest(data, {
    apiKey: "test", probe: true, fetchImpl: async () => Response.json(fixture),
  });
  assert.equal(result.ok, true);
  assert.equal(data.items[0].summary, "O menino foi para a escola ontem.");
  assert.equal(data.passes?.clarice, "ok");
});

test("#15269: corrections aninhadas sobrevivem a suggestions vazio e aplicam no chunk", () => {
  const suggestions = extractSuggestions(fixture);
  assert.equal(suggestions.length, 2);
  const raw = fixture.corrections[0].corrections[0];
  assert.equal(suggestions[0].from, raw.incorrect);
  assert.equal(suggestions[0].to, raw.replacement);
  assert.equal(suggestions[0].rule, raw.title);
  assert.equal(suggestions[0].explanation, raw.description);
  assert.equal(suggestions[0].offset, raw.offset);
  assert.equal(suggestions[0].length, raw.length);
  assert.equal(suggestions[0].category, raw.category);
  const result = applyChunkSuggestions({ text: "menino foi pra escola onten", startOffset: 100 }, suggestions);
  assert.equal(result.text, "O menino foi para a escola ontem.");
  assert.equal(result.applied.length, 2);
});

test("#15269: schema normaliza itens novos inclusive em arrays MCP", () => {
  const raw = fixture.corrections[0].corrections;
  assert.equal(parseClariceSuggestions(raw)[0].from, "menino");
  assert.equal(extractSuggestions(raw)[0].to, "O menino");
  assert.throws(() => parseClariceSuggestions([{ incorrect: "x", replacement: 42 }]));
});

test("#15269: sonda REST reconhece resposta real como revisão executada", async () => {
  const result = await probeClariceDetects({ apiKey: "test", fetchImpl: async () => Response.json(fixture) });
  assert.equal(result.status, "detected");
});

test("#15269: achata todos os grupos e mantém formatos legados", () => {
  const groups = fixture.corrections[0].corrections.map((item: unknown) => ({ corrections: [item] }));
  assert.equal(extractSuggestions({ corrections: groups, suggestions: [] }).length, 2);
  assert.deepEqual(extractSuggestions({ corrections: [], suggestions: [] }), []);
  for (const envelope of [
    [{ from: "a", to: "b" }],
    { suggestions: [{ from: "a", to: "b" }] },
    { paragraphs: [{ suggestions: [{ from: "a", to: "b" }] }] },
    { results: [{ from: "a", to: "b" }] },
  ]) assert.equal(extractSuggestions(envelope)[0].to, "b");
});
