/** #16281: um box por nível de apoio. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { apoioNivelBoxProblems } from "../scripts/lib/diaria/apoio-nivel-box.ts";
import { APOIADOR_BENEFICIOS } from "../scripts/lib/shared/apoiador-beneficios.ts";
import { isSnippetEligibleForDiaria, parseSnippetContent } from "../scripts/lib/box-usage.ts";
import { selectBoxesForSlots, type RankedBox } from "../scripts/select-boxes-by-clicks.ts";
import { findDuplicateSnippetUrls } from "../scripts/box-click-report.ts";

const box = (nivel: string, itens: string[], extra = "") => `<!--
nivel_apoio: ${nivel}
evento: apoio-niveis
${extra}-->

Título

${itens.map((i) => `- ${i}: descrição.`).join("\n")}

[Apoiar](https://apoia.se/diaria?utm_campaign=apoio-nivel-${nivel})
`;
const CLUBE = ["Ligando os Tokens", "Atualiza AI"];
const ranked = (file: string, score: number): RankedBox => ({
  file, nome: file, editionsAppeared: 1, avgUniqueVerifiedClicks: score, trend: null, score,
});

describe("#16281 — boxes de nível", () => {
  it("a seleção nunca põe dois boxes de nível na mesma edição", () => {
    const snippets = [
      parseSnippetContent("apoio-nivel-clube.md", box("apoiador", CLUBE)),
      parseSnippetContent("apoio-nivel-nucleo.md", box("patrono", ["Hora Prática"])),
      parseSnippetContent("outro.md", "Outro\n\n[x](https://example.com)"),
    ];
    const picks = selectBoxesForSlots({
      ranked: [ranked("apoio-nivel-clube.md", 9), ranked("apoio-nivel-nucleo.md", 8), ranked("outro.md", 1)],
      slotsToFill: [1, 2],
      excludeFiles: new Set(),
      eventKeysByFile: new Map(snippets.map((s) => [s.file, s.eventKeys ?? []])),
    });
    assert.deepEqual(picks.map((p) => p.file), ["apoio-nivel-clube.md", "outro.md"]);
  });

  it("box em dia não avisa", () => {
    assert.deepEqual(apoioNivelBoxProblems(box("apoiador", CLUBE)), []);
    assert.deepEqual(apoioNivelBoxProblems("sem header"), []);
  });

  it("benefício que muda de nível na tabela sem atualizar o box gera aviso", () => {
    const stack = APOIADOR_BENEFICIOS.find((b) => b.id === "stack")!;
    const niveis = stack.niveis;
    try {
      stack.niveis = ["mantenedor", "patrono"];
      assert.match(apoioNivelBoxProblems(box("apoiador", CLUBE)).join(" "), /"Atualiza AI" não é o que este nível acrescenta/);
      assert.match(apoioNivelBoxProblems(box("mantenedor", [])).join(" "), /falta "Atualiza AI"/);
    } finally {
      stack.niveis = niveis;
    }
  });

  it("item renomeado e nível desconhecido avisam", () => {
    assert.match(apoioNivelBoxProblems(box("apoiador", ["Ligando os Tokens", "Stack"])).join(" "), /não é benefício/);
    assert.match(apoioNivelBoxProblems(box("vip", [])).join(" "), /não existe/);
  });

  it("rascunho (runtime: false) fica fora da diária e não conta como URL duplicada", () => {
    const rascunho = parseSnippetContent("a.md", box("apoiador", CLUBE, "runtime: false\n"));
    assert.equal(isSnippetEligibleForDiaria(rascunho), false);
    const vivo = parseSnippetContent("b.md", box("apoiador", CLUBE));
    assert.deepEqual(findDuplicateSnippetUrls([rascunho, vivo]), []);
  });
});
