/**
 * test/clarice-prose-exit-contract-15135.test.ts (#15135, #15123 item 3)
 *
 * O #15115 (#14849) mudou o contrato do `scripts/clarice-correct.ts`: toda
 * falha da API e a sonda vazia passaram do exit 3 (halt) para o exit 6
 * `clarice_unavailable`, e o evento `clarice_rest_failed` do run-log virou
 * `clarice_unavailable`. A prosa que agentes e o editor leem ficou citando o
 * contrato velho. Guard: essas superfícies não voltam a citá-lo.
 *
 * As superfícies em `.claude/` (skill `diaria-2-escrita`,
 * `orchestrator-stage-2.md` e o fallback dele) entraram como `todo` na #15146,
 * porque a escrita em `.claude/` é negada no overnight agendado (#11255); a
 * correção saiu numa sessão develop e o `todo` caiu (#15135).
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

/** Padrões do contrato antigo, com o porquê de cada um. */
const STALE: Array<{ re: RegExp; why: string }> = [
  { re: /clarice_rest_failed/, why: "evento do run-log renomeado para clarice_unavailable (#14849)" },
  { re: /\b3 HTTP\/timeout/, why: "exit 3 de API do clarice-correct.ts virou exit 6 (#14849)" },
  { re: /Exit 2\/3\/5 do social/, why: "clarice-correct.ts não emite mais exit 3 (#14849)" },
  { re: /Exit 2\/3\/5 seguem/, why: "clarice-correct.ts não emite mais exit 3 (#14849); redação do cabeçalho de stage-2-run.ts (#15202)" },
  { re: /inclusive exit 6, é halt/, why: "exit 6 do social é pendência registrada, não halt (#15017)" },
  { re: /exit 3 por timeout/, why: "timeout da Clarice REST sai com exit 6 (#14849)" },
];

function staleHits(text: string): string[] {
  return STALE.filter(({ re }) => re.test(text)).map(({ re, why }) => `${re}: ${why}`);
}

describe("prosa do contrato de saída da Clarice REST (#15135)", () => {
  for (const file of [
    "docs/setup.md",
    "context/orchestrator-stage-4-fallback.md",
    ".claude/skills/diaria-2-escrita/SKILL.md",
    ".claude/agents/orchestrator-stage-2.md",
    ".claude/agents/orchestrator-stage-2-fallback.md",
    "scripts/stage-2-run.ts",
  ]) {
    it(`${file} não cita o contrato antigo`, () => {
      assert.deepEqual(staleHits(read(file)), []);
    });
  }

  for (const file of [".claude/skills/diaria-2-escrita/SKILL.md", ".claude/agents/orchestrator-stage-2.md"]) {
    it(`${file} descreve o exit 6 do social como pendência e só 2/5 como halt`, () => {
      const text = read(file);
      assert.match(text, /--record-clarice-pending/);
      assert.match(text, /Exit 2\/5\b/);
    });
  }

  it("o detector pega cada padrão do contrato antigo", () => {
    assert.equal(staleHits("grava clarice_rest_failed").length, 1);
    assert.equal(staleHits("Exit 2/3/5 do social seguem halt").length, 1);
    assert.equal(staleHits(" * Exit 2/3/5 seguem HALT (code 2), como na newsletter.").length, 1);
    assert.equal(staleHits(" * Exit 2/5 seguem HALT (code 2), como na newsletter.").length, 0);
    assert.equal(staleHits("2 sem chave, 3 HTTP/timeout/rede").length, 1);
    assert.equal(staleHits("qualquer falha, inclusive exit 6, é halt (exit 2)").length, 1);
    assert.equal(staleHits("REST exit 6 `clarice_unavailable` (timeout incluído)").length, 0);
  });
});
