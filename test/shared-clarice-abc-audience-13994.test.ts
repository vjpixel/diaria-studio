/**
 * #13994: o Resumo A/B/C por audiência (`aggregateAbcByAudience`,
 * `classifyClariceAudience`, `parseAbcAudienceCampaign`, z-test e MDE) saiu de
 * `workers/brevo-dashboard/src/sections-core.ts` e `extractPlanCredits` saiu de
 * `workers/brevo-dashboard/src/brevo-api.ts`, ambos para `scripts/lib/shared/`,
 * para `clarice-plan-wave.ts`, `clarice-schedule-ramp.ts` e
 * `lib/clarice-wave-plan.ts` pararem de importar `workers/*\/src`. O Worker
 * reexporta. Este teste trava que o Worker e o pipeline usam a MESMA função
 * (referência idêntica), não duas cópias que podem divergir em silêncio — o
 * caso que existia em `weekly-send-plan-audience.ts`, que mantinha uma cópia à
 * mão de `extractPlanCredits` e agora importa de shared/.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import * as abc from "../scripts/lib/shared/clarice-abc-audience.ts";
import * as planCredits from "../scripts/lib/shared/brevo-plan-credits.ts";
import * as sectionsCore from "../workers/brevo-dashboard/src/sections-core.ts";
import * as brevoApi from "../workers/brevo-dashboard/src/brevo-api.ts";
import * as workerIndex from "../workers/brevo-dashboard/src/index.ts";
import type { BrevoCampaign } from "../scripts/lib/shared/brevo-dashboard-types.ts";

describe("#13994: Resumo A/B/C e créditos do plano em scripts/lib/shared", () => {
  it("sections-core e index reexportam o Resumo A/B/C de shared/ (mesma referência)", () => {
    for (const name of [
      "aggregateAbcByAudience",
      "classifyClariceAudience",
      "parseAbcAudienceCampaign",
      "twoProportionZTest",
      "minDetectableRelativeLift",
      "expectedCellFromCampaignName",
    ] as const) {
      assert.equal(sectionsCore[name], abc[name], `sections-core.${name}`);
      assert.equal(workerIndex[name], abc[name], `index.${name}`);
    }
    assert.equal(sectionsCore.LOW_POWER_MDE_THRESHOLD, abc.LOW_POWER_MDE_THRESHOLD);
    assert.equal(sectionsCore.SIGNIFICANCE_ALPHA, abc.SIGNIFICANCE_ALPHA);
  });

  it("brevo-api reexporta extractPlanCredits de shared/ (mesma referência)", () => {
    assert.equal(brevoApi.extractPlanCredits, planCredits.extractPlanCredits);
  });

  it("weekly-send-plan-audience.ts não mantém mais cópia própria de extractPlanCredits", () => {
    const src = readFileSync(new URL("../scripts/weekly-send-plan-audience.ts", import.meta.url), "utf8");
    assert.doesNotMatch(src, /function extractPlanCredits\s*\(/);
    assert.match(src, /from "\.\/lib\/shared\/brevo-plan-credits\.ts"/);
  });

  it("aggregateAbcByAudience mantém o comportamento (líder por clique, fria/quente separadas)", () => {
    const mk = (name: string, delivered: number, clicks: number, when: string): BrevoCampaign =>
      ({
        id: Math.floor(Math.random() * 1e9),
        name,
        status: "sent",
        sentDate: when,
        statistics: {
          globalStats: { sent: delivered, delivered, uniqueViews: delivered / 2, uniqueClicks: clicks, unsubscriptions: 0, hardBounces: 0, softBounces: 0, complaints: 0 },
          campaignStats: [{ sent: delivered, delivered, uniqueViews: delivered / 2, uniqueClicks: clicks, unsubscriptions: 0, hardBounces: 0, softBounces: 0, complaints: 0 }],
        },
      }) as unknown as BrevoCampaign;
    const when = "2026-11-03T13:00:00Z";
    const campaigns = [
      mk("cold 2611-12 — A: assunto", 1000, 10, when),
      mk("cold 2611-12 — B: assunto", 1000, 40, when),
      mk("cold 2611-12 — C: assunto", 1000, 12, when),
    ];
    const r = abc.aggregateAbcByAudience(campaigns, "2611-12");
    assert.equal(r.cold.leaderClickRate, "B");
    assert.equal(r.aggregate.leaderClickRate, "B");
    assert.equal(r.warm.cells.every((c) => c.campaignCount === 0), true, "nada quente neste ciclo");
    assert.equal(abc.classifyClariceAudience("cold 2611-12 — A: x"), "cold");
    assert.equal(abc.classifyClariceAudience("qualquer outra"), null);
  });

  it("extractPlanCredits: sendLimit primeiro, null sem plano", () => {
    assert.equal(planCredits.extractPlanCredits({ plan: [{ type: "payg", credits: 5 }, { creditsType: "sendLimit", credits: 40000 }] }), 40000);
    assert.equal(planCredits.extractPlanCredits(null), null);
  });
});
