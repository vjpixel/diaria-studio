/**
 * Regressão #14683: `render-overnight-timeline.ts` imprimia uma row por
 * entrada de `plan.issues`, inclusive as `status: "fora-da-rodada-por-track"`
 * (#12170) que a rodada guarda só para a convergência. Na 261202 eram ~70
 * linhas `| #NNNN | — | — | — | — |` antes das 24 unidades reais.
 *
 * Plano misto: unidades reais (solo, lote), excluídas por track (formato novo
 * e legado `pulada` + `in_round: false`), e uma fora da rodada COM evento
 * gravado, que tem dado real e continua na tabela.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildTimelineRows,
  countOmittedFromTimeline,
  isOmittedFromTimeline,
  renderTimeline,
  type Plan,
  type PlanIssue,
} from "../scripts/render-overnight-timeline.ts";

const T = (hhmm: string) => `2026-12-02T${hhmm}:00.000Z`;

function planoMisto(): Plan {
  return {
    started_at: T("01:00"),
    issues: [
      { number: 9001, status: "fora-da-rodada-por-track", in_round: false, exec_track_painel: "develop" },
      { number: 9002, status: "fora-da-rodada-por-track", in_round: false, exec_track_painel: "bloqueada", timeline: {} },
      { number: 9003, status: "pulada", in_round: false, exec_track_painel: "agendada" },
      { number: 100, priority: "P2", status: "mergeada", batch: null, pr: 200, timeline: { dispatch: T("01:10"), merged: T("01:40") } },
      { number: 101, priority: "P3", status: "mergeada", batch: "lote-x", pr: 201, timeline: { dispatch: T("01:15"), merged: T("02:15") } },
      { number: 102, priority: "P3", status: "mergeada", batch: "lote-x", pr: 201, timeline: { dispatch: T("01:15"), merged: T("02:15") } },
      { number: 9004, status: "fora-da-rodada-por-track" },
      { number: 103, priority: "P2", status: "pulada", in_round: false, batch: null, pr: null, timeline: { pulada: T("01:20") } },
    ],
  } as unknown as Plan;
}

describe("render-overnight-timeline omite entradas fora da rodada sem timeline (#14683)", () => {
  it("buildTimelineRows só traz as unidades com dado", () => {
    const rows = buildTimelineRows(planoMisto());
    assert.deepEqual(
      rows.map((r) => r.unidade),
      ["#100", "lote lote-x (#101, #102)", "#103"],
    );
  });

  it("renderTimeline sem rows de traço e com a contagem das omitidas", () => {
    const out = renderTimeline(planoMisto());
    for (const n of [9001, 9002, 9003, 9004]) {
      assert.ok(!out.includes(`#${n}`), `#${n} não deveria aparecer:\n${out}`);
    }
    assert.ok(!out.includes("| — | — | — | — |"), out);
    assert.ok(out.includes("_4 issues fora da rodada (por track) omitidas da tabela._"), out);
    assert.ok(out.includes("**Unidade mais lenta:** lote lote-x (#101, #102) (1h00m)"), out);
    assert.equal(countOmittedFromTimeline(planoMisto()), 4);
  });

  it("singular e plano só com excluídas", () => {
    const plan = { issues: [{ number: 1, status: "fora-da-rodada-por-track", in_round: false }] } as unknown as Plan;
    assert.deepEqual(buildTimelineRows(plan), []);
    const out = renderTimeline(plan);
    assert.ok(out.includes("_(nenhuma unidade registrada)_"), out);
    assert.ok(out.includes("_1 issue fora da rodada (por track) omitida da tabela._"), out);
  });

  it("plano sem excluídas não ganha nota", () => {
    const plan = { issues: [{ number: 5, status: "pendente", batch: null }] } as unknown as Plan;
    const out = renderTimeline(plan);
    assert.ok(!out.includes("omitid"), out);
    assert.equal(buildTimelineRows(plan).length, 1, "issue da rodada sem timeline segue na tabela");
  });

  it("isOmittedFromTimeline: fora da rodada com evento não é omitida", () => {
    const base = { number: 1, priority: "P3", batch: null, pr: null } as const;
    assert.equal(isOmittedFromTimeline({ ...base, status: "fora-da-rodada-por-track" } as PlanIssue), true);
    assert.equal(isOmittedFromTimeline({ ...base, status: "pulada", in_round: false } as PlanIssue), true);
    assert.equal(isOmittedFromTimeline({ ...base, status: "pulada", in_round: false, timeline: { pulada: T("03:00") } } as PlanIssue), false);
    assert.equal(isOmittedFromTimeline({ ...base, status: "pendente" } as PlanIssue), false);
  });
});
