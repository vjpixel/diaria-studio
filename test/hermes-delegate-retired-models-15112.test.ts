/**
 * test/hermes-delegate-retired-models-15112.test.ts (#15112)
 *
 * O OpenRouter retirou `dots-studio/dots-3-note-preview:free` (HTTP 404 "no
 * longer available on OpenRouter", agent.log do 300 desde 07/12/2026). Com o
 * id ainda como 1º elo de MODELS_DEFAULT, toda delegação gastava uma
 * tentativa morta e somava SAW_CONFIG_ERROR_SIGNAL. Este guard trava que um
 * id retirado não volte à cadeia do wrapper nem à tabela do SKILL.md.
 *
 * Ao retirar outro id do catálogo, acrescentá-lo a RETIRED_MODELS.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const WRAPPER_PATH = join(ROOT, "hermes", "scripts", "claude-delegate.sh");
const SKILL_PATH = join(ROOT, "hermes", "skills", "hermes-diaria-continuo", "SKILL.md");

const RETIRED_MODELS = ["dots-studio/dots-3-note-preview:free"];

function modelsDefaultLine(src: string): string {
  const line = src.split("\n").find((l) => l.startsWith("MODELS_DEFAULT=("));
  assert.ok(line, "linha MODELS_DEFAULT=( não encontrada em claude-delegate.sh");
  return line!;
}

function delegateTableRow(src: string): string {
  const line = src
    .split("\n")
    .find((l) => l.includes("claude-delegate.sh") && l.trim().startsWith("|"));
  assert.ok(line, "linha da tabela com claude-delegate.sh não encontrada no SKILL.md");
  return line!;
}

describe("#15112 — id retirado do OpenRouter fora da cadeia de delegação", () => {
  const wrapper = readFileSync(WRAPPER_PATH, "utf8");
  const skill = readFileSync(SKILL_PATH, "utf8");

  for (const id of RETIRED_MODELS) {
    it(`MODELS_DEFAULT não inclui ${id}`, () => {
      assert.ok(
        !modelsDefaultLine(wrapper).includes(`"${id}"`),
        `${id} foi retirado do OpenRouter (#15112) e não pode voltar a MODELS_DEFAULT`,
      );
    });

    it(`tabela do SKILL.md não lista ${id}`, () => {
      assert.ok(
        !delegateTableRow(skill).includes(id),
        `${id} foi retirado do OpenRouter (#15112) e não pode voltar à tabela da cadeia`,
      );
    });
  }

  it("o 1º elo da cadeia é thinkingmachines/inkling-small:free", () => {
    assert.match(modelsDefaultLine(wrapper), /^MODELS_DEFAULT=\("thinkingmachines\/inkling-small:free" /);
  });
});
