/**
 * #13994: código do painel Clarice que o pipeline também usa saiu de
 * `workers/brevo-dashboard/src/` para `scripts/lib/shared/` (o Worker
 * reexporta). Este teste trava que o Worker e o pipeline usam a MESMA função
 * (referência idêntica), não duas cópias que podem divergir em silêncio — o
 * caso que existia em `weekly-send-plan-audience.ts`, que mantinha uma cópia à
 * mão de `extractPlanCredits` e agora importa de shared/.
 *
 * #14710: o Resumo A/B/C saiu do painel com `clarice-abc-audience.ts`; o que
 * sobrou dele mora em `brevo-campaign-stats.ts` (`classifyClariceAudience`) e
 * `two-proportion-test.ts` (z-test e MDE, usados pelo teste de horário e pelo
 * experimento de CTA).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import * as campaignStats from "../scripts/lib/shared/brevo-campaign-stats.ts";
import * as twoProp from "../scripts/lib/shared/two-proportion-test.ts";
import * as planCredits from "../scripts/lib/shared/brevo-plan-credits.ts";
import * as sectionsCore from "../workers/brevo-dashboard/src/sections-core.ts";
import * as brevoApi from "../workers/brevo-dashboard/src/brevo-api.ts";
import * as workerIndex from "../workers/brevo-dashboard/src/index.ts";

describe("#13994: código compartilhado do painel em scripts/lib/shared", () => {
  it("sections-core e index reexportam classificação e z-test de shared/ (mesma referência)", () => {
    assert.equal(sectionsCore.classifyClariceAudience, campaignStats.classifyClariceAudience);
    assert.equal(workerIndex.classifyClariceAudience, campaignStats.classifyClariceAudience);
    for (const name of ["twoProportionZTest", "minDetectableRelativeLift"] as const) {
      assert.equal(sectionsCore[name], twoProp[name], `sections-core.${name}`);
      assert.equal(workerIndex[name], twoProp[name], `index.${name}`);
    }
    assert.equal(sectionsCore.LOW_POWER_MDE_THRESHOLD, twoProp.LOW_POWER_MDE_THRESHOLD);
    assert.equal(sectionsCore.SIGNIFICANCE_ALPHA, twoProp.SIGNIFICANCE_ALPHA);
  });

  it("brevo-api reexporta extractPlanCredits de shared/ (mesma referência)", () => {
    assert.equal(brevoApi.extractPlanCredits, planCredits.extractPlanCredits);
  });

  it("weekly-send-plan-audience.ts não mantém mais cópia própria de extractPlanCredits", () => {
    const src = readFileSync(new URL("../scripts/weekly-send-plan-audience.ts", import.meta.url), "utf8");
    assert.doesNotMatch(src, /function extractPlanCredits\s*\(/);
    assert.match(src, /from "\.\/lib\/shared\/brevo-plan-credits\.ts"/);
  });

  it("classifyClariceAudience mantém o comportamento depois de sair de clarice-abc-audience.ts (#14710)", () => {
    assert.equal(campaignStats.classifyClariceAudience("cold 2611-12 — A: x"), "cold");
    assert.equal(campaignStats.classifyClariceAudience("Clarice News 2605 d02-B (qui)"), "warm");
    assert.equal(campaignStats.classifyClariceAudience("Clarice 2611 grupo:novos-261204"), "warm");
    assert.equal(campaignStats.classifyClariceAudience("Diar.ia Mensal 2604 — 2026-05-14 19:26"), "warm");
    assert.equal(campaignStats.classifyClariceAudience("qualquer outra"), null);
  });

  it("extractPlanCredits: sendLimit primeiro, null sem plano", () => {
    assert.equal(planCredits.extractPlanCredits({ plan: [{ type: "payg", credits: 5 }, { creditsType: "sendLimit", credits: 40000 }] }), 40000);
    assert.equal(planCredits.extractPlanCredits(null), null);
  });
});
