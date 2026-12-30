/** #17945: `>` dentro de atributo entre aspas não fecha a tag no texto-fonte. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { stripTagsQuoted } from "../scripts/lib/html-linear.ts";
import { htmlToText } from "../scripts/fetch-source-text.ts";

const LINK = '<link href="/a.css" media="(width >= 40rem)" rel="stylesheet" />';

/** O comportamento de antes, que vale para marcação malformada. */
const firstGt = (s: string) => s.replace(/<[^>]+>/g, " ");

describe("stripTagsQuoted / htmlToText (#17945)", () => {
  it("não deixa resto de tag", () => {
    assert.equal(htmlToText(`${LINK}<p>Texto</p>`), "Texto");
    assert.equal(htmlToText(`<link media='(width >= 40rem)'><p>Texto</p>`), "Texto");
    assert.equal(htmlToText(`<img alt = "a > b" src="data:x;base64,AA=="><p>Texto</p>`), "Texto");
    assert.equal(htmlToText(`<div data-html="<b>x</b>" class=y>Texto</div>`), "Texto");
  });

  it("não perde a numeração de <li> com > em atributo", () => {
    assert.equal(htmlToText('<ol><li data-x="a>b">um</li><li>dois</li></ol>'), "1. um\n2. dois");
  });

  it("aspas soltas, apóstrofo, atributo malformado e `<` solto ficam como antes", () => {
    const cases = [
      `<p>Ele disse "oi > tchau" e d'água</p>`,
      `<p don't>um > dois</p><p>fim's</p>`,
      `a < b "c > d"`,
      `a < b = "c > d" e`,
      `<a href="x>primeiro</a> meio <a href="/y">segundo</a>`,
      `<a href="x>primeiro</a> meio <p class=" z">segundo</p>`,
      `<a title='x>primeiro</a> d'água <p>segundo</p>`,
      `<a href="sem fim>primeiro</a> <p>segundo</p>`,
    ];
    for (const s of cases) assert.equal(stripTagsQuoted(s, " "), firstGt(s), s);
  });

  it("entrada grande sai sem resto e sem custo quadrático", () => {
    const n = 40_000;
    const started = performance.now();
    assert.equal(htmlToText(`${LINK}<p>t</p>`.repeat(n)), Array(n).fill("t").join("\n"));
    for (const piece of ['<a x=">" ', `<a x="><b y='>`, '<a x="a>" y=">']) stripTagsQuoted(piece.repeat(200_000), " ");
    const ms = performance.now() - started;
    assert.ok(ms < 5000, `${ms.toFixed(0)} ms`);
  });
});
