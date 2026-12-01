/**
 * #13994: o núcleo do brevo-api do Worker `brevo-dashboard` mora em
 * `scripts/lib/shared/brevo-dashboard-api.ts` (com os helpers puros em
 * `brevo-dashboard-cycles.ts` e o resolvedor de seção em
 * `brevo-link-section.ts`), para o Studio (`dashboard-clarice.ts`) não importar
 * `workers/*\/src`. Trava três coisas que o move não pode quebrar:
 *
 *   1. o Worker reexporta as MESMAS funções (mesma referência, então o estado
 *      de módulo — coalescing, observador de cota — continua único);
 *   2. `buildRateLimitFallbackWith` usa o render injetado, com a mesma ordem
 *      posicional de `renderDashboardHtml`;
 *   3. os módulos de shared/ não importam nada de `workers/`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import * as sharedApi from "../scripts/lib/shared/brevo-dashboard-api.ts";
import * as workerApi from "../workers/brevo-dashboard/src/brevo-api.ts";
import * as sharedCycles from "../scripts/lib/shared/brevo-dashboard-cycles.ts";
import * as sectionsCore from "../workers/brevo-dashboard/src/sections-core.ts";
import * as sharedLinkSection from "../scripts/lib/shared/brevo-link-section.ts";
import * as workerLinkSection from "../workers/brevo-dashboard/src/link-section.ts";
import type { DashboardFallbackRenderer } from "../scripts/lib/shared/brevo-dashboard-api.ts";

const ROOT = join(import.meta.dirname, "..");

function makeKv(initial: Record<string, string>) {
  const store = new Map(Object.entries(initial));
  return {
    get: async (key: string, type?: string) => {
      const v = store.get(key);
      if (v == null) return null;
      return type === "json" ? JSON.parse(v) : v;
    },
    put: async (key: string, value: string) => { store.set(key, value); },
    delete: async (key: string) => { store.delete(key); },
    list: async () => ({ keys: [], cursor: "", list_complete: true }),
    getWithMetadata: async () => ({ value: null, metadata: null }),
  };
}

describe("#13994 núcleo do brevo-api em shared/", () => {
  it("o Worker reexporta as mesmas funções do núcleo (estado de módulo único)", () => {
    for (const name of [
      "fetchRecentCampaigns",
      "fetchScheduledCampaigns",
      "fetchPlanCredits",
      "resolvePlanTotal",
      "readKvTabs",
      "coalesceRefresh",
      "setCampaignQuotaStateObserver",
      "buildRateLimitFallbackWith",
      "LASTGOOD_CAMPAIGNS_KEY",
    ] as const) {
      assert.ok(name in sharedApi, `${name} ausente do núcleo shared`);
      assert.equal(
        (workerApi as Record<string, unknown>)[name],
        (sharedApi as Record<string, unknown>)[name],
        `${name} do Worker não é a mesma referência do núcleo`,
      );
    }
    assert.equal(sectionsCore.escHtml, sharedCycles.escHtml);
    assert.equal(sectionsCore.collectMonthlyLinkCycles, sharedCycles.collectMonthlyLinkCycles);
    assert.equal(sectionsCore.calcCumulativeSentInBillingWindow, sharedCycles.calcCumulativeSentInBillingWindow);
    assert.equal(sectionsCore.extractMonthlyCycleCandidate, sharedCycles.extractMonthlyCycleCandidate);
    assert.equal(workerLinkSection.normalizeLinkSectionMap, sharedLinkSection.normalizeLinkSectionMap);
  });

  it("o renderDashboardHtml do Worker cabe no tipo do render injetado", () => {
    const render: DashboardFallbackRenderer = sectionsCore.renderDashboardHtml;
    assert.equal(typeof render, "function");
  });

  it("buildRateLimitFallbackWith renderiza com o render injetado e injeta o banner de rate-limit", async () => {
    const kv = makeKv({
      [sharedApi.LASTGOOD_CAMPAIGNS_KEY]: JSON.stringify({
        campaigns: [{ id: 1, name: "Clarice News 2607-08 d01-A (seg)", status: "sent" }],
        scheduled: [],
        campaignsLimit: 100,
      }),
    });
    const calls: unknown[][] = [];
    const render: DashboardFallbackRenderer = (...args) => {
      calls.push(args);
      return "<html><body><p>painel</p></body></html>";
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const resp = await sharedApi.buildRateLimitFallbackWith(render, { STATS_CACHE: kv } as any, 120, 4321);
    assert.equal(calls.length, 1);
    const [campaigns, scheduled, , , , , , planCredits, dataGeneratedAt, campaignsLimit] = calls[0];
    assert.equal((campaigns as unknown[]).length, 1);
    assert.deepEqual(scheduled, []);
    assert.equal(planCredits, 4321);
    assert.equal(dataGeneratedAt, null);
    assert.equal(campaignsLimit, 100);
    const html = await resp.text();
    assert.match(html, /painel/);
  });

  it("render que lança degrada pro 503 amigável, nunca 500", async () => {
    const kv = makeKv({ [sharedApi.LASTGOOD_CAMPAIGNS_KEY]: JSON.stringify({ campaigns: [], scheduled: [] }) });
    const render: DashboardFallbackRenderer = () => { throw new Error("boom"); };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const resp = await sharedApi.buildRateLimitFallbackWith(render, { STATS_CACHE: kv } as any, 60, 1);
    assert.equal(resp.status, 503);
  });

  it("os módulos movidos para shared/ não importam workers/", () => {
    for (const rel of [
      "scripts/lib/shared/brevo-dashboard-api.ts",
      "scripts/lib/shared/brevo-dashboard-cycles.ts",
      "scripts/lib/shared/brevo-link-section.ts",
      // #13994 (última fatia): render do painel que o Studio importava do Worker.
      "scripts/lib/shared/brevo-dashboard-chart-svg.ts",
      "scripts/lib/shared/brevo-dashboard-diaria-tab.ts",
      "scripts/lib/shared/brevo-dashboard-eia-refresh.ts",
      "scripts/lib/shared/brevo-dashboard-experiment-cta.ts",
      "scripts/lib/shared/brevo-dashboard-render-links.ts",
      "scripts/lib/shared/brevo-dashboard-sections-core.ts",
      "scripts/lib/shared/brevo-dashboard-sections-kv.ts",
      "scripts/lib/shared/brevo-dashboard-staleness.ts",
      "scripts/lib/shared/brevo-dashboard-weekly-plan.ts",
    ]) {
      const src = readFileSync(join(ROOT, rel), "utf8");
      assert.doesNotMatch(src, /from\s+["'][^"']*workers\//, `${rel} importa workers/`);
    }
  });
});
