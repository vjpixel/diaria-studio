/**
 * Regressão #15859 — o filtro da Clarice deixava passar "Remover formatação em
 * negrito" (`"**"` → `""`) nos `d{N}-cards` do 03-social.md (edição 261217).
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { classifyClariceMarkupRemoval, filterClariceSuggestions } from "../scripts/lib/diaria/clarice-suggestion-guard.ts";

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

test("tachado `~~` removido é descartado", () => {
  const { dropped } = filterClariceSuggestions([{ from: "~~velho~~", to: "velho" }]);
  assert.equal(dropped[0]?.reason, "markup_removal");
});

test("identificador __init__ preservado segue passando", () => {
  const { kept, dropped } = filterClariceSuggestions([{ from: "__init__ afim de", to: "__init__ a fim de" }]);
  assert.equal(dropped.length, 0);
  assert.equal(kept.length, 1);
});

test("sugestão mista não perde a correção real", () => {
  const { kept, dropped } = filterClariceSuggestions([{ from: "**afim** de", to: "a fim de" }]);
  assert.equal(dropped.length, 0);
  assert.equal(kept.length, 1);
});

test("classifyClariceMarkupRemoval: adicionar marcador não é remoção", () => {
  assert.equal(classifyClariceMarkupRemoval("destaque", "**destaque**"), null);
  assert.equal(classifyClariceMarkupRemoval("**x**", "x"), "markup_removal");
});
