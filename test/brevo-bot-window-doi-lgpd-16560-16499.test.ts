/**
 * #16560: cadastros automáticos já na fila Brevo saem de todo envio de
 * reativação. #16499: o reenvio de DOI consulta o registro de exclusão (LGPD).
 * Sem rede: `fetch` é substituído; todos os endereços são sintéticos.
 * Forma do assinante do Kit (`id`, `state`, `created_at`, `fields`): resposta real
 * de `GET /v4/subscribers` medida no #7174 (docstring de `lib/kit-subscribers.ts`).
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { botStopExitCode, runEvaluation, stopBotWindowSends } from "../scripts/evaluate-brevo-diaria.ts";
import { selectBotWindowQueueExits } from "../scripts/lib/kit-inactive-reativacao.ts";
import { findContact, type BrevoDiariaContact } from "../scripts/lib/brevo-diaria-store.ts";
import type { KitSubscriberSummary } from "../scripts/lib/kit-subscribers.ts";
import type { ForgetGuard } from "../scripts/lib/lgpd-forget-ledger.ts";

function contact(email: string, origin: string, status: BrevoDiariaContact["status"] = "in_brevo"): BrevoDiariaContact {
  return {
    email,
    beehiiv_subscription_id: origin,
    status,
    opens_count: 0,
    sends_count: 0,
    last_open_rate: null,
    added_at: "2026-12-15T00:00:00.000Z",
    last_evaluated_at: null,
  };
}

function sub(id: number, over: Partial<KitSubscriberSummary> = {}): KitSubscriberSummary {
  return {
    id,
    email_address: `s${id}@example.com`,
    state: "inactive",
    created_at: "2026-12-16T12:00:00Z",
    fields: { utm_source: "diaria-apex" },
    ...over,
  };
}

const SUBS = [
  sub(1),
  sub(2, { state: "active" }),
  sub(3, { created_at: "2026-12-24T12:00:00Z" }),
  sub(4, { fields: { utm_source: "whatsapp" } }),
  sub(5, { state: "complained" }),
  sub(6),
];
const CONTACTS = [
  ...[1, 2, 3, 4, 5].map((id) => contact(`s${id}@example.com`, `kit:${id}`)),
  contact("s6@example.com", "kit:6", "unsubscribed"),
  contact("b@example.com", "sub_beehiiv"),
];

describe("selectBotWindowQueueExits (#16560)", () => {
  it("só quem está in_brevo, é da janela e nunca confirmou", () => {
    assert.deepEqual(
      selectBotWindowQueueExits(CONTACTS, SUBS).map((c) => c.email),
      ["s1@example.com", "s5@example.com"],
    );
  });
});

describe("stopBotWindowSends (#16560)", () => {
  const run = (over: Partial<Parameters<typeof stopBotWindowSends>[0]> = {}) => {
    const unlinked: string[] = [];
    const p = stopBotWindowSends({
      store: { contacts: CONTACTS },
      push: true,
      listKitSubscribers: async () => SUBS,
      unlink: async (e) => void unlinked.push(e),
      verifyUnlinked: async () => true,
      log: () => {},
      ...over,
    });
    return p.then((r) => ({ ...r, unlinked }));
  };

  it("push: desvincula e grava suppressed/bot_window_signup só na coorte", async () => {
    const r = await run();
    assert.deepEqual(r.unlinked, ["s1@example.com", "s5@example.com"]);
    assert.equal(r.stopped, 2);
    assert.equal(findContact(r.store, "s1@example.com")!.status, "suppressed");
    assert.equal(findContact(r.store, "s1@example.com")!.resolution_reason, "bot_window_signup");
    for (const e of ["s2@example.com", "s3@example.com", "s4@example.com", "b@example.com"]) {
      assert.equal(findContact(r.store, e)!.status, "in_brevo", e);
    }
  });

  it("releitura não confirma: fica in_brevo, conta falha e segue fora da avaliação", async () => {
    const r = await run({ verifyUnlinked: async () => false });
    assert.equal(r.failed, 2);
    assert.deepEqual(
      r.failedContacts.map((f) => f.email),
      ["s1@example.com", "s5@example.com"],
    );
    assert.equal(findContact(r.store, "s1@example.com")!.status, "in_brevo");
    assert.ok(r.excluded.has("s1@example.com"));
  });

  it("PUT que lança em quem já saiu: a releitura resolve", async () => {
    const r = await run({
      unlink: async () => {
        throw new Error("400");
      },
    });
    assert.equal(r.stopped, 2);
    assert.equal(r.failed, 0);
  });

  it("dry-run não muta nada", async () => {
    const r = await run({ push: false });
    assert.deepEqual(r.unlinked, []);
    assert.equal(r.excluded.size, 2);
    assert.equal(findContact(r.store, "s1@example.com")!.status, "in_brevo");
  });

  it("listagem do Kit indisponível conta 1 falha e não mexe na fila", async () => {
    const r = await run({
      listKitSubscribers: async () => {
        throw new Error("503");
      },
    });
    assert.equal(r.failed, 1);
    assert.equal(r.stopped, 0);
  });

  const down = async (): Promise<KitSubscriberSummary[]> => {
    throw new Error("503");
  };

  it("listagem falha antes de qualquer retirada: segura a campanha (exit 1)", async () => {
    const r = await run({ listKitSubscribers: down });
    assert.equal(r.blockDispatch, true);
    assert.equal(botStopExitCode(r.blockDispatch, 3, () => {}), 1);
  });

  it("listagem falha depois de uma retirada feita: não segura", async () => {
    const first = await run();
    const r = await run({ store: first.store, listKitSubscribers: down });
    assert.equal(r.failed, 1);
    assert.equal(r.blockDispatch, false);
    assert.equal(botStopExitCode(r.blockDispatch, 3, () => {}), 3);
  });

  it("não segura em dry-run nem com fila Kit anterior à janela", async () => {
    assert.equal((await run({ push: false, listKitSubscribers: down })).blockDispatch, false);
    const old = { ...contact("s1@example.com", "kit:1"), added_at: "2026-12-01T00:00:00.000Z" };
    assert.equal((await run({ store: { contacts: [old] }, listKitSubscribers: down })).blockDispatch, false);
  });

  it("sem origem kit na fila não consulta o Kit", async () => {
    const r = await run({
      store: { contacts: [contact("b@example.com", "sub_beehiiv")] },
      listKitSubscribers: async () => assert.fail("não devia listar"),
    });
    assert.equal(r.failed, 0);
  });
});

describe("reenvio de DOI (#16499, #16560)", () => {
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  async function evaluate(forgetGuard: () => ForgetGuard, kit: Partial<KitSubscriberSummary> = {}) {
    const formPosts: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/forms/") && init?.method === "POST") {
        formPosts.push(u);
        return json(201, { subscriber: { id: 77 } });
      }
      if (u.includes("api.kit.com/v4/subscribers") && u.includes("email_address=")) {
        return json(200, {
          subscribers: [
            { id: 77, email_address: "a@example.com", state: "inactive", created_at: "2026-09-01T00:00:00Z", ...kit },
          ],
        });
      }
      const ids = [1, 2, 3].map((campaignId) => ({ campaignId }));
      return json(200, { statistics: { messagesSent: ids, opened: ids } });
    }) as typeof fetch;
    try {
      const contacts = [contact("a@example.com", "sub_a")];
      const result = await runEvaluation({
        apoiadores: "sem-protecao",
        contacts,
        store: { contacts },
        push: true,
        publicationId: "pub_1",
        beehiivApiKey: "bkey",
        brevoApiKey: "brkey",
        listId: 7,
        log: () => {},
        kitApiKey: "kkey",
        kitDoiFormId: "9897918",
        forgetGuard,
      });
      return { result, formPosts };
    } finally {
      globalThis.fetch = original;
    }
  }

  const guard = (forgotten: boolean) => () => ({ size: 1, isForgotten: () => forgotten, tokenFor: () => "lgpd:x" });

  it("controle: fora do registro, reenvia", async () => {
    const { formPosts, result } = await evaluate(guard(false));
    assert.equal(formPosts.length, 1);
    assert.equal(result.doiResent, 1);
  });

  it("quem pediu exclusão não recebe e não conta falha", async () => {
    const { formPosts, result } = await evaluate(guard(true));
    assert.deepEqual(formPosts, []);
    assert.equal(result.failed, 0);
    assert.equal(result.doiResent, 0);
  });

  it("registro ilegível: nada é enviado e conta falha", async () => {
    const { formPosts, result } = await evaluate(() => {
      throw new Error("registro ilegível");
    });
    assert.deepEqual(formPosts, []);
    assert.equal(result.failed, 1);
  });

  it("cadastro automático não recebe o reenvio, mesmo se seguiu na fila", async () => {
    const { formPosts } = await evaluate(guard(false), {
      created_at: "2026-12-16T12:00:00Z",
      fields: { utm_source: "diaria-apex" },
    });
    assert.deepEqual(formPosts, []);
  });
});
