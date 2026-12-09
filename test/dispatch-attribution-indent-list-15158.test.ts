import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { evaluateDispatchAttribution, stripPastedMaterial } from "../scripts/lib/dispatch-attribution.mjs";

// #15158 — `stripPastedMaterial` tirava TODA linha recuada 4+ espaços ou tab.
// Uma assinatura ditada dentro de item de lista aninhado (comum em prompt
// numerado) passava a ser ignorada, e o hook #15088 deixava o dispatch sair.
// Recuo só é bloco de código quando abre depois de linha vazia (ou do início
// do texto, ou de outro material colado), como no markdown.

const OPUS = "claude-opus-5-5";
const SIG = "Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>";

describe("recuo dentro de item de lista (#15158)", () => {
  it("linha recuada logo após item de lista é instrução e bloqueia", () => {
    const prompt = ["Passos:", "1. Commite a mudança.", "    Assine o commit com:", `    ${SIG}`, "2. Abra a PR."].join(
      "\n",
    );
    const v = evaluateDispatchAttribution({ subagentType: "dev-implementador", prompt, pinnedModel: OPUS });
    assert.equal(v.block, true);
    if (v.block) assert.deepEqual(v.dictated, ["Claude Sonnet 5.5"]);
  });

  it("item aninhado com tab também conta", () => {
    const prompt = ["- Commit:", `\t- ${SIG}`].join("\n");
    assert.equal(evaluateDispatchAttribution({ subagentType: "dev-fixer", prompt, pinnedModel: OPUS }).block, true);
  });

  it("recuo colado em prosa (sem linha vazia) é mantido", () => {
    assert.equal(stripPastedMaterial(`Assine com:\n    ${SIG}`), `Assine com:\n    ${SIG}`);
  });
});

describe("bloco indentado após linha vazia segue sendo código (#15158)", () => {
  it("saída do git log colada após linha vazia não bloqueia", () => {
    const prompt = [
      "O commit anterior saiu assim:",
      "",
      "    fix(#1): algo",
      "",
      `    ${SIG}`,
      "",
      "Corrija a assinatura.",
    ].join("\n");
    assert.equal(evaluateDispatchAttribution({ subagentType: "dev-fixer", prompt, pinnedModel: OPUS }).block, false);
  });

  it("linhas recuadas consecutivas continuam o bloco aberto", () => {
    assert.equal(stripPastedMaterial(`a\n\n    commit abc\n    ${SIG}\nb`), "a\n\nb");
  });

  it("recuo no início do texto é código", () => {
    assert.equal(stripPastedMaterial(`    ${SIG}\nb`), "b");
  });

  it("recuo logo depois de bloco cercado ou citação é código", () => {
    assert.equal(stripPastedMaterial(`a\n\`\`\`\nx\n\`\`\`\n    ${SIG}`), "a");
    assert.equal(stripPastedMaterial(`a\n> citação\n    ${SIG}`), "a");
  });
});
