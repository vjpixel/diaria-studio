/**
 * #15868 — o review automatizado da PR #15759 aprovou o `throw` "sem ID da capa"
 * sem conferir o contrato da Graph API (`POST /{video-id}/thumbnails` devolve só
 * `{ "success": true }`). O rubrico do hook e o do `dev-revisor` agora mandam
 * conferir o formato de resposta de API externa na documentação (ou captura
 * real), tratar campo exigido não garantido como alta confiança e apontar
 * fixture sem fonte.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
// @ts-expect-error -- hook .mjs sem .d.mts (mesma situação, já na baseline, de pr-create-review-hook.test.ts)
import { EXTERNAL_API_CONTRACT_RULE, buildReviewInstruction } from "../.claude/hooks/pr-create-review.mjs";

const ROOT = join(import.meta.dirname, "..");
const URL = "https://github.com/vjpixel/diaria-studio/pull/1";

describe("rubrico de contrato de API externa no hook (#15868)", () => {
  for (const effort of ["low", "high", "max"]) {
    it(`a instrução de effort ${effort} carrega a regra`, () => {
      const text = buildReviewInstruction(URL, effort);
      assert.ok(text.includes(EXTERNAL_API_CONTRACT_RULE), effort);
    });
  }

  it("a regra manda conferir na documentação ou em resposta real, tratar campo exigido como alta confiança e apontar fixture sem fonte", () => {
    assert.match(EXTERNAL_API_CONTRACT_RULE, /official documentation/);
    assert.match(EXTERNAL_API_CONTRACT_RULE, /real recorded response/);
    assert.match(EXTERNAL_API_CONTRACT_RULE, /HIGH-confidence/);
    assert.match(EXTERNAL_API_CONTRACT_RULE, /fixture/);
  });

  it("a regra vem antes da publicação dos comentários, junto do tagging de confiança", () => {
    const text = buildReviewInstruction(URL, "low");
    const ruleAt = text.indexOf(EXTERNAL_API_CONTRACT_RULE);
    assert.ok(ruleAt > text.indexOf("Tag every finding"));
    assert.ok(ruleAt < text.indexOf("post the findings as inline PR comments"));
  });
});

describe("rubrico de contrato de API externa no dev-revisor (#15868)", () => {
  const agent = readFileSync(join(ROOT, ".claude/agents/dev-revisor.md"), "utf8");

  it("o agent traz a mesma regra, em português", () => {
    assert.match(agent, /Contrato de API externa \(#15868\)/);
    assert.match(agent, /documentação oficial ou num registro/);
    assert.match(agent, /confiança `alta`/);
    assert.match(agent, /fixture/);
  });
});
