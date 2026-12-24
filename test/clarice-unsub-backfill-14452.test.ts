import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  openClariceDb,
  makeBrevoUpsert,
  recomputeDerived,
} from "../scripts/lib/clarice-db.ts";
import { parseBrevoContact } from "../scripts/lib/brevo-stats.ts";

const EMPTY_LISTS = { userUnsubscription: [], adminUnsubscription: [] };

/** Contato Brevo como o GET individual devolve, com `unsubscriptions` no formato objeto. */
function brevoContact(email: string, extra: Record<string, unknown> = {}, unsubscriptions: unknown = EMPTY_LISTS) {
  return {
    email,
    emailBlacklisted: false,
    listIds: [3],
    modifiedAt: "2026-11-20T00:00:00.000Z",
    statistics: { unsubscriptions, messagesSent: [{ campaignId: 1, eventTime: "2026-11-01T00:00:00Z" }] },
    ...extra,
  };
}

/** Store com 1 contato pagante (elegível por cohort) gravado com o `unsubscribed=1` espúrio do bug. */
function storeWithBuggedRow(email: string) {
  const db = openClariceDb(":memory:");
  db.prepare("INSERT INTO clarice_users (email, cohort, tier) VALUES (?, 'assinantes-ativos', 1)").run(email);
  const upsert = makeBrevoUpsert(db);
  // o que o parse antigo gravava: as duas listas vazias contadas como 2 eventos
  upsert({ ...parseBrevoContact(brevoContact(email)), unsubscribed: 1 });
  recomputeDerived(db);
  return db;
}

function row(db: ReturnType<typeof openClariceDb>, email: string) {
  return db
    .prepare("SELECT unsubscribed, email_blacklisted, send_eligible, ineligible_reason FROM clarice_users WHERE email = ?")
    .get(email) as { unsubscribed: number; email_blacklisted: number; send_eligible: number; ineligible_reason: string | null };
}

describe("#14452 persistência: o parse corrigido sozinho não limpa o 1 antigo", () => {
  it("re-sync com as listas vazias mantém unsubscribed=1 (MAX no upsert)", () => {
    const db = storeWithBuggedRow("a@x.com");
    assert.equal(parseBrevoContact(brevoContact("a@x.com")).unsubscribed, 0);
    makeBrevoUpsert(db)(parseBrevoContact(brevoContact("a@x.com")));
    recomputeDerived(db);
    assert.equal(row(db, "a@x.com").unsubscribed, 1);
    assert.equal(row(db, "a@x.com").send_eligible, 0);
  });
});
