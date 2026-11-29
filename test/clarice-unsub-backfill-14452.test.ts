import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  openClariceDb,
  makeBrevoUpsert,
  markSuppressedNow,
  recomputeDerived,
  recordForgetRequest,
} from "../scripts/lib/clarice-db.ts";
import { parseBrevoContact } from "../scripts/lib/brevo-stats.ts";
import {
  listUnsubBackfillCandidates,
  decideUnsubRepair,
  runUnsubBackfill,
  type BrevoContactResponse,
} from "../scripts/lib/clarice-unsub-backfill.ts";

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

describe("#14452 decideUnsubRepair", () => {
  const ok = (body: unknown): BrevoContactResponse => ({ status: 200, body });

  it("listas vazias, sem blacklist nem listUnsubscribed: clear", () => {
    assert.equal(decideUnsubRepair("a@x.com", ok(brevoContact("a@x.com"))), "clear");
  });
  it("evento real de unsubscription: mantém", () => {
    const c = brevoContact("a@x.com", {}, { userUnsubscription: [{ campaignId: 9, eventTime: "2026-10-01T00:00:00Z" }], adminUnsubscription: [] });
    assert.equal(decideUnsubRepair("a@x.com", ok(c)), "keep-real-signal");
  });
  it("listUnsubscribed não-vazio: mantém", () => {
    assert.equal(decideUnsubRepair("a@x.com", ok(brevoContact("a@x.com", { listUnsubscribed: [3] }))), "keep-real-signal");
  });
  it("blacklist na Brevo: mantém", () => {
    assert.equal(decideUnsubRepair("a@x.com", ok(brevoContact("a@x.com", { emailBlacklisted: true }))), "keep-real-signal");
  });
  it("404 (corpo vazio, que o parse leria como tudo-zero): mantém", () => {
    assert.equal(decideUnsubRepair("a@x.com", { status: 404, body: {} }), "keep-not-found");
  });
  it("resposta de outro e-mail: mantém", () => {
    assert.equal(decideUnsubRepair("a@x.com", ok(brevoContact("b@x.com"))), "keep-email-mismatch");
  });
});

describe("#14452 listUnsubBackfillCandidates", () => {
  it("pega só unsubscribed=1 sem blacklist; exclui supressão explícita e lista de esquecimento", () => {
    const db = storeWithBuggedRow("bug@x.com");
    markSuppressedNow(db, "reply@x.com"); // liga blacklist junto: não é candidato
    db.prepare("INSERT INTO clarice_users (email, unsubscribed) VALUES ('forgot@x.com', 1)").run();
    recordForgetRequest(db, { email: "forgot@x.com", requestedAt: "2026-11-01T00:00:00Z" });
    db.prepare("INSERT INTO clarice_users (email) VALUES ('clean@x.com')").run();
    assert.deepEqual(listUnsubBackfillCandidates(db), ["bug@x.com"]);
  });
});

describe("#14452 runUnsubBackfill", () => {
  function fixture() {
    const db = storeWithBuggedRow("bug@x.com");
    const upsert = makeBrevoUpsert(db);
    db.prepare("INSERT INTO clarice_users (email, cohort, tier) VALUES ('real@x.com', 'assinantes-ativos', 1)").run();
    upsert(parseBrevoContact(brevoContact("real@x.com", { listUnsubscribed: [3] })));
    db.prepare("INSERT INTO clarice_users (email, cohort, tier) VALUES ('gone@x.com', 'assinantes-ativos', 1)").run();
    upsert({ ...parseBrevoContact(brevoContact("gone@x.com")), unsubscribed: 1 });
    db.prepare("INSERT INTO clarice_users (email, cohort, tier) VALUES ('err@x.com', 'assinantes-ativos', 1)").run();
    upsert({ ...parseBrevoContact(brevoContact("err@x.com")), unsubscribed: 1 });
    recomputeDerived(db);
    const brevo: Record<string, BrevoContactResponse> = {
      "bug@x.com": { status: 200, body: brevoContact("bug@x.com") },
      "real@x.com": { status: 200, body: brevoContact("real@x.com", { listUnsubscribed: [3] }) },
      "gone@x.com": { status: 404, body: {} },
    };
    const fetchContact = async (email: string) => {
      if (email === "err@x.com") throw new Error("HTTP 500");
      return brevo[email];
    };
    return { db, fetchContact };
  }

  it("sem fetchContact só mede o store", async () => {
    const { db } = fixture();
    const r = await runUnsubBackfill({ db });
    assert.equal(r.mode, "measure");
    assert.equal(r.candidates, 4);
    assert.equal(r.candidates_ineligible, 4);
    assert.equal(r.checked, 0);
    assert.equal(row(db, "bug@x.com").unsubscribed, 1);
  });

  it("--check conta e não grava", async () => {
    const { db, fetchContact } = fixture();
    const r = await runUnsubBackfill({ db, fetchContact });
    assert.equal(r.mode, "check");
    assert.deepEqual(
      [r.checked, r.clear, r.keep_real_signal, r.keep_not_found, r.errors, r.cleared],
      [3, 1, 1, 1, 1, 0],
    );
    assert.equal(row(db, "bug@x.com").unsubscribed, 1);
  });

  it("--apply zera só o espúrio, recalcula a elegibilidade e é idempotente", async () => {
    const { db, fetchContact } = fixture();
    const r = await runUnsubBackfill({ db, fetchContact, apply: true });
    assert.equal(r.cleared, 1);
    assert.notEqual(r.derived_recomputed, null);
    assert.deepEqual({ ...row(db, "bug@x.com") }, { unsubscribed: 0, email_blacklisted: 0, send_eligible: 1, ineligible_reason: null });
    assert.equal(row(db, "real@x.com").unsubscribed, 1);
    assert.equal(row(db, "gone@x.com").unsubscribed, 1);
    assert.equal(row(db, "err@x.com").unsubscribed, 1);
    // re-sync depois do reparo com a mesma resposta não volta a suprimir
    makeBrevoUpsert(db)(parseBrevoContact(brevoContact("bug@x.com")));
    recomputeDerived(db);
    assert.equal(row(db, "bug@x.com").send_eligible, 1);
    const again = await runUnsubBackfill({ db, fetchContact, apply: true });
    assert.equal(again.candidates, 3);
    assert.equal(again.cleared, 0);
  });

  it("erro fatal aborta o lote sem contar como erro", async () => {
    const { db } = fixture();
    const r = await runUnsubBackfill({
      db,
      apply: true,
      concurrency: 1,
      fetchContact: async () => {
        throw new Error("rate limit");
      },
      isFatal: () => true,
    });
    assert.equal(r.aborted, "rate limit");
    assert.equal(r.errors, 0);
    assert.equal(r.cleared, 0);
  });
});
