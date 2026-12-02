/**
 * Regressão #14630: `plan-record-merge.ts dispatch` (#14196) grava o início da
 * unidade em `timeline.started`, e o renderer lia só `timeline.dispatch` —
 * a tabela do relatório do develop saía com Início/Duração em "—".
 *
 * O plan é gravado pelas funções reais do helper (`recordDispatch` +
 * `recordMerge`), não montado à mão, para que uma troca futura do nome do
 * campo num dos lados volte a quebrar este teste.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { recordDispatch, recordMerge, entries } from "../scripts/plan-record-merge.ts";
import { buildTimelineRows, renderTimeline, type Plan } from "../scripts/render-overnight-timeline.ts";

function planGravadoPeloHelper(): Plan {
  const plan = {
    started_at: "2026-12-01T23:50:00.000Z",
    issues: [
      { number: 14611, status: "pendente" },
      { number: 14612, status: "pendente" },
    ],
  };
  recordDispatch(plan, ["14611"], "develop/fix-14611", "1", "2026-12-01T23:55:30.000Z");
  recordDispatch(plan, ["14612"], "develop/fix-14612", "1", "2026-12-02T00:00:00.000Z");
  const rows = entries(plan);
  recordMerge([rows[0]], { number: 14628, headRefName: "develop/fix-14611", mergedAt: "2026-12-02T00:10:30.000Z" }, "done");
  return plan as unknown as Plan;
}

describe("render-overnight-timeline lê timeline.started do plan-record-merge (#14630)", () => {
  it("unidade mergeada tem início e duração", () => {
    const plan = planGravadoPeloHelper();
    assert.equal((plan.issues as Array<{ timeline?: Record<string, string> }>)[0].timeline?.dispatch, undefined,
      "pré-condição: o helper grava started, não dispatch");
    const [merged, emAndamento] = buildTimelineRows(plan);
    assert.notEqual(merged.inicio, "—");
    assert.equal(merged.duracao, "15m");
    assert.equal(merged.durationMs, 15 * 60_000);
    assert.equal(merged.endLabel, "mergeado");
    assert.equal(emAndamento.endLabel, "em andamento", "started sem merged = em andamento, não '—'");
    assert.notEqual(emAndamento.inicio, "—");
  });

  it("rodapé 'Unidade mais lenta' sai preenchido", () => {
    const out = renderTimeline(planGravadoPeloHelper(), { title: "Timeline da sessão", totalLabel: "Total da sessão" });
    assert.ok(out.includes("**Unidade mais lenta:** #14611 (15m)"), out);
  });

  it("dispatch continua tendo precedência sobre started", () => {
    const plan: Plan = {
      started_at: "2026-12-01T23:00:00.000Z",
      issues: [{
        number: 1, priority: "P3", status: "mergeada", batch: null,
        timeline: { dispatch: "2026-12-01T23:10:00.000Z", started: "2026-12-01T23:30:00.000Z", merged: "2026-12-01T23:40:00.000Z" },
      }],
    } as unknown as Plan;
    assert.equal(buildTimelineRows(plan)[0].duracao, "30m");
  });
});
