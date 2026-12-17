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
    const fallbackAt = text.indexOf("fall back to `general-purpose`");
    assert.ok(fallbackAt >= 0, "a instrução de fallback sumiu do texto");
    assert.ok(text.indexOf(EXTERNAL_API_CONTRACT_RULE) > fallbackAt);
  });

  it("a regra manda repassar o texto aos agentes despachados e limita a fixture ao diff", () => {
    assert.match(EXTERNAL_API_CONTRACT_RULE, /verbatim in the prompt of every agent/);
    assert.match(EXTERNAL_API_CONTRACT_RULE, /flag, as P2, any test fixture ADDED OR CHANGED in this diff/);
    assert.match(EXTERNAL_API_CONTRACT_RULE, /at least P1 when the code is a publisher or sender/);
    assert.match(EXTERNAL_API_CONTRACT_RULE, /never against the code itself or its test fixtures/);
  });
});

// Os prompts em português: o do dev-revisor e os dois do hermes. O review do
// contínuo é o que errou na #15759, então ele não pode ficar de fora.
const PT_PROMPTS: Array<[string, string]> = [
  ["dev-revisor", ".claude/agents/dev-revisor.md"],
  ["continuo-pr-review", "hermes/scripts/continuo-pr-review.sh"],
  ["opus-daily-diff-review", "hermes/scripts/opus-daily-diff-review.sh"],
];

// Nos .sh, só o texto da string PROMPT="..." chega ao modelo: uma frase que
// migrasse para um comentário bash fora dela não pode deixar o teste verde.
function promptText(path: string): string {
  const raw = readFileSync(join(ROOT, path), "utf8");
  if (!path.endsWith(".sh")) return raw.replace(/\s+/g, " ");
  const start = raw.indexOf('PROMPT="');
  assert.ok(start >= 0, `${path}: PROMPT="..." não encontrado`);
  const end = raw.indexOf('"\n', start + 'PROMPT="'.length);
  assert.ok(end > start, `${path}: fim do PROMPT não encontrado`);
  return raw.slice(start, end).replace(/\s+/g, " ");
}

// #15909: nas rodadas, quem revisa é o coordenador, que despacha o
// pr-review-toolkit:code-reviewer com prompt próprio. Cada ponto de dispatch
// (e o self-review do implementador) tem que mandar copiar o parágrafo do
// dev-revisor, e o título que eles citam tem que existir lá.
const CITED_HEADING = "Contrato de API externa (#15868)";
// Cada ponto de dispatch é um trecho próprio do arquivo (do marcador `from`
// até o primeiro `to` depois dele): duas citações no mesmo ponto não cobrem
// o outro.
const DISPATCH_SITES: Array<[string, string, string, string]> = [
  ["develop: fleet pré-merge", ".claude/skills/diaria-develop/SKILL.md", "**REVIEW DE FLEET PRÉ-MERGE**", "Achados agregados"],
  ["develop: Fase 1.5", ".claude/skills/diaria-develop/SKILL.md", "Roda só se houve ≥1 merge e o diff", "Review falhou"],
  ["overnight: PR alheia", ".claude/skills/diaria-overnight/SKILL.md", "**Review independente de verdade**", "3. **CI genuína**"],
  ["overnight: review consolidado", ".claude/skills/diaria-overnight/SKILL.md", "rodar **UM** code-review pesado", "Saídas explícitas"],
  ["continuo: review consolidado", ".claude/skills/diaria-continuo/SKILL.md", "**Reusa a Fase 1.5 de review consolidado**", "mesma cadência"],
  ["self-review do implementador", "context/overnight-dispatch-rules.md", "## 7. Self-review obrigatório", "Retornar: o número"],
  // O SKILL.md do hermes-diaria-continuo fica de fora: está no teto de
  // tamanho (#6712), e quem decide o merge ali é o continuo-pr-review.sh,
  // que já leva a regra (testado acima).
];

function section(path: string, from: string, to: string): string {
  const text = readFileSync(join(ROOT, path), "utf8").replace(/\s+/g, " ");
  const start = text.indexOf(from.replace(/\s+/g, " "));
  assert.ok(start >= 0, `${path}: marcador de início sumiu: ${from}`);
  const end = text.indexOf(to.replace(/\s+/g, " "), start + from.length);
  assert.ok(end > start, `${path}: marcador de fim sumiu: ${to}`);
  return text.slice(start, end);
}

describe("rubrico inline das rodadas cita a regra de contrato de API externa (#15909)", () => {
  it("o título citado existe no dev-revisor", () => {
    const agent = readFileSync(join(ROOT, ".claude/agents/dev-revisor.md"), "utf8");
    assert.ok(agent.includes(`**${CITED_HEADING}.**`));
  });

  for (const [name, path, from, to] of DISPATCH_SITES) {
    it(`${name} manda levar o parágrafo ao revisor`, () => {
      const text = section(path, from, to);
      assert.ok(text.includes(`**${CITED_HEADING}** de \`.claude/agents/dev-revisor.md\``), `${name}: sem a citação no trecho`);
    });
  }

  it("o fallback de 2º nível (adhoc-opus-medium, sem a regra no corpo) também a recebe", () => {
    const fleet = section(".claude/skills/diaria-develop/SKILL.md", "**REVIEW DE FLEET PRÉ-MERGE**", "Achados agregados");
    assert.match(fleet, /\*\*Fallback obrigatório\*\*.*contrato de API externa/);
    const phase15 = section(".claude/skills/diaria-develop/SKILL.md", "Roda só se houve ≥1 merge e o diff", "Review falhou");
    assert.match(phase15, /\*\*Fallback obrigatório\*\*.*contrato de API externa/);
    const consolidated = section(".claude/skills/diaria-overnight/SKILL.md", "rodar **UM** code-review pesado", "Saídas explícitas");
    // Casa a frase nova: o trecho já citava `adhoc-opus-medium` antes, na
    // instrumentação de tokens, e um `.*adhoc-opus-medium` passaria sem ela.
    assert.match(consolidated, /Contrato de API externa \(#15868\).{0,120}inclusive quando o dispatch cai no fallback/);
    const foreign = section(".claude/skills/diaria-overnight/SKILL.md", "**Review independente de verdade**", "3. **CI genuína**");
    assert.match(foreign, /Contrato de API externa \(#15868\).{0,120}também no fallback/);
  });

  it("o self-review leva a gravidade, não só a pergunta", () => {
    const text = section("context/overnight-dispatch-rules.md", "## 7. Self-review obrigatório", "Retornar: o número");
    assert.match(text, /confiança `alta`, no mínimo `P1` em publicador/);
    assert.match(text, /sem fonte, `P2`/);
  });
});

describe("rubrico de contrato de API externa nos prompts em português (#15868)", () => {
  for (const [name, path] of PT_PROMPTS) {
    const text = promptText(path);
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
      const text = promptText(path);
      // O P2 tem que estar amarrado à cláusula da fixture: o prompt do contínuo
      // já cita "P2/P3" em outro ponto, e um /P2/ solto passaria sempre.
      assert.match(text, /(como `?P2`?,? fixture[^.]*(ADICIONADA OU ALTERADA|adicionada ou alterada)|fixture (ADICIONADA OU ALTERADA|adicionada ou alterada)[^.]*como P2)/, path);
    }
  });
});
