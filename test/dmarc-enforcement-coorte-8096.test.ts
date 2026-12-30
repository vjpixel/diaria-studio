/**
 * #8096: o motor DMARC deixa a coorte de cadastros automáticos (#16560) fora
 * de bounce/complaint. Fixtures sintéticas no formato de
 * `GET /v4/subscribers?status=all` do Kit v4 (`KitSubscriberSummary`, com
 * `fields.utm_source` preenchido na listagem — medição registrada na
 * docstring de `scripts/lib/kit-subscribers.ts`, 02/09/2026).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildDmarcEnforcementReport, summarizeSubscriberStates } from "../scripts/dmarc-enforcement-engine.ts";
import { BOT_SIGNUP_WINDOW } from "../scripts/lib/kit-inactive-reativacao.ts";
import type { KitSubscriberSummary } from "../scripts/lib/kit-subscribers.ts";

let nextId = 1;
function subs(n: number, state: string, createdAt: string, utmSource: string = BOT_SIGNUP_WINDOW.utmSource): KitSubscriberSummary[] {
  return Array.from({ length: n }, () => {
    const id = nextId++;
    return { id, email_address: `s${id}@example.com`, state, created_at: createdAt, fields: { utm_source: utmSource } };
  });
}

const IN_WINDOW = "2026-12-16T12:00:00Z";
const BEFORE = "2026-11-01T12:00:00Z";
const AFTER = "2026-12-24T12:00:00Z";

describe("summarizeSubscriberStates — coorte #16560 (#8096)", () => {
  it("tira bounced/complained/inactive da coorte do numerador e do denominador, e conta o que saiu", () => {
    const r = summarizeSubscriberStates([
      ...subs(10, "active", BEFORE),
      ...subs(3, "inactive", IN_WINDOW),
      ...subs(2, "bounced", IN_WINDOW),
      ...subs(1, "complained", IN_WINDOW),
    ]);
    assert.deepEqual(r, {
      totalConsidered: 10,
      bouncedCount: 0,
      complainedCount: 0,
      excludedBotSignups: { total: 6, bouncedCount: 2, complainedCount: 1 },
    });
  });

  it("mantém na conta: active da janela, outra origem na janela, sem fields e cadastro fora da janela", () => {
    const noFields = { ...subs(1, "bounced", IN_WINDOW)[0]!, fields: undefined };
    const r = summarizeSubscriberStates([
      ...subs(1, "active", IN_WINDOW),
      ...subs(1, "bounced", IN_WINDOW, "outra-origem"),
      noFields,
      ...subs(1, "bounced", BEFORE),
      ...subs(1, "complained", AFTER),
      ...subs(1, "complained", BOT_SIGNUP_WINDOW.untilIso),
    ]);
    assert.deepEqual(r, {
      totalConsidered: 6,
      bouncedCount: 3,
      complainedCount: 2,
      excludedBotSignups: { total: 0, bouncedCount: 0, complainedCount: 0 },
    });
  });
});

describe("buildDmarcEnforcementReport — coorte #16560 não dispara rollback (#8096)", () => {
  async function run(extra: KitSubscriberSummary[]) {
    return buildDmarcEnforcementReport({
      domain: "news.diar.ia.br",
      now: new Date("2026-12-30T12:00:00Z"),
      resolveTxtFn: (async () => [["v=DMARC1; p=reject"]]) as never,
      listSubscribersFn: async () => [
        ...subs(1000, "active", BEFORE),
        ...subs(16, "bounced", IN_WINDOW),
        ...subs(10, "complained", IN_WINDOW),
        ...extra,
      ],
      listBroadcastsFn: async () => ({
        broadcasts: [{ status: "completed", published_at: BEFORE, created_at: BEFORE, subject: "Edição" }],
      }) as never,
    });
  }

  it("sinal só da coorte => hold, com a exclusão declarada no relatório", async () => {
    const report = await run([]);
    assert.equal(report.decision.recommendation, "hold");
    assert.deepEqual(report.excludedBotSignups, { total: 26, bouncedCount: 16, complainedCount: 10 });
  });

  it("complaint real fora da coorte continua pedindo rollback", async () => {
    const report = await run(subs(5, "complained", AFTER));
    assert.equal(report.decision.recommendation, "consider-rollback");
  });
});
