/**
 * test/clarice-avulsa-report-14339.test.ts (#14339)
 *
 * Resíduo do #14339 depois da PR #14388: atribuição dos resgates do NEWS65
 * por onda (#438 × #439 × box da diária 261130) e o relatório curto da
 * campanha. Cenário real: #438 saiu 27/11 12:00 BRT, #439 28/11 13:00 BRT, a
 * diária 30/11 06:00 BRT, e o cupom venceu 30/11 23:59:59 BRT.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  buildRedemptionWindows,
  fmtBRLCents,
  parseCampaignGlobalStats,
  pct,
  renderAvulsaReportMarkdown,
  sumDeliveryStats,
  tallyRedemptionsByWindow,
  windowFor,
  type AttributionSend,
} from "../scripts/lib/clarice-avulsa-report.ts";
import { avulsasForCoupon, parseDiariaSentAtArg, redemptionsOfCampaignCoupons, reportSessionId, resolveSentAt } from "../scripts/clarice-avulsa-report.ts";
import { COUPON_EXPIRES_AT, type RedemptionRow } from "../scripts/lib/stripe-coupons.ts";
import { isAvulsoSessionId } from "../scripts/lib/reports-registry.ts";

const EXPIRES = COUPON_EXPIRES_AT.DIjHXM5A!;
const SENDS: AttributionSend[] = [
  // fora de ordem de propósito: a função ordena
  { key: "diaria-261130", label: "Diária 261130", sentAt: "2026-11-30T09:00:00.000Z" },
  { key: "438", label: "#438", sentAt: "2026-11-27T15:00:00.000Z" },
  { key: "439", label: "#439", sentAt: "2026-11-28T16:00:00.000Z" },
];

const ep = (iso: string) => Math.floor(Date.parse(iso) / 1000);

function row(iso: string, extra: Partial<RedemptionRow> = {}): RedemptionRow {
  return {
    coupon_code: "NEWS65",
    coupon_id: "DIjHXM5A",
    percent_off: 65,
    duration: "once",
    customer: "cus_x",
    customer_email: "x@example.com",
    subscription: "sub_x",
    status: "active",
    created: ep("2026-01-01T00:00:00Z"), // assinatura antiga: o resgate manda
    redeemed_at: ep(iso),
    plan_amount_cents: 44900,
    currency: "brl",
    interval: "year",
    discount_value_cents: 29185,
    paid_cents: 15715,
    commission_cents: 6286,
    ...extra,
  };
}

describe("#14339 janelas de atribuição do NEWS65", () => {
  const windows = buildRedemptionWindows(SENDS, EXPIRES);

  it("ordena os envios e cobre antes → #438 → #439 → diária → pós-vencimento", () => {
    assert.deepEqual(
      windows.map((w) => w.key),
      ["antes", "438", "439", "diaria-261130", "pos-vencimento"],
    );
    assert.equal(windows[1]!.endEpoch, ep("2026-11-28T16:00:00Z"));
    assert.equal(windows[3]!.endEpoch, ep(EXPIRES));
  });

  it("atribui pela data do RESGATE, não pela da assinatura (#9617)", () => {
    const tally = tallyRedemptionsByWindow(
      [
        row("2026-11-27T20:00:00Z"), // #438
        row("2026-11-28T15:59:59Z"), // ainda #438 (1s antes da #439)
        row("2026-11-28T16:00:00Z"), // #439 (limite inclusivo)
        row("2026-11-30T12:00:00Z"), // diária
        row("2026-12-01T03:00:00Z"), // pós-vencimento
        row("2026-11-20T12:00:00Z"), // antes da campanha
      ],
      windows,
    );
    assert.deepEqual(
      tally.map((t) => [t.key, t.redemptions]),
      [
        ["antes", 1],
        ["438", 2],
        ["439", 1],
        ["diaria-261130", 1],
        ["pos-vencimento", 1],
      ],
    );
    const t438 = tally[1]!;
    assert.equal(t438.projectedFirstPaymentCents, 2 * (44900 - 29185));
    assert.equal(t438.paidCents, 2 * 15715);
    assert.equal(t438.commissionCents, 2 * 6286);
  });

  it("sem redeemed_at (KV legado) cai no created", () => {
    const legacy = row("2026-11-27T20:00:00Z", { redeemed_at: undefined, created: ep("2026-11-29T10:00:00Z") });
    assert.equal(windowFor(windows, ep("2026-11-29T10:00:00Z")).key, "439");
    assert.equal(tallyRedemptionsByWindow([legacy], windows)[2]!.redemptions, 1);
  });

  it("recusa envio depois do vencimento e lista vazia", () => {
    assert.throws(() => buildRedemptionWindows([{ key: "x", label: "x", sentAt: "2026-12-02T00:00:00Z" }], EXPIRES));
    assert.throws(() => buildRedemptionWindows([], EXPIRES));
  });
});

describe("#14339 entrega por campanha", () => {
  it("globalStats ausente ou zerado é 'não medido', nunca zero real (#7385)", () => {
    assert.equal(parseCampaignGlobalStats(438, "#438", null, undefined).measured, false);
    assert.equal(parseCampaignGlobalStats(438, "#438", null, { sent: 0, delivered: 0 }).measured, false);
    const s = parseCampaignGlobalStats(438, "#438", null, {
      sent: 60000,
      delivered: 59000,
      uniqueViews: 12000,
      uniqueClicks: 900,
      hardBounces: 300,
      softBounces: 200,
      unsubscriptions: 150,
      complaints: 12,
    });
    assert.equal(s.measured, true);
    assert.equal(s.uniqueOpens, 12000);
  });

  it("total soma só as medidas", () => {
    const a = parseCampaignGlobalStats(438, "#438", null, { sent: 10, delivered: 8, uniqueViews: 4 });
    const b = parseCampaignGlobalStats(439, "#439", null, undefined);
    const t = sumDeliveryStats([a, b]);
    assert.equal(t.delivered, 8);
    assert.equal(t.uniqueOpens, 4);
  });

  it("taxas sobre entregues; denominador zero vira n/d", () => {
    assert.equal(pct(1, 4), 25);
    assert.equal(pct(1, 0), null);
  });
});

describe("#14339 markdown do relatório", () => {
  const windows = buildRedemptionWindows(SENDS, EXPIRES);
  const md = renderAvulsaReportMarkdown({
    title: "Clarice avulsa NEWS65: entrega e resgates",
    generatedAt: "2026-12-01T12:00:00.000Z",
    coupon: "NEWS65",
    couponId: "DIjHXM5A",
    couponExpiresAt: EXPIRES,
    comparisonCoupon: "BLACKFRIDAY60",
    campaigns: [
      parseCampaignGlobalStats(438, "#438", null, { sent: 1000, delivered: 980, uniqueViews: 196, uniqueClicks: 20 }),
      parseCampaignGlobalStats(439, "#439", null, undefined),
    ],
    windows,
    couponTally: tallyRedemptionsByWindow([row("2026-11-27T20:00:00Z")], windows),
    comparisonTally: tallyRedemptionsByWindow([], windows),
    assumptions: ["horário da diária assumido"],
  });

  it("traz entrega sobre entregues, a campanha não medida e o total", () => {
    assert.match(md, /\| #438 \| 980 \| 196 \(20,00%\) \| 20 \(2,04%\)/);
    assert.match(md, /\| #439 \| não medido \|/);
    assert.match(md, /1 campanha\(s\) sem `globalStats` medido/);
  });

  it("traz a tabela de janelas com a comparação e a ressalva de atribuição", () => {
    assert.match(md, /BLACKFRIDAY60 \(comparação\)/);
    assert.match(md, /\| #438 \| 27\/11 12:00 \| 28\/11 13:00 \| 1 \|/);
    assert.match(md, /não causal/);
    assert.match(md, /## Premissas/);
  });

  it("nunca vaza e-mail de cliente", () => {
    assert.doesNotMatch(md, /@example\.com/);
  });

  it("razão resgates/cliques conta só as janelas das campanhas Brevo medidas (sem a diária)", () => {
    const md2 = renderAvulsaReportMarkdown({
      title: "t",
      generatedAt: "2026-12-01T12:00:00.000Z",
      coupon: "NEWS65",
      couponId: "DIjHXM5A",
      couponExpiresAt: EXPIRES,
      comparisonCoupon: null,
      campaigns: [
        parseCampaignGlobalStats(438, "#438", null, { sent: 1000, delivered: 980, uniqueClicks: 20 }),
        parseCampaignGlobalStats(439, "#439", null, undefined),
      ],
      windows,
      couponTally: tallyRedemptionsByWindow(
        [
          row("2026-11-27T20:00:00Z"), // janela #438 (medida): conta
          row("2026-11-29T20:00:00Z"), // janela #439 (não medida): fora
          row("2026-11-30T12:00:00Z"), // janela da diária: fora
          row("2026-11-30T13:00:00Z"), // janela da diária: fora
        ],
        windows,
      ),
      comparisonTally: null,
      assumptions: [],
    });
    assert.match(md2, /nas janelas das campanhas Brevo sobre cliques únicos delas: 1 \/ 20 \(5,00%\)/);
  });

  it("formata BRL", () => {
    assert.equal(fmtBRLCents(15715), "R$ 157,15");
    assert.equal(fmtBRLCents(123456789), "R$ 1.234.567,89");
  });
});

describe("#14339 CLI do relatório", () => {
  it("NEWS65 reúne #438 e #439 do registro", () => {
    assert.deepEqual(
      avulsasForCoupon("news65").map((a) => a.id),
      [438, 439],
    );
  });

  it("sentDate da Brevo vence; sem ele, 00:00 BRT da data do registro", () => {
    assert.deepEqual(resolveSentAt("2026-11-27T12:00:00.000-03:00", "2026-11-27"), {
      iso: "2026-11-27T15:00:00.000Z",
      fromBrevo: true,
    });
    assert.deepEqual(resolveSentAt(undefined, "2026-11-27"), { iso: "2026-11-27T03:00:00.000Z", fromBrevo: false });
  });

  it("--diaria-sent-at inválido vira erro que nomeia a flag, nunca RangeError cru", () => {
    assert.deepEqual(parseDiariaSentAtArg(undefined), { iso: null });
    assert.deepEqual(parseDiariaSentAtArg("2026-11-30T06:00:00-03:00"), { iso: "2026-11-30T09:00:00.000Z" });
    const bad = parseDiariaSentAtArg("30/11 06h");
    assert.ok("error" in bad);
    assert.match(bad.error, /--diaria-sent-at/);
  });

  it("id do relatório é um sessionId avulso válido (#14069)", () => {
    const id = reportSessionId(new Date("2026-12-01T12:00:00Z"), "NEWS65");
    assert.equal(id, "261201-clarice-avulsa-news65");
    assert.equal(isAvulsoSessionId(id), true);
  });
});

describe("#17342 campanha da Black Friday separada do NEWS65 novo", () => {
  it("só contam os resgates do coupon da campanha, mesmo com o código igual", () => {
    const rows = [
      row("2026-11-27T20:00:00Z", { subscription: "sub_bf" }),
      row("2026-12-28T12:00:00Z", { subscription: "sub_novo", coupon_id: "gLQP5UPj" }),
    ];
    const kept = redemptionsOfCampaignCoupons(rows, avulsasForCoupon("NEWS65"));
    assert.deepEqual(kept.map((r) => r.subscription), ["sub_bf"]);
    const tally = tallyRedemptionsByWindow(kept, buildRedemptionWindows(SENDS, EXPIRES));
    assert.equal(tally.at(-1)!.redemptions, 0, "o resgate novo não vira pós-vencimento da campanha");
  });
});
