/**
 * test/onboarding-followup-cap-por-pessoa-10660.test.ts (#10660)
 *
 * `capWindowOverflows` (#10652) usava capacidade fixa `cap × graceDays`, como
 * se a coorte estivesse sempre no 1º dia da janela. Três falhas: o alarme
 * sumia antes da perda acabar (a coorte encolhe, mas os dias restantes
 * também), excedente pequeno só alarmava no dia 0, e coorte entrando no meio
 * da janela passava calada. Agora a capacidade é por pessoa (dias que restam
 * da janela de cada um), simulada na ordem do corte do teto.
 * Desde o #12569 só o convite D+6 (`form`) tem janela, então os casos usam ele.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  capWindowOverflows,
  capWindowStartSec,
  isFailedFollowupRun,
  resolveFollowupConfig,
  type FollowupDue,
  type FollowupStepKind,
} from "../scripts/lib/onboarding-followup.ts";
import { runFollowupRound } from "../scripts/onboarding-followup-run.ts";
import { emptyStore } from "../scripts/lib/onboarding-store.ts";

import { FORM_CFG, FORM_SECRET, FORM_SNIPPETS, formCohortDeps, formCohortStore } from "./_helpers/followup-form-cohort.ts";
import { buildFollowupPanel } from "../scripts/lib/onboarding-followup-panel.ts";

const DAY = 86_400;
const T0 = Date.parse("2026-01-01T12:00:00Z") / 1000;

function dueOf(kind: FollowupStepKind, n: number, firstId = 1): FollowupDue[] {
  return Array.from({ length: n }, (_, i) => ({ kit_subscriber_id: firstId + i, email: `${firstId + i}@x.com`, kind }));
}

describe("#10660 capWindowOverflows — capacidade por pessoa (puro)", () => {
  const cfg10 = { graceDays: 10, formFirstDays: 30 };

  it("coorte entrando no meio da janela (5 de 10 dias restantes, cap 300, 2.500): alarma 1.000", () => {
    // Cadastro em T0 → janela (D+30 aqui) começa em T0+30d; agora é T0+35d.
    const r = capWindowOverflows(dueOf("form", 2500), 300, T0 + 35 * DAY, cfg10, () => T0);
    // A conta antiga (2.500 ≤ 300 × 10) não alarmava.
    assert.deepEqual(r, [{ kind: "form", eligible: 2500, capacity: 1500, projected_vencidas: 1000 }]);
  });

  it("coorte que cabe nos dias restantes: não alarma", () => {
    assert.deepEqual(capWindowOverflows(dueOf("form", 1500), 300, T0 + 35 * DAY, cfg10, () => T0), []);
    assert.deepEqual(capWindowOverflows(dueOf("form", 300), 300, T0 + 39 * DAY, cfg10, () => T0), [], "último dia, cabe num lote");
  });

  it("excedente pequeno (entre 0 e cap) segue alarmando enquanto a perda existe", () => {
    const cfg3 = { graceDays: 3, formFirstDays: 30 };
    // Dia 0: 7 elegíveis, cap 2 × 3 dias = 6 → 1 vence.
    assert.equal(capWindowOverflows(dueOf("form", 7), 2, T0 + 30 * DAY, cfg3, () => T0)[0]?.projected_vencidas, 1);
    // Dia 1: saíram 2, restam 5 para 2 dias × 2 = 4 → ainda 1 vence.
    assert.equal(capWindowOverflows(dueOf("form", 5, 3), 2, T0 + 31 * DAY, cfg3, () => T0)[0]?.projected_vencidas, 1);
    // Dia 2: restam 3 para 1 dia × 2 → ainda 1 vence.
    assert.equal(capWindowOverflows(dueOf("form", 3, 5), 2, T0 + 32 * DAY, cfg3, () => T0)[0]?.projected_vencidas, 1);
  });

  it("segue a ordem do teto: quem vence antes sai antes, sem acusar perda evitável", () => {
    const cfg2 = { graceDays: 2, formFirstDays: 30 };
    const now = T0 + 31 * DAY;
    // id 1: cadastro em T0 (último dia da janela); id 2: cadastro T0+1d (1º dia).
    const anchors = new Map([[1, T0], [2, T0 + DAY]]);
    const anchor = (d: FollowupDue) => anchors.get(d.kit_subscriber_id) ?? null;
    assert.deepEqual(capWindowOverflows(dueOf("form", 2), 1, now, cfg2, anchor), []);
    // Três pessoas, cap 1: o mais novo (id 3, também 1º dia) fica para o dia 2 → vence.
    anchors.set(3, T0 + DAY);
    assert.deepEqual(capWindowOverflows(dueOf("form", 3), 1, now, cfg2, anchor), [
      { kind: "form", eligible: 3, capacity: 2, projected_vencidas: 1 },
    ]);
  });

  it("offsets por etapa: só o form tem janela; apoio (#12569) e lembrete não vencem", () => {
    assert.equal(capWindowStartSec("form", T0, { formFirstDays: 14 }), T0 + 14 * DAY);
    assert.equal(capWindowStartSec("form", null, { formFirstDays: 14 }), null);
    for (const kind of ["apoio30", "apoio90", "apoio180", "apoio360", "form_lembrete"] as const) {
      assert.equal(capWindowStartSec(kind, T0, { formFirstDays: 14 }), null, kind);
    }
    assert.deepEqual(capWindowOverflows(dueOf("apoio30", 5000), 300, T0 + 39 * DAY, cfg10, () => T0), []);
  });

  it("devido sem âncora não tem prazo conhecido: não conta como vencida", () => {
    assert.deepEqual(capWindowOverflows(dueOf("form", 50), 1, T0 + 39 * DAY, cfg10, () => null), []);
  });
});

// ---------------------------------------------------------------------------
// Rodadas seguidas do executor sobre a mesma coorte (store em disco)
// ---------------------------------------------------------------------------

describe("#10660 executor — dias 6, 7 e 8 sobre a mesma coorte", () => {
  // cap 2, janela de 3 dias.
  const cfg = resolveFollowupConfig({ ...FORM_CFG, grace_days: 3, max_recipients_per_lot: 2 });

  async function rounds(n: number, days: number[]) {
    const storePath = formCohortStore(Array.from({ length: n }, () => T0));
    const d = formCohortDeps();
    const out = [];
    for (const day of days) {
      out.push((await runFollowupRound({ storePath, send: true, cfg, snippets: FORM_SNIPPETS, formLinkSecret: FORM_SECRET, nowMs: (T0 + day * DAY) * 1000 }, d)).run);
    }
    return out;
  }

  it("10 elegíveis: o alarme continua até o fim da janela (antes sumia no dia 8) e cessa quando a perda se consuma", async () => {
    const [d6, d7, d8, d9] = await rounds(10, [6, 7, 8, 9]);
    for (const [label, r] of [["dia 6", d6], ["dia 7", d7], ["dia 8", d8]] as const) {
      assert.equal(r.counts.form?.enviado, 2, `${label}: lote parcial até o teto (#10631)`);
      assert.equal(r.cap_window_overflow, 1, `${label}: alarme segue enquanto houver perda`);
      assert.equal(r.counts.form?.excede_janela, 4, `${label}: as mesmas 4 pessoas vão vencer`);
      assert.equal(isFailedFollowupRun(r), true, label);
    }
    // Dia 9: janela fechada — as 4 viraram `vencida` (já contado), nada mais a projetar.
    assert.equal(d9.cap_window_overflow, 0);
    assert.equal(d9.counts.form?.vencida, 4);
    assert.equal(d9.counts.form?.excede_janela, undefined);
  });

  it("6 elegíveis (cabe na janela): nenhuma rodada alarma, e ninguém vence", async () => {
    const runs = await rounds(6, [6, 7, 8, 9]);
    for (const r of runs) {
      assert.equal(r.cap_window_overflow, 0);
      assert.equal(isFailedFollowupRun(r), false);
    }
    assert.deepEqual(runs.slice(0, 3).map((r) => r.counts.form?.enviado), [2, 2, 2]);
    assert.equal(runs[3].counts.form?.vencida, undefined);
  });
});

describe("#10680 precisão e limites da projeção", () => {
  const cfg = { graceDays: 10, formFirstDays: 30 };

  it("39,5 dias: meio dia restante comporta somente o lote de hoje", () => {
    assert.deepEqual(capWindowOverflows(dueOf("form", 6), 3, T0 + 39.5 * DAY, cfg, () => T0), [
      { kind: "form", eligible: 6, capacity: 3, projected_vencidas: 3 },
    ]);
  });

  it("1,5 dia restante comporta hoje e amanhã; 1,4 também (ceil, não round)", () => {
    for (const day of [38.5, 38.6]) {
      assert.deepEqual(capWindowOverflows(dueOf("form", 9), 3, T0 + day * DAY, cfg, () => T0), [
        { kind: "form", eligible: 9, capacity: 6, projected_vencidas: 3 },
      ]);
    }
  });

  it("form no meio da janela usa formFirstDays e fração restante", () => {
    assert.deepEqual(capWindowOverflows(dueOf("form", 8), 2, T0 + 36.5 * DAY, cfg, () => T0), []);
    assert.deepEqual(capWindowOverflows(dueOf("form", 10), 2, T0 + 36.5 * DAY, cfg, () => T0), [
      { kind: "form", eligible: 10, capacity: 8, projected_vencidas: 2 },
    ]);
  });

  it("âncora nula fica depois das válidas e não ganha vencimento inventado", () => {
    assert.deepEqual(capWindowOverflows(dueOf("form", 4), 1, T0 + 39.5 * DAY, cfg,
      (d) => d.kit_subscriber_id === 1 ? null : T0), [
      { kind: "form", eligible: 4, capacity: 2, projected_vencidas: 2 },
    ]);
  });

  it("painel apresenta estimativa sem prometer um mínimo de perdas", () => {
    const store = emptyStore();
    store.followup = { people: {}, lots: {}, last_run: {
      at: "2026-02-09T12:00:00Z", apoio_blocked: null, form_blocked: null,
      lots_created: 0, lots_failed: 0, over_cap: 0, lookups_failed: 0,
      cap_window_overflow: 1, counts: { apoio30: { excede_janela: 3 } },
    } };
    const alert = buildFollowupPanel(store).alerts.find((a) => a.kind === "cap_window_overflow");
    assert.ok(alert);
    assert.match(alert.mensagem, /estimativa/i);
    assert.doesNotMatch(alert.mensagem, /ao menos|vão vencer/);
    assert.match(alert.mensagem, /3/);
  });
});
