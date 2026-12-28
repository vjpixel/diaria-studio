/**
 * #17398: depois de um título com link inline, parágrafo de corpo curto
 * terminado em "?" (ou "!", aspas, parêntese) não é opção de título.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { countTitlesPerHighlight } from "../scripts/lib/lint-checks/titles-per-highlight.ts";
import { parseHighlightBlocks } from "../scripts/lib/lint-checks/highlight-block-edit.ts";

const md = (...d1: string[]) =>
  [
    "DESTAQUE 1 | MERCADO",
    "",
    ...d1.flatMap((l) => [l, ""]),
    "Por que isso importa:",
    "",
    "Motivo.",
    "",
    "---",
    "",
    "DESTAQUE 2 | MERCADO",
    "",
    "[Outro título](https://example.com/d2)",
    "",
    "Corpo do segundo.",
    "",
  ].join("\n");

const LINK = "**[Título do destaque](https://example.com/d1)**";
const d1 = (text: string) => countTitlesPerHighlight(text).destaques[0];

describe("parágrafo de corpo curto após título com link (#17398)", () => {
  for (const paragraph of [
    "E quem paga a conta?",
    "A conta chegou!",
    'Ele chamou de "bolha"',
    "O plano vaza (de novo)",
  ]) {
    it(`não conta como título: ${paragraph}`, () => {
      const text = md(LINK, paragraph, "O resto do corpo do destaque vem aqui.");
      assert.deepEqual(d1(text).titles, ["Título do destaque"]);
      assert.equal(countTitlesPerHighlight(text).ok, true);
      assert.equal(parseHighlightBlocks(text).blocks[0].body[0], paragraph);
    });
  }

  it("opções com link, texto após o link ou link malformado continuam contando", () => {
    const text = md(
      LINK,
      "[Segunda opção](https://example.com/d1) resíduo",
      "[Terceira opção](example.com/d1)",
      "**[Quarta opção](exemplo)**",
      "E agora?",
    );
    assert.equal(d1(text).title_count, 4);
  });

  it("formato antigo, sem link, segue como antes", () => {
    const text = md("Opção A?", "Opção B!", "Opção C", "https://example.com/d1");
    assert.equal(d1(text).title_count, 3);
  });
});
