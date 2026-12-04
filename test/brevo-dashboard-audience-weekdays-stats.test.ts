/**
 * test/brevo-dashboard-audience-weekdays-stats.test.ts (#2976, #2989, #14710)
 *
 * Regressão (#633) para o que sobrou do antigo teste do Resumo A/B/C por
 * Audiência depois que o resumo saiu do painel (#14710):
 *  - classificação fria/quente do naming (`classifyClariceAudience`, que segue
 *    alimentando o volume do ciclo e a nota de não classificadas);
 *  - z-test e MDE (`twoProportionZTest`/`minDetectableRelativeLift`, usados
 *    pelo teste de horário e pelo experimento de CTA);
 *  - #2989: recomendação dos 3 melhores dias da semana por open rate.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  classifyClariceAudience,
  twoProportionZTest,
  minDetectableRelativeLift,
  pickTopWeekdays,
  aggregateByWeekday,
  renderTopWeekdaysSection,
  type WeekdaySummary,
} from "../workers/brevo-dashboard/src/index.ts";
import type { BrevoCampaign } from "../workers/brevo-dashboard/src/types.ts";

// ─── Fixtures ────────────────────────────────────────────────────────────────

function makeGlobalStats(overrides: Partial<{
  sent: number; delivered: number; hardBounces: number; softBounces: number;
  uniqueViews: number; viewed: number; trackableViews: number;
  uniqueClicks: number; clickers: number; unsubscriptions: number;
  complaints: number; appleMppOpens: number;
}> = {}) {
  return {
    sent: 100, delivered: 98, hardBounces: 1, softBounces: 1,
    uniqueViews: 25, viewed: 30, trackableViews: 18,
    uniqueClicks: 3, clickers: 3, unsubscriptions: 0, complaints: 0,
    appleMppOpens: 5,
    ...overrides,
  };
}

function makeCampaign(id: number, name: string, sentDate: string, gsOverrides: Parameters<typeof makeGlobalStats>[0] = {}) {
  return {
    id,
    name,
    subject: "Test",
    status: "sent",
    sentDate,
    scheduledAt: sentDate,
    createdAt: sentDate,
    recipients: { lists: [id + 100] },
    listName: `List ${id}`,
    listSize: 100,
    statistics: {
      globalStats: makeGlobalStats(gsOverrides),
    },
  };
}

describe("classifyClariceAudience", () => {
  test("naming 'cold ...' → fria", () => {
    assert.equal(classifyClariceAudience("cold 2606-07 — A: subject"), "cold");
  });

  test("naming 'Clarice News ...' → quente", () => {
    assert.equal(classifyClariceAudience("Clarice News 2606-07 — A: subject"), "warm");
    assert.equal(classifyClariceAudience("Clarice News 2605 d02-B (qui)"), "warm");
  });

  test("naming desconhecido → null", () => {
    assert.equal(classifyClariceAudience("T1-W1 digest"), null);
  });

  // #3376: "Diar.ia Mensal {AAMM} — {timestamp}" passou a ser reconhecido
  // (era o exemplo canônico de "desconhecido" acima, antes do fix).
  test("#3376: naming do Digest Mensal 'Diar.ia Mensal AAMM — timestamp' → quente", () => {
    assert.equal(classifyClariceAudience("Diar.ia Mensal 2604 — 2026-05-14 19:26"), "warm");
  });
});

// ─── twoProportionZTest (#2976) ───────────────────────────────────────────────

describe("twoProportionZTest", () => {
  test("proporções idênticas → z=0, p=1 (não significativo)", () => {
    const r = twoProportionZTest(50, 1000, 50, 1000);
    assert.equal(r.z, 0);
    assert.ok(Math.abs(r.pValue - 1) < 1e-6);
  });

  test("diferença grande + amostra grande → p < 0.05 (significativo)", () => {
    // 10% vs 4% click rate em 2000 delivered cada — diferença robusta.
    const r = twoProportionZTest(200, 2000, 80, 2000);
    assert.ok(r.pValue < 0.05, `esperado p<0.05, obtido ${r.pValue}`);
  });

  test("diferença pequena + amostra pequena → p >= 0.05 (não significativo)", () => {
    const r = twoProportionZTest(3, 100, 2, 100);
    assert.ok(r.pValue >= 0.05, `esperado p>=0.05, obtido ${r.pValue}`);
  });

  test("n1 ou n2 = 0 → indeterminado (p=1)", () => {
    assert.equal(twoProportionZTest(0, 0, 5, 100).pValue, 1);
  });
});

// ─── pickTopWeekdays / renderTopWeekdaysSection (#2989) ──────────────────────

describe("pickTopWeekdays", () => {
  function row(weekday: number, openRate: number, count = 2): WeekdaySummary {
    return {
      weekday,
      label: String(weekday),
      count,
      delivered: 1000,
      opens: Math.round(openRate * 10),
      openRate,
      clicks: 0,
      ctor: 0,
      smallSample: count < 2,
    };
  }

  test("seleciona os 3 melhores por open rate", () => {
    const rows = [row(0, 10), row(1, 50), row(2, 30), row(3, 20), row(4, 40), row(5, 5), row(6, 15)];
    const top = pickTopWeekdays(rows, 3);
    assert.equal(top.length, 3);
    assert.deepEqual(top.map((r) => r.weekday), [1, 4, 2]); // 50, 40, 30
  });

  test("empate na fronteira do corte inclui todos os empatados (não corta arbitrariamente)", () => {
    const rows = [row(0, 50), row(1, 30), row(2, 30), row(3, 30), row(4, 10)];
    const top = pickTopWeekdays(rows, 3);
    // top-3 seria [50,30,30] mas há 3 dias com 30% — todos entram (4 no total).
    assert.equal(top.length, 4);
  });

  test("menos dias com dados que N → retorna todos", () => {
    const rows = [row(0, 50), row(1, 30)];
    assert.equal(pickTopWeekdays(rows, 3).length, 2);
  });

  test("sem dados → array vazio", () => {
    assert.deepEqual(pickTopWeekdays([row(0, 0, 0)], 3), []);
  });
});

describe("renderTopWeekdaysSection", () => {
  test("com histórico suficiente, mostra os 3 melhores dias", () => {
    const now = new Date("2026-07-20T12:00:00Z");
    const campaigns = [
      makeCampaign(1, "Clarice News 2605 d01-A (seg)", "2026-06-01T09:00:00Z", { delivered: 1000, uniqueViews: 600 }), // seg
      makeCampaign(2, "Clarice News 2605 d02-A (qui)", "2026-06-04T09:00:00Z", { delivered: 1000, uniqueViews: 200 }), // qui
      makeCampaign(3, "Clarice News 2605 d03-A (sab)", "2026-06-06T09:00:00Z", { delivered: 1000, uniqueViews: 700 }), // sab
      makeCampaign(4, "Clarice News 2605 d04-A (ter)", "2026-06-02T09:00:00Z", { delivered: 1000, uniqueViews: 100 }), // ter
    ];
    const html = renderTopWeekdaysSection(campaigns as unknown as BrevoCampaign[], now);
    assert.match(html, /Melhores dias da semana/);
    assert.match(html, /sugestão mensal/);
    // #3081: mesma nota de mistura fria/quente do renderWeekdaySection (Engajamento).
    assert.match(html, /Agrega audiência fria e quente/);
  });

  test("dados insuficientes (< 2 dias) → string vazia", () => {
    const now = new Date("2026-07-20T12:00:00Z");
    const campaigns = [
      makeCampaign(1, "Clarice News 2605 d01-A (seg)", "2026-06-01T09:00:00Z"),
    ];
    assert.equal(renderTopWeekdaysSection(campaigns as unknown as BrevoCampaign[], now), "");
  });
});

describe("minDetectableRelativeLift (#4559)", () => {
  test("amostra maior → MDE menor (mais poder pra detectar lifts pequenos)", () => {
    const small = minDetectableRelativeLift(20, 200, 15, 200);
    const large = minDetectableRelativeLift(200, 2000, 150, 2000);
    assert.ok(large < small, `amostra 10x maior deveria ter MDE menor (${large} vs ${small})`);
  });

  test("n1 ou n2 = 0 → Infinity (indeterminado)", () => {
    assert.equal(minDetectableRelativeLift(10, 0, 5, 100), Infinity);
    assert.equal(minDetectableRelativeLift(10, 100, 5, 0), Infinity);
  });

  test("taxa pooled degenerada (0 cliques nos 2 braços) → Infinity", () => {
    assert.equal(minDetectableRelativeLift(0, 100, 0, 100), Infinity);
  });
});
