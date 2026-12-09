import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { evaluateDispatchAttribution, stripPastedMaterial } from "../scripts/lib/dispatch-attribution.mjs";

// #15123 — sobras do review da #15088:
// (1) a busca varria o prompt inteiro: dispatch `dev-*` que colasse um corpo
//     de issue ou diff com a assinatura de outro modelo era negado;
// (2) o `model` do próprio dispatch (`tool_input.model`) era ignorado.

const OPUS = "claude-opus-5-5";

describe("stripPastedMaterial (#15123)", () => {
  it("tira bloco cercado, citação, linha de diff e recuo; mantém prosa e lista", () => {
    const text = [
      "Instrução corrida.",
      "```",
      "Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>",
      "```",
      "> Co-Authored-By: Claude Sonnet 5.5",
      "+Co-Authored-By: Claude Sonnet 5.5",
      "-Co-Authored-By: Claude Haiku 4.5",
      "    Co-Authored-By: Claude Sonnet 5.5",
      "- item de lista",
    ].join("\n");
    assert.equal(stripPastedMaterial(text), "Instrução corrida.\n- item de lista");
  });

  it("bloco cercado sem fechamento vai até o fim", () => {
    assert.equal(stripPastedMaterial("a\n~~~\nCo-Authored-By: Claude Sonnet 5.5"), "a");
  });
});

describe("evaluateDispatchAttribution com material colado (#15123)", () => {
  it("diff colado com assinatura de outro modelo não bloqueia", () => {
    const prompt = [
      "Aplique o finding abaixo.",
      "```diff",
      " fix(#1): algo",
      "+Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>",
      "```",
    ].join("\n");
    assert.equal(evaluateDispatchAttribution({ subagentType: "dev-fixer", prompt, pinnedModel: OPUS }).block, false);
  });

  it("corpo de issue citado não bloqueia", () => {
    const prompt = "Issue #9:\n> O commit saiu com\n> Co-Authored-By: Claude Sonnet 5.5\n> e devia ser Opus.";
    assert.equal(
      evaluateDispatchAttribution({ subagentType: "dev-implementador", prompt, pinnedModel: OPUS }).block,
      false,
    );
  });

  it("instrução ditada fora do material colado continua bloqueando", () => {
    const prompt = "```\nlog\n```\nCommits terminam com:\nCo-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>";
    assert.equal(evaluateDispatchAttribution({ subagentType: "dev-fixer", prompt, pinnedModel: OPUS }).block, true);
  });
});

describe("evaluateDispatchAttribution com model do dispatch (#15123)", () => {
  const prompt = "Commits terminam com:\nCo-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>";

  it("override para Sonnet: assinatura Sonnet é a certa e passa", () => {
    assert.equal(
      evaluateDispatchAttribution({ subagentType: "dev-fixer", prompt, pinnedModel: OPUS, modelOverride: "sonnet" })
        .block,
      false,
    );
  });

  it("override para Sonnet: assinatura Opus vira ditada", () => {
    const v = evaluateDispatchAttribution({
      subagentType: "dev-fixer",
      prompt: "Co-Authored-By: Claude Opus 5.5",
      pinnedModel: OPUS,
      modelOverride: "claude-sonnet-5-5",
    });
    assert.equal(v.block, true);
    if (v.block) {
      assert.equal(v.expected, "Claude Sonnet 5.5");
      assert.match(v.reason, /do dispatch/);
    }
  });

  it("override ilegível cai no frontmatter", () => {
    assert.equal(
      evaluateDispatchAttribution({ subagentType: "dev-fixer", prompt, pinnedModel: OPUS, modelOverride: "gpt-5" }).block,
      true,
    );
  });
});
