/**
 * #16673: fala atribuída na descrição de item do pool pode passar sem fact-check.
 * Caso real (261224, RADAR do g1).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { hasAttribution } from "../scripts/lib/pool-attribution.ts";
import { checkPoolAttributionUnchecked, STAGE_4_RULES } from "../scripts/lib/invariant-checks/stage-4.ts";

const ATTRIBUTED = [
  "Especialistas ouvidos pela DW pedem correção mais rápida de falhas, sem pânico.",
  "Segundo a prefeitura, 87% dos pacientes respondem.",
  "A maior precisão do setor, segundo a empresa.",
  "Frank Elderson, do Banco Central Europeu, alerta que os ataques ficaram mais fáceis.",
  "Pesquisadores da universidade defendem regras próprias para o setor.",
  "A Anthropic pede limites por patamar de capacidade.",
  "De acordo com o relatório, o uso dobrou em um ano.",
  "45% afirmam usar IA todo dia, segundo a empresa.",
];

const PLAIN = [
  "45% afirmam confiar mais em um agente de IA do que em si mesmos.",
  "Entre os jovens ouvidos, 12,4% dos meninos disseram já ter criado deepfakes.",
  "Na pesquisa, 23% dizem que a IA reduziu vagas de entrada.",
  "No segundo trimestre, a receita da empresa subiu 40% com os novos planos.",
  "O Dots executa tarefas em segundo plano e se conecta a mais de 4 mil aplicativos.",
  "O app avisa quando há golpe e pede permissão antes de enviar e-mail.",
  "O painel envia alertas para o time e aponta cobranças duplicadas.",
  "A Ferramenta sugere o tamanho na loja do shopping até dezembro.",
  "O modelo marca 41,3 no benchmark, contra 24,1 da versão anterior.",
];

describe("#16673 hasAttribution", () => {
  for (const d of ATTRIBUTED) it(`atribuição: ${d}`, () => assert.equal(hasAttribution(d), true));
  for (const d of PLAIN) it(`sem atribuição: ${d}`, () => assert.equal(hasAttribution(d), false));
});

describe("#16673 invariante pool-attribution-unchecked", () => {
  function run(descriptions: string[]) {
    const dir = mkdtempSync(join(tmpdir(), "pool-attr-16673-"));
    try {
      const items = descriptions
        .map((d, i) => `**[Item ${i}](https://example.com/${i})**\n${d}`)
        .join("\n\n");
      writeFileSync(join(dir, "02-reviewed.md"), `**📡 RADAR**\n\n${items}\n\n---\n`);
      return checkPoolAttributionUnchecked(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("um warning só, listando apenas os itens com atribuição", () => {
    const out = run([ATTRIBUTED[0], PLAIN[0]]);
    assert.equal(out.length, 1);
    assert.equal(out[0].severity, "warning");
    assert.match(out[0].message, /Fala atribuída em 1 item.*fact-check do pool é parcial/);
    assert.match(out[0].message, /example\.com\/0/);
    assert.doesNotMatch(out[0].message, /example\.com\/1/);
  });

  it("pool sem atribuição não avisa", () => assert.deepEqual(run(PLAIN.slice(0, 2)), []));

  it("está registrado no Stage 4", () => {
    assert.ok(STAGE_4_RULES.some((r) => r.id === "pool-attribution-unchecked"));
  });

  it("o prompt do writer-pool carrega a regra de atribuição", () => {
    const prompt = readFileSync(resolve(import.meta.dirname, "..", ".claude/agents/writer-pool.md"), "utf8");
    assert.match(prompt, /Fala atribuída só ao assunto dela \(#16673\)/);
  });
});
