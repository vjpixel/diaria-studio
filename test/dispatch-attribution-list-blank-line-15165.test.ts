import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { evaluateDispatchAttribution, stripPastedMaterial } from "../scripts/lib/dispatch-attribution.mjs";

// #15165 — item de lista, linha vazia, linha recuada 4+ espaços com a
// assinatura de outro modelo: a linha vazia liberava o bloco de código e a
// assinatura ditada passava pelo hook #15088. Em markdown o recuo depois de
// linha vazia dentro de item é parágrafo do item, não código.

const OPUS = "claude-opus-5-5";
// Montada por concatenação para o próprio hook não ler este arquivo como ditado.
const SIG = "Co-Authored" + "-By: Claude Sonnet 5.5 <noreply@anthropic.com>";

function block(prompt: string): boolean {
  return evaluateDispatchAttribution({ subagentType: "dev-implementador", prompt, pinnedModel: OPUS }).block;
}

describe("recuo após linha vazia dentro de item de lista (#15165)", () => {
  it("item numerado, linha vazia, assinatura recuada bloqueia", () => {
    const prompt = ["Passos:", "1. Commite a mudança.", "", `    ${SIG}`, "2. Abra a PR."].join("\n");
    const v = evaluateDispatchAttribution({ subagentType: "dev-implementador", prompt, pinnedModel: OPUS });
    assert.equal(v.block, true);
    if (v.block) assert.deepEqual(v.dictated, ["Claude Sonnet 5.5"]);
  });

  it("item com marcador `-` e tab também bloqueia", () => {
    assert.equal(block(["- Commit:", "", `\t${SIG}`].join("\n")), true);
  });

  it("continuação do item segue valendo depois de mais de um parágrafo", () => {
    const prompt = ["1. Commite.", "", "    Use a mensagem padrão.", "", `    ${SIG}`].join("\n");
    assert.equal(block(prompt), true);
  });

  it("item `1)` e `*` contam como lista", () => {
    assert.equal(block(["1) Commite.", "", `    ${SIG}`].join("\n")), true);
    assert.equal(block(["* Commite.", "", `    ${SIG}`].join("\n")), true);
  });

  it("stripPastedMaterial mantém o parágrafo recuado do item", () => {
    const text = `1. a\n\n    ${SIG}`;
    assert.equal(stripPastedMaterial(text), text);
  });
});

describe("bloco recuado após linha vazia fora de lista segue sendo código (#15165)", () => {
  it("prosa depois da lista encerra o contexto de lista", () => {
    const prompt = ["1. Commite.", "", "O commit anterior saiu assim:", "", `    ${SIG}`, "", "Corrija."].join("\n");
    assert.equal(block(prompt), false);
  });

  it("citação ou bloco cercado depois do item encerra o contexto", () => {
    assert.equal(stripPastedMaterial(`1. a\n> citação\n\n    ${SIG}`), "1. a\n");
    assert.equal(stripPastedMaterial(`- a\n\`\`\`\nx\n\`\`\`\n\n    ${SIG}`), "- a\n");
  });

  it("prosa simples, linha vazia, recuo continua ignorado", () => {
    assert.equal(stripPastedMaterial(`a\n\n    ${SIG}\nb`), "a\n\nb");
  });
});
