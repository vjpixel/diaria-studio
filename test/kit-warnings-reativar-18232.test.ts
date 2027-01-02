/**
 * #18232: o Worker `reativar` loga o custom field descartado pelo Kit.
 * #18234: 200 e 202 não têm `warnings` no schema.
 *
 * Fonte das fixtures (conferida em 02/01/2027):
 * https://developers.kit.com/api-reference/subscribers/create-a-subscriber
 * — `warnings: string[]` só no 201; 200 e 202 trazem apenas `subscriber`. O
 * texto de cada entrada de `warnings` não é fixado pela doc.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { activateSubscriptionKit, type Env } from "../workers/reativar/src/index.ts";
import { logKitDiscardedFields } from "../scripts/lib/shared/kit-warnings.ts";

const subscriber = { id: 1, email_address: "fixture@example.com", state: "active", fields: {} };
const SENT = { utm_source: "x" };

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

async function capture(fn: () => Promise<unknown>): Promise<string[]> {
  const lines: string[] = [];
  const { warn, error } = console;
  console.warn = console.error = (...a: unknown[]) => void lines.push(a.join(" "));
  try {
    await fn();
  } finally {
    console.warn = warn;
    console.error = error;
  }
  return lines;
}

test("reativar: 201 com warnings loga o campo e a reativação segue", async () => {
  const env: Env = { KIT_API_KEY: "k", KIT_UTM_SOURCE_FIELD: "utm_source" };
  const fakeFetch = (async (_url: unknown, init?: RequestInit) =>
    init?.method === "POST"
      ? json(201, { subscriber, warnings: ["utm_source"] })
      : json(200, { subscribers: [] })) as typeof fetch;

  let result: Awaited<ReturnType<typeof activateSubscriptionKit>> | undefined;
  const lines = await capture(async () => {
    result = await activateSubscriptionKit(env, "fixture@example.com", fakeFetch);
  });

  assert.equal(result?.ok, true);
  const hit = lines.find((l) => l.startsWith("[reativar] campo(s) ignorado(s)"));
  assert.ok(hit, lines.join("\n"));
  assert.match(hit, /utm_source/);
});

for (const status of [200, 202]) {
  test(`resposta ${status} (schema sem warnings) não loga nada e mantém o corpo legível`, async () => {
    const res = json(status, { subscriber });
    const lines: string[] = [];
    await logKitDiscardedFields(res, SENT, "[t]", (m) => lines.push(m));
    assert.deepEqual(lines, []);
    assert.deepEqual(await res.json(), { subscriber });
  });
}
