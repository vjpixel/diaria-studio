/**
 * test/evaluate-brevo-diaria-leitura-16457.test.ts (#16457)
 *
 * A leitura de estado por contato repete em erro de rede, timeout e 5xx. Rede
 * sempre mockada. Forma do contato (`GET /contacts/{identifier}`):
 * https://developers.brevo.com/reference/getcontactinfo — erro de rede do
 * `fetch` do Node é `TypeError: fetch failed` (ver `brevoGetWithNetworkRetry`).
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  runEvaluation,
  resolveEvaluateExitCode,
  STATE_READ_RETRY_BUDGET,
} from "../scripts/evaluate-brevo-diaria.ts";
import type { BrevoDiariaContact } from "../scripts/lib/brevo-diaria-store.ts";

const realFetch = globalThis.fetch;
const realError = console.error;
afterEach(() => {
  globalThis.fetch = realFetch;
  console.error = realError;
});

const contact = (email: string): BrevoDiariaContact => ({
  email,
  beehiiv_subscription_id: `sub_${email}`,
  status: "in_brevo",
  opens_count: 0,
  sends_count: 0,
  last_open_rate: null,
  added_at: "2026-07-01T00:00:00.000Z",
  last_evaluated_at: null,
});

const ok = () => new Response(JSON.stringify({ emailBlacklisted: false, statistics: {} }), { status: 200 });

async function evaluate(emails: string[], respond: (read: number) => Response) {
  const reads: string[] = [];
  const delays: number[] = [];
  console.error = () => {};
  globalThis.fetch = (async (u: string, init?: RequestInit) => {
    const url = String(u);
    if (url.includes("api.brevo.com/v3/contacts/") && !init?.method) {
      reads.push(url);
      return respond(reads.length);
    }
    return new Response(JSON.stringify({ data: {} }), { status: 404 }); // Beehiiv: não encontrado
  }) as typeof fetch;
  const contacts = emails.map(contact);
  const result = await runEvaluation({
    apoiadores: "sem-protecao",
    contacts,
    store: { contacts },
    push: false,
    publicationId: "pub_1",
    beehiivApiKey: "bkey",
    brevoApiKey: "brkey",
    listId: 7,
    log: () => {},
    sleep: async (ms) => void delays.push(ms),
  });
  return { result, reads, delays };
}

const networkError = () => {
  throw new TypeError("fetch failed");
};

describe("#16457 — leitura de estado na Brevo", () => {
  for (const [label, fail] of [
    ["erro de rede", networkError],
    [
      "timeout",
      () => {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      },
    ],
    ["500", () => new Response("down", { status: 500, headers: { "retry-after": "0" } })],
  ] as const) {
    it(`${label} na 1ª leitura e sucesso na 2ª: nenhuma falha, exit 0`, async () => {
      const { result, reads } = await evaluate(["a@example.com"], (n) => (n === 1 ? fail() : ok()));
      assert.equal(reads.length, 2);
      assert.equal(result.failed, 0);
      assert.equal(resolveEvaluateExitCode(result), 0);
    });
  }

  it("falha persistente: 3 leituras, o contato entra nas falhas, exit 3", async () => {
    const { result, reads, delays } = await evaluate(["a@example.com"], networkError);
    assert.equal(reads.length, 3);
    assert.deepEqual(delays, [1000, 3000]);
    assert.match(result.failedContacts[0].reason, /falha ao checar estado Brevo: fetch failed/);
    assert.equal(resolveEvaluateExitCode(result), 3);
  });

  it("queda geral: as repetições param no teto da rodada", async () => {
    const emails = Array.from({ length: 12 }, (_, i) => `c${i}@example.com`);
    const { result, reads } = await evaluate(emails, networkError);
    assert.equal(reads.length, emails.length + STATE_READ_RETRY_BUDGET);
    assert.equal(result.failed, emails.length);
  });
});
