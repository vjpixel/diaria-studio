/**
 * #15874: os caminhos automáticos do Stage 2 (clarice-correct via
 * applyChunkSuggestions, e clarice-apply) descartam a remoção de marcação
 * markdown, como o clarice-filter já fazia (#15859). Sem o fix, "**" -> ""
 * tirava o negrito dos cards do carrossel.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { applyClariceSuggestions } from "../scripts/clarice-apply.ts";
import {
  applyChunkSuggestions,
  type TextChunk,
  type ClariceChunkSuggestion,
} from "../scripts/lib/diaria/clarice-chunk.ts";

describe("applyChunkSuggestions (clarice-correct): remoção de marcação (#15874)", () => {
  it('"**" -> "" é descartada mesmo com offset válido; o negrito fica', () => {
    const text = "Capa **destaque** fim.";
    const chunk: TextChunk = { text, startOffset: 0 };
    const sug = { from: "**", to: "", offset: 5, length: 2 } as ClariceChunkSuggestion;
    const result = applyChunkSuggestions(chunk, [sug], () => {});
    assert.equal(result.text, text);
    assert.equal(result.applied.length, 0);
    assert.equal(result.skipped[0].reason, "markup_removal");
  });

  it("correção real dentro do negrito segue aplicada", () => {
    const chunk: TextChunk = { text: "Capa **Porem tudo** fim.", startOffset: 0 };
    const result = applyChunkSuggestions(chunk, [{ from: "Porem", to: "Porém" }], () => {});
    assert.equal(result.text, "Capa **Porém tudo** fim.");
  });
});

describe("applyClariceSuggestions (clarice-apply): remoção de marcação (#15874)", () => {
  it('"**" -> "" é pulada com reason markup_removal', () => {
    const text = "Capa **destaque** fim.";
    const r = applyClariceSuggestions(text, [{ from: "**", to: "" }]);
    assert.equal(r.patched, text);
    assert.equal(r.applied.length, 0);
    assert.equal(r.skipped[0].reason, "markup_removal");
  });

  it('"**destaque**" -> "destaque" também é pulada', () => {
    const text = "Capa **destaque** fim.";
    const r = applyClariceSuggestions(text, [{ from: "**destaque**", to: "destaque" }]);
    assert.equal(r.patched, text);
    assert.equal(r.skipped[0].reason, "markup_removal");
  });
});
