/**
 * #15921: `measure-round-diff-stats.ts` recusa `--own-shas ""` desde a #15893
 * (exit 1, nada persistido). As skills `diaria-overnight` e `diaria-develop`
 * ainda diziam que a lista vazia era "rodada sem merge = diff zero", e o
 * coordenador seguia o texto e levava exit 1. Trava o texto das duas.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");

for (const skill of ["diaria-overnight", "diaria-develop"]) {
  describe(`#15921 — ${skill}: rodada sem merge e --own-shas vazio`, () => {
    const text = readFileSync(resolve(ROOT, `.claude/skills/${skill}/SKILL.md`), "utf8");

    it("não manda passar lista vazia nem a chama de diff zero", () => {
      assert.ok(!/lista vazia `--own-shas ""` = (rodada|sessão) sem merge = diff zero/.test(text));
    });

    it("manda pular a medição na rodada sem merge e cita a recusa do script", () => {
      assert.ok(/(rodada|sessão) sem merge: pular só a medição, sem rodá-la com lista vazia/.test(text));
      assert.ok(/`--own-shas ""` é recusado, exit 1 sem persistir/.test(text));
    });
  });
}

describe("#15921 — o script realmente recusa a lista vazia (a skill descreve o que ele faz)", () => {
  it("measure-round-diff-stats.ts trata --own-shas vazio como erro", () => {
    const src = readFileSync(resolve(ROOT, "scripts/measure-round-diff-stats.ts"), "utf8");
    assert.match(src, /--own-shas veio vazio: informe ao menos um SHA; nada persistido/);
  });
});
