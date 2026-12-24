/**
 * test/evaluate-brevo-diaria-opt-out-16421.test.ts (#16421)
 *
 * Regressão: descadastro feito pela pessoa (`userUnsubscription`) ou
 * reclamação de spam na Brevo nunca pode criar, ativar ou confirmar o contato
 * no Kit, mesmo com a Beehiiv (arquivo, pode estar velha) em `active`.
 * Bloqueio administrativo e bounce seguem a proteção da #4630.
 *
 * Formato de `statistics` (`unsubscriptions.userUnsubscription`, `complaints`):
 * https://developers.brevo.com/reference/get-contact-info
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runEvaluation } from "../scripts/evaluate-brevo-diaria.ts";
import { findContact, type BrevoDiariaContact } from "../scripts/lib/brevo-diaria-store.ts";

function jsonRes(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function contact(email: string, overrides: Partial<BrevoDiariaContact> = {}): BrevoDiariaContact {
  return {
    email,
    beehiiv_subscription_id: `sub_${email}`,
    status: "in_brevo",
    opens_count: 0,
    sends_count: 0,
    last_open_rate: null,
    added_at: "2026-07-01T00:00:00.000Z",
    last_evaluated_at: null,
    ...overrides,
  };
}

const EVENT = { eventTime: "2026-08-01T00:00:00.000Z", campaignId: 1 };
const UNSUB = { unsubscriptions: { userUnsubscription: [EVENT] } };
const COMPLAINT = { complaints: [EVENT] };
const ADMIN = { unsubscriptions: { adminUnsubscription: [EVENT] } };
const BOUNCE = { hardBounces: [EVENT] };

interface Calls {
  kitWrites: string[];
  beehiivPuts: number;
  unlinked: number;
}

/** Kit: contato ausente. Toda escrita no Kit é registrada e criaria `active`. */
async function run(opts: {
  statistics: Record<string, unknown>;
  blacklisted?: boolean;
  subscriptionId?: string;
  push?: boolean;
}) {
  const calls: Calls = { kitWrites: [], beehiivPuts: 0, unlinked: 0 };
  let beehiivStatus = "active";
  const orig = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    const method = init?.method ?? "GET";
    if (u.includes("api.kit.com")) {
      if (method !== "GET") {
        calls.kitWrites.push(`${method} ${u}`);
        return jsonRes(200, { subscriber: { id: 900, email_address: "x", state: "active", created_at: "x" } });
      }
      if (u.includes("email_address=")) return jsonRes(200, { subscribers: [], pagination: { has_next_page: false } });
      return jsonRes(200, { subscriber: { id: 900, email_address: "x", state: "active", created_at: "x" } });
    }
    if (u.includes("api.beehiiv.com")) {
      if (method !== "GET") {
        calls.beehiivPuts++;
        beehiivStatus = "inactive";
        return jsonRes(200, { data: { status: beehiivStatus } });
      }
      return jsonRes(200, { data: { status: beehiivStatus } });
    }
    if (method === "PUT") {
      calls.unlinked++;
      return jsonRes(200, {});
    }
    if (u.includes("/contacts/")) {
      return jsonRes(200, { emailBlacklisted: opts.blacklisted ?? true, statistics: opts.statistics });
    }
    throw new Error(`fetch inesperado: ${method} ${u}`);
  }) as typeof fetch;

  try {
    const contacts = [
      contact("pessoa@example.com", opts.subscriptionId ? { beehiiv_subscription_id: opts.subscriptionId } : {}),
    ];
    const result = await runEvaluation({
      apoiadores: "sem-protecao",
      contacts,
      store: { contacts },
      push: opts.push ?? true,
      publicationId: "pub_1",
      beehiivApiKey: "bkey",
      brevoApiKey: "brkey",
      listId: 7,
      log: () => {},
      kitApiKey: "kkey",
      readKitActivations: async () => [],
      readKitCancellations: async () => [],
    });
    return { result, calls, saved: findContact(result.store, "pessoa@example.com")! };
  } finally {
    globalThis.fetch = orig;
  }
}

describe("pedido de saída nunca escreve no Kit (#16421)", () => {
  for (const blacklisted of [true, false]) {
    it(`userUnsubscription + Beehiiv active, ausente no Kit (emailBlacklisted=${blacklisted}) → saída registrada`, async () => {
      const { result, calls, saved } = await run({ statistics: UNSUB, blacklisted });
      assert.deepEqual(calls.kitWrites, []);
      assert.equal(result.selfConfirmed, 0);
      assert.equal(result.unsubscribedNative, 1);
      assert.equal(saved.status, "unsubscribed");
      assert.equal(calls.unlinked, 1);
    });

    it(`reclamação de spam + Beehiiv active, ausente no Kit (emailBlacklisted=${blacklisted}) → saída registrada`, async () => {
      const { result, calls, saved } = await run({ statistics: COMPLAINT, blacklisted });
      assert.deepEqual(calls.kitWrites, []);
      assert.equal(result.selfConfirmed, 0);
      assert.equal(result.complainedNative, 1);
      assert.equal(saved.status, "bounced");
      assert.equal(saved.resolution_reason, "native_complaint");
      assert.equal(calls.unlinked, 1);
    });
  }

  for (const [nome, statistics, reason] of [
    ["userUnsubscription", UNSUB, "native_unsubscribe_kit_origin"],
    ["reclamação", COMPLAINT, "native_complaint"],
  ] as const) {
    it(`origem kit: ${nome} com contato active no Kit → saída, nunca self-confirm`, async () => {
      const { result, calls, saved } = await run({ statistics, subscriptionId: "kit:900" });
      assert.deepEqual(calls.kitWrites, []);
      assert.equal(calls.beehiivPuts, 0);
      assert.equal(result.selfConfirmed, 0);
      assert.equal(saved.resolution_reason, reason);
    });
  }

  it("dry-run: conta a saída sem nenhuma escrita", async () => {
    const { result, calls, saved } = await run({ statistics: UNSUB, push: false });
    assert.equal(result.unsubscribedNative, 1);
    assert.deepEqual(calls, { kitWrites: [], beehiivPuts: 0, unlinked: 0 });
    assert.equal(saved.status, "in_brevo");
  });

  it("kit-sem-abertura: saída anterior à movimentação, sem confirmação posterior, sai nas duas bases (#16442)", async () => {
    const { result, calls, saved } = await run({
      statistics: { unsubscriptions: { userUnsubscription: [{ eventTime: "2000-01-01T00:00:00Z" }] } },
      blacklisted: false,
      subscriptionId: "kit-sem-abertura:900",
    });
    assert.equal(result.kitSemAberturaPreexistingBlacklist, 0);
    assert.ok(calls.kitWrites.some((w) => w.includes("/900/unsubscribe")));
    assert.equal(result.failed, 1);
    assert.equal(calls.unlinked, 0);
    assert.equal(saved.status, "in_brevo"); // o mock do Kit segue active: saída não confirmada, retenta
  });

  for (const [nome, statistics] of [
    ["bloqueio administrativo", ADMIN],
    ["hard bounce", BOUNCE],
  ] as const) {
    it(`${nome} com Beehiiv active segue como antes (#4630): cria no Kit e confirma`, async () => {
      const { result, calls, saved } = await run({ statistics });
      assert.equal(result.selfConfirmed, 1);
      assert.equal(calls.kitWrites.length, 1);
      assert.equal(calls.beehiivPuts, 0);
      assert.equal(saved.resolution_reason, "self_confirmed_beehiiv");
    });
  }
});
