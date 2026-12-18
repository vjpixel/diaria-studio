/**
 * Regressão #15859 — o filtro da Clarice deixava passar "Remover formatação em
 * negrito" (`"**"` → `""`) nos `d{N}-cards` do 03-social.md (edição 261217).
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { classifyClariceMarkupRemoval, filterClariceSuggestions, restoreClariceMarkup } from "../scripts/lib/diaria/clarice-suggestion-guard.ts";
import { applyClariceSuggestions } from "../scripts/clarice-apply.ts";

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

test("#15881: sugestão mista recoloca o ** no to (caso do card)", () => {
  assert.deepEqual(restoreClariceMarkup("**afim** de", "a fim de"), { kind: "restored", to: "**a fim** de" });
  const { kept } = filterClariceSuggestions([{ from: "**afim** de", to: "a fim de" }]);
  assert.deepEqual(kept, [{ from: "**afim** de", to: "**a fim** de" }]);
});

test("#15881: marcador dentro do trecho reescrito é ambíguo e descarta a sugestão", () => {
  assert.deepEqual(restoreClariceMarkup("**ab** **cd**", "xyz"), { kind: "ambiguous" });
  const { kept, dropped } = filterClariceSuggestions([{ from: "**ab** **cd**", to: "xyz" }]);
  assert.equal(kept.length, 0);
  assert.equal(dropped[0].reason, "markup_removal_ambiguous");
});

test("#15881: sem remoção de marcador, nada muda", () => {
  assert.deepEqual(restoreClariceMarkup("**a** b", "**a** c"), { kind: "unchanged" });
  assert.deepEqual(restoreClariceMarkup("afim de", "a fim de"), { kind: "unchanged" });
});

test("#15881: clarice-apply aplica a sugestão mista preservando o **", () => {
  const r = applyClariceSuggestions("Isso é **afim** de outra coisa.", [{ from: "**afim** de", to: "a fim de" }]);
  assert.equal(r.patched, "Isso é **a fim** de outra coisa.");
  assert.equal(r.skipped.length, 0);
});

test("classifyClariceMarkupRemoval: adicionar marcador não é remoção", () => {
  assert.equal(classifyClariceMarkupRemoval("destaque", "**destaque**"), null);
  assert.equal(classifyClariceMarkupRemoval("**x**", "x"), "markup_removal");
});
