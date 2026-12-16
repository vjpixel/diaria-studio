/**
 * test/editor-note-15730.test.ts (#15730)
 *
 * Sobras da nota do dia: texto antigo colado dentro de `<!-- callout -->`,
 * caixa dos campeões em arquivo CRLF e linha do editor colada a parágrafo antigo.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { extractIntroCallout } from "../scripts/lib/newsletter-parse.ts";
import { insertChampionsCallout } from "../scripts/inject-champions-callout.ts";
import { removeOpening } from "../scripts/set-editor-note.ts";

const TITULO = "TÍTULO\n\nTítulo D1\n\nSUBTÍTULO\n\nTítulo D2 | Título D3\n\n---\n\n";
const D1 = "**DESTAQUE 1 | 🚀 LANÇAMENTO**\n\n**[T](https://example.com/d1)**\n\nCorpo.\n\n---\n\n";
const CONTAGEM =
  "Nesta edição, a IA analisou 80 conteúdos (10 enviados por mim e 70 encontrados automaticamente) e selecionei os 3 mais relevantes.";

describe("#15730", () => {
  it("texto antigo colado abaixo de <!-- callout --> sem --- sai da caixa", () => {
    const md = `${TITULO}<!-- callout -->\n🎉 Sorteio dia 2.\n\n${CONTAGEM}\n\n---\n\n${D1}`;
    const box = extractIntroCallout(md);
    assert.ok(box);
    assert.match(box!, /Sorteio dia 2/);
    assert.doesNotMatch(box!, /a IA analisou/);
    const out = removeOpening(md);
    assert.doesNotMatch(out, /a IA analisou/);
    assert.match(out, /Sorteio dia 2/);
  });

  it("arquivo CRLF recebe a caixa dos campeões só com CRLF", () => {
    const md = (TITULO + D1 + "**DESTAQUE 2 | 💰 X**\n\nx\n").replace(/\n/g, "\r\n");
    const r = insertChampionsCallout(md, "🎉 Sorteio\n\nTexto.");
    assert.ok(r.text);
    assert.doesNotMatch(r.text!, /(?<!\r)\n/);
    assert.match(r.text!, /Sorteio/);
  });

  it("linha do editor colada ao parágrafo antigo não sai junto", () => {
    const md = `${TITULO}**🎉 Caixa.**\n\n${CONTAGEM}\nMinha linha do editor.\n\n---\n\n${D1}`;
    const out = removeOpening(md);
    assert.doesNotMatch(out, /a IA analisou/);
    assert.match(out, /Minha linha do editor\./);
  });
});
