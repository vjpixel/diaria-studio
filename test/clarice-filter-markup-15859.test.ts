/**
 * Regressão #15859 — o filtro da Clarice deixava passar "Remover formatação em
 * negrito" (`"**"` → `""`) nos `d{N}-cards` do 03-social.md (edição 261217).
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { filterClariceSuggestions } from "../scripts/lib/diaria/clarice-suggestion-guard.ts";

test("remoção de negrito é descartada (caso 261217)", () => {
  const suggestions = [
    { from: "**", to: "", explanation: "Remover formatação em negrito" },
    { from: "**destaque**", to: "destaque" },
    { from: "__nota__", to: "nota" },
  ];
  const { kept, dropped } = filterClariceSuggestions(suggestions);
  assert.equal(kept.length, 0);
  assert.deepEqual(dropped.map((d) => d.reason), ["markup_removal", "markup_removal", "markup_removal"]);
});

test("correção de texto que preserva o negrito segue passando", () => {
  const { kept, dropped } = filterClariceSuggestions([
    { from: "**destaque** afim de", to: "**destaque** a fim de" },
    { from: "afim de", to: "a fim de" },
  ]);
  assert.equal(dropped.length, 0);
  assert.equal(kept.length, 2);
});
