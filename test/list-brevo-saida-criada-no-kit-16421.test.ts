/**
 * test/list-brevo-saida-criada-no-kit-16421.test.ts (#16421, item 3)
 *
 * A listagem é somente leitura: cruza store × Kit (`beehiiv-sync`) × Brevo e
 * o resumo do terminal nunca carrega e-mail.
 *
 * Formatos: https://developers.brevo.com/reference/get-contact-info e
 * https://developers.kit.com/api-reference/subscribers/list-subscribers
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { listarSaidasCriadasNoKit, resumoDaListagem } from "../scripts/list-brevo-saida-criada-no-kit.ts";
import type { BrevoDiariaContact } from "../scripts/lib/brevo-diaria-store.ts";
import type { KitSubscriberSummary } from "../scripts/lib/kit-subscribers.ts";
import { KIT_ORIGEM_CADASTRO_FIELD_NAME, KIT_BEEHIIV_SYNC_SIGNUP_MARKER } from "../scripts/lib/shared/kit-signup-origin.ts";

function contact(email: string): BrevoDiariaContact {
  return {
    email,
    beehiiv_subscription_id: `sub_${email}`,
    status: "promoted_beehiiv",
    opens_count: 0,
    sends_count: 0,
    last_open_rate: null,
    added_at: "2026-07-01T00:00:00.000Z",
    last_evaluated_at: null,
  };
}

function kit(id: number, email: string, marker: string = KIT_BEEHIIV_SYNC_SIGNUP_MARKER): KitSubscriberSummary {
  return { id, email_address: email, state: "active", created_at: "x", fields: { [KIT_ORIGEM_CADASTRO_FIELD_NAME]: marker } };
}

describe("listarSaidasCriadasNoKit (#16421)", () => {
  it("lista só quem pediu pra sair E foi criado pelo beehiiv-sync, só com GET", async () => {
    const methods: string[] = [];
    const orig = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      methods.push(init?.method ?? "GET");
      const u = decodeURIComponent(String(url));
      const event = [{ eventTime: "2026-08-01T00:00:00.000Z" }];
      const statistics = u.includes("saiu@")
        ? { unsubscriptions: { userUnsubscription: event } }
        : u.includes("spam@")
          ? { complaints: event }
          : { unsubscriptions: { adminUnsubscription: event } };
      return new Response(JSON.stringify({ statistics }), { status: 200 });
    }) as typeof fetch;
    try {
      const emails = ["saiu@example.com", "spam@example.com", "admin@example.com", "outro@example.com"];
      const result = await listarSaidasCriadasNoKit({
        contacts: emails.map(contact),
        kitSubscribers: [
          kit(1, "Saiu@example.com"),
          kit(2, "spam@example.com"),
          kit(3, "admin@example.com"),
          kit(4, "outro@example.com", "outra-origem"),
        ],
        brevoApiKey: "k",
      });
      assert.equal(result.candidates, 3);
      assert.deepEqual(result.matches.map((m) => m.kit_id), [1, 2]);
      assert.equal(result.failures.length, 0);
      assert.deepEqual([...new Set(methods)], ["GET"]);
      assert.doesNotMatch(resumoDaListagem(result), /@/);
    } finally {
      globalThis.fetch = orig;
    }
  });
});
