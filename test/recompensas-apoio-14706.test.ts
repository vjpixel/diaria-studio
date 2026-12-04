/**
 * test/recompensas-apoio-14706.test.ts (#14706)
 *
 * O parágrafo de apoio do PARA ENCERRAR citava recompensas que não existem
 * mais (artigo especial do mês, sorteios, acesso antecipado; no snippet, a
 * Retrospectiva do Mês). Pedido do editor (03/12/2026): nomes atuais das
 * recompensas (#12613, #14533, #14546). O snippet `data/snippets/
 * encerramento-social-apoio.md` fica fora do git (#5227) e é corrigido à
 * parte; o template da diária, que alimenta o writer, é travado aqui.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TEMPLATE = readFileSync(resolve(ROOT, "context/templates/newsletter.md"), "utf-8");

function apoioParagraph(): string {
  const line = TEMPLATE.split("\n").find((l) => l.includes("Apoie a curadoria"));
  assert.ok(line, "template da diária sem o parágrafo de apoio");
  return line;
}

describe("#14706 — recompensas do parágrafo de apoio (template da diária)", () => {
  it("cita as recompensas atuais", () => {
    const p = apoioParagraph();
    for (const nome of ["Claude em Dia", "Atualiza AI", "Manual de Bolso", "Hora Prática"]) {
      assert.ok(p.includes(`**${nome}**`), `faltou **${nome}**: ${p}`);
    }
  });

  it("não cita recompensas descontinuadas", () => {
    const p = apoioParagraph();
    assert.doesNotMatch(p, /artigo especial/i);
    assert.doesNotMatch(p, /sorteio/i);
    assert.doesNotMatch(p, /acesso antecipado/i);
    assert.doesNotMatch(p, /Retrospectiva do M[êe]s/i);
  });
});
