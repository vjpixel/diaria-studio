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

describe("fallback e repasse (#15868)", () => {
  it("o fallback general-purpose também carrega a regra", () => {
    const text = buildReviewInstruction(URL, "max");
    assert.ok(text.indexOf(EXTERNAL_API_CONTRACT_RULE) > text.indexOf("fall back to `general-purpose`"));
  });

  it("a regra manda repassar o texto aos agentes despachados e limita a fixture ao diff", () => {
    assert.match(EXTERNAL_API_CONTRACT_RULE, /verbatim in the prompt of every agent/);
    assert.match(EXTERNAL_API_CONTRACT_RULE, /ADDED OR CHANGED in this diff/);
    assert.match(EXTERNAL_API_CONTRACT_RULE, /at least P1/);
  });
});

// Os prompts em português: o do dev-revisor e os dois do hermes. O review do
// contínuo é o que errou na #15759, então ele não pode ficar de fora.
const PT_PROMPTS: Array<[string, string]> = [
  ["dev-revisor", ".claude/agents/dev-revisor.md"],
  ["continuo-pr-review", "hermes/scripts/continuo-pr-review.sh"],
  ["opus-daily-diff-review", "hermes/scripts/opus-daily-diff-review.sh"],
];

describe("rubrico de contrato de API externa nos prompts em português (#15868)", () => {
  for (const [name, path] of PT_PROMPTS) {
    const text = readFileSync(join(ROOT, path), "utf8").replace(/\s+/g, " ");
    it(`${name}: cita a issue, a fonte oficial, a confiança alta e P1 em publicador`, () => {
      assert.match(text, /#15868/, name);
      assert.match(text, /documentação oficial ou num[ao]? (registro|resposta real)/, name);
      assert.match(text, /nunca contra o próprio código nem contra as fixtures/, name);
      assert.match(text, /confiança (`alta`|ALTA|alta)/, name);
      assert.match(text, /no mínimo `?P1`? quando o código é publicador ou envio/, name);
    });
  }

  it("dev-revisor e review do contínuo limitam a fixture sem fonte ao diff, como P2", () => {
    for (const path of [".claude/agents/dev-revisor.md", "hermes/scripts/continuo-pr-review.sh"]) {
      const text = readFileSync(join(ROOT, path), "utf8").replace(/\s+/g, " ");
      assert.match(text, /fixture[\s\S]{0,40}(ADICIONADA OU ALTERADA|adicionada ou alterada)/i, path);
      assert.match(text, /P2/, path);
    }
  });
});
