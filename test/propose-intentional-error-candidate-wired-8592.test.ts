/**
 * test/propose-intentional-error-candidate-wired-8592.test.ts (#8592)
 *
 * Guard estático (mesmo padrão de `test/gate-at-wired-8866.test.ts`):
 * `scripts/propose-intentional-error-candidate.ts` tem lib pura bem testada
 * (`propose-intentional-error-candidate-8592.test.ts`,
 * `propose-intentional-error-candidate-cli-8592.test.ts`), mas review da PR
 * #8885 (achado 1, alta confiança/P1) apontou que nada no pipeline real
 * chamava o CLI — o playbook `.claude/agents/orchestrator-stage-4.md`, que o
 * próprio docstring do módulo cita como consumidor, nunca tinha sido
 * tocado. Este teste garante que a invocação existe no playbook ANTES do
 * texto que documenta o fallback manual (candidate: null) — não em
 * qualquer lugar do arquivo.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { readStage4Playbook, readStage4TurnPlaybook, STAGE4_FALLBACK_FILE } from "../scripts/lib/stage4-playbook.ts";

describe("#8592: orchestrator-stage-4.md chama o gerador determinístico antes do fallback manual", () => {
  const playbook = ".claude/agents/orchestrator-stage-4.md";
  const text = readStage4Playbook(); // pré-gate + gate (#14033)

  it("#12330: fallback manual consulta grafia e entidade antes de propor", () => {
    const fallback = text.slice(text.indexOf("`candidate: null`"));
    assert.match(fallback, /--check-wrong "<grafia>" --check-correct "<entidade correta>"/);
  });

  it("contém a invocação do CLI propose-intentional-error-candidate.ts", () => {
    const callIdx = text.indexOf(
      "npx tsx scripts/propose-intentional-error-candidate.ts --edition-dir {EDITION_DIR}/",
    );
    assert.ok(callIdx > -1, `${playbook} não chama propose-intentional-error-candidate.ts`);
  });

  it("a invocação do CLI vem ANTES da instrução de fallback manual (candidate: null)", () => {
    // #14929: o passo a passo mora no fallback; o arquivo de turno resume a
    // regra numa linha que também cita o gerador antes do `candidate: null`.
    const fallbackMarker = "`candidate: null`";
    const fb = readFileSync(resolve(import.meta.dirname, "..", STAGE4_FALLBACK_FILE), "utf8");
    const turn = readStage4TurnPlaybook();
    for (const [where, src, call] of [
      [STAGE4_FALLBACK_FILE, fb, "npx tsx scripts/propose-intentional-error-candidate.ts --edition-dir {EDITION_DIR}/"],
      [playbook, turn, "propose-intentional-error-candidate.ts"],
    ] as const) {
      const callIdx = src.indexOf(call);
      const fallbackIdx = src.indexOf(fallbackMarker);
      assert.ok(callIdx > -1 && fallbackIdx > -1, `marcadores ausentes em ${where}`);
      assert.ok(
        callIdx < fallbackIdx,
        `${where}: chamada do CLI (offset ${callIdx}) deve vir antes do fallback manual (offset ${fallbackIdx})`,
      );
    }
  });

  it("instrui apresentar o candidato não-null direto ao editor, sem reaplicar o filtro manualmente", () => {
    assert.ok(
      /apresentar direto ao editor/.test(text),
      `${playbook}: não instrui apresentar o candidato do gerador diretamente ao editor`,
    );
  });
});
