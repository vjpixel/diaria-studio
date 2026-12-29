/**
 * test/review-test-email-kit-self-contained-11848.test.ts (#11848)
 *
 * O Processo Kit do `review-test-email` dizia ser "o Processo Beehiiv acima
 * (seções 1 a 4) com estas substituições": os lints determinísticos e os
 * guards de leitura do e-mail só existiam no bloco Beehiiv. Remover o bloco
 * Beehiiv (prosa morta desde o #11225) quebraria a revisão do teste do Kit,
 * que roda todo dia na Etapa 5. Este teste trava a seção Kit como
 * autossuficiente: ela mesma chama cada lint e carrega os guards, e não
 * remete mais ao bloco Beehiiv.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const agent = readFileSync(resolve(ROOT, ".claude/agents/review-test-email.md"), "utf8");

function section(heading: string): string {
  const start = agent.indexOf(heading);
  assert.ok(start !== -1, `seção ${heading} ausente`);
  const next = agent.indexOf("\n## ", start + 1);
  return agent.slice(start, next === -1 ? undefined : next);
}

const kit = section("## Processo Kit");

describe("review-test-email: Processo Kit autossuficiente (#11848)", () => {
  it("não remete ao Processo Beehiiv para os passos comuns", () => {
    assert.doesNotMatch(kit, /Processo Beehiiv acima \(seções 1 a 4\)/);
    assert.doesNotMatch(kit, /Resto igual à seção 1/);
    assert.doesNotMatch(kit, /substitui (a seção 1|o item 0 da seção 3)/);
    assert.doesNotMatch(kit, /seção 3c-guard|passo 3c\b/);
  });

  it("cada lint determinístico e a completude do fetch rodam no runner que alimenta o agente (#17795)", () => {
    const runner = readFileSync(resolve(ROOT, "scripts/run-test-email-lints.ts"), "utf8");
    for (const script of [
      "lint-test-email.ts",
      "lint-test-email-structure.ts",
      "lint-test-email-encoding.ts",
      "lint-test-email-link-tracking.ts",
      "lint-test-email-image-freshness.ts",
      "lint-test-email-size.ts",
    ]) {
      assert.ok(runner.includes(`"${script}"`), `o runner deve rodar ${script}`);
    }
    assert.match(runner, /classifyFetchCompleteness\(/);
    assert.match(kit, /### K1\. Ler o laudo dos lints/);
  });

  it("carrega os guards de leitura: fail-closed, fetch truncado, lint que não rodou, decode do dump", () => {
    assert.match(agent, /NUNCA retornar `status: ok`/);
    assert.match(kit, /`reason: "truncated_fetch"`/);
    assert.match(kit, /`reason: "lint_failed"`/);
    assert.match(kit, /\*\*nunca\*\* vale como "sem achados"/);
    assert.match(kit, /info:link_decode_artifact/);
  });

  it("o Kit cita os marcadores do leaderboard (renderer, #9247)", () => {
    // O vínculo marcador × renderer fica em test/review-test-email-leaderboard-marker.test.ts.
    assert.match(kit, /marcadores "[^"]+"( ou "[^"]+")* aparece no body/);
  });
});

describe("review-test-email: Processo Beehiiv fora do prompt (#14041)", () => {
  const archived = readFileSync(resolve(ROOT, "docs/archive/review-test-email-beehiiv.md"), "utf8");

  it("o prompt do agent não carrega mais o bloco Beehiiv", () => {
    assert.doesNotMatch(agent, /^## Processo Beehiiv/m);
    assert.doesNotMatch(agent, /^## Regras \(Beehiiv\)/m);
    assert.doesNotMatch(agent, /^### 3c-guard\./m);
    assert.doesNotMatch(agent, /seção 3c-guard/, "Brevo e o aviso do topo remetem ao K11, não ao bloco arquivado");
  });

  it("platform: beehiiv não é suportado sem shell e aponta o arquivo arquivado (#17795)", () => {
    assert.match(agent, /`platform = "beehiiv"`[^\n]*não suportado[^\n]*docs\/archive\/review-test-email-beehiiv\.md/);
  });

  it("o arquivo arquivado guarda o processo inteiro", () => {
    assert.match(archived, /^## Processo Beehiiv/m);
    assert.match(archived, /### 1c\. Sanidade de tamanho do fetch/);
    assert.match(archived, /### 3c-guard\./);
    assert.match(archived, /^## Regras \(Beehiiv\)/m);
    assert.match(archived, /autossuficiente desde o #11848/);
  });
});
