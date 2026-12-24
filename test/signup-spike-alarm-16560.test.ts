/**
 * test/signup-spike-alarm-16560.test.ts (#16560)
 *
 * Alarme de pico de cadastros, exclusão dos cadastros automáticos da
 * reativação e os restos da revisão do PR #16563.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { detectSignupSpikes, toSignupSpikeFindings } from "../scripts/lib/signup-spike-alarm.ts";
import { selectKitInactivePastDoiWindow } from "../scripts/lib/kit-inactive-reativacao.ts";
import type { KitSubscriberSummary } from "../scripts/lib/kit-subscribers.ts";

const FORM = "9897918";
const EMAIL = "vitima@example.com";
const SECRET = "segredo-de-teste";
const CHROME = (v: number) =>
  `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v}.0.0.0 Safari/537.36`;

// Formato de `GET /v4/subscribers` (https://developers.kit.com/api-reference/subscribers/list-subscribers);
// `fields.utm_source` conferido numa resposta real em 24/12/2026.
let nextId = 0;
function sub(state: string, createdAt: string, utm = "diaria-apex"): KitSubscriberSummary {
  nextId++;
  return { id: nextId, email_address: `pessoa${nextId}@empresa.com.br`, state, created_at: createdAt, fields: { utm_source: utm } };
}
const many = (n: number, state: string, createdAt: string) => Array.from({ length: n }, () => sub(state, createdAt));

describe("alarme de pico de cadastros", () => {
  const now = new Date("2026-12-30T15:00:00Z");

  it("alarma por dia BRT e por estado, a partir do limite", () => {
    const spikes = detectSignupSpikes(
      [
        // 02:00Z do dia 29 ainda é dia 28 em BRT.
        ...many(5, "inactive", "2026-12-29T02:00:00Z"),
        ...many(5, "inactive", "2026-12-28T15:00:00Z"),
        ...many(3, "complained", "2026-12-27T15:00:00Z"),
        ...many(9, "inactive", "2026-12-26T15:00:00Z"),
        ...many(20, "active", "2026-12-28T15:00:00Z"),
        ...many(20, "inactive", "2026-12-20T15:00:00Z"),
      ],
      now,
    );
    assert.deepEqual(spikes, [
      { day: "2026-12-27", state: "complained", count: 3 },
      { day: "2026-12-28", state: "inactive", count: 10 },
    ]);
  });

  it("uma issue por dia e estado, sem endereço no texto", () => {
    const [f] = toSignupSpikeFindings([{ day: "2026-12-28", state: "inactive", count: 43 }]);
    assert.equal(f.fingerprint, "signup-spike:inactive:2026-12-28");
    assert.equal(f.family, "evento");
    assert.doesNotMatch(`${f.title}\n${f.body}`, /@/);
  });
});

describe("reativação não escreve para os cadastros automáticos", () => {
  it("fica de fora o inactive diaria-apex criado entre 11/12 e o bloqueio", () => {
    const fora = sub("inactive", "2026-12-16T12:00:00Z");
    const antes = sub("inactive", "2026-12-10T12:00:00Z");
    const depois = sub("inactive", "2026-12-23T17:00:00Z");
    const outraOrigem = sub("inactive", "2026-12-16T12:00:00Z", "livros");
    const sel = selectKitInactivePastDoiWindow([fora, antes, depois, outraOrigem], Date.parse("2026-12-30T00:00:00Z"));
    assert.deepEqual(sel.eligible.map((s) => s.id), [antes.id, depois.id, outraOrigem.id]);
    assert.equal(sel.botWindow, 1);
  });
});

function kvEnv() {
  const kv = new Map<string, string>();
  return {
    SUBSCRIBE_BACKEND: "kit",
    KIT_API_KEY: "k",
    KIT_DOI_FORM_ID: FORM,
    POLL_SECRET: SECRET,
    POLL: {
      get: async (k: string) => kv.get(k) ?? null,
      put: async (k: string, v: string) => void kv.set(k, v),
      delete: async (k: string) => void kv.delete(k),
      list: async () => ({ keys: [], list_complete: true }),
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;
}

async function capture<T>(run: () => Promise<T>) {
  const logs: string[] = [];
  const kit: Array<{ url: string; body: Record<string, unknown> }> = [];
  const originalFetch = globalThis.fetch;
  const originalLog = console.log;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    kit.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : {} });
    return new Response(JSON.stringify({ subscriber: { id: 42 } }), { status: 201 });
  }) as unknown as typeof fetch;
  console.log = (...args: unknown[]) => void logs.push(args.join(" "));
  try {
    return { result: await run(), kit, logs };
  } finally {
    globalThis.fetch = originalFetch;
    console.log = originalLog;
  }
}

const blockedLogs = (logs: string[]) => logs.filter((l) => l.includes("signup_blocked_bot")).length;
const botRequest = (body: string, type: string, url = "https://eia.diar.ia.br/x") =>
  new Request(url, {
    method: "POST",
    headers: { "CF-IPCountry": "SE", "User-Agent": CHROME(134), "Content-Type": type },
    body,
  });

describe("robô barrado nos formulários do poll", () => {
  it("/jogar/gate/subscribe e /jogar/identify registram signup_blocked_bot", async () => {
    const { handleJogarGateSubscribe } = await import("../workers/poll/src/web-gate.ts");
    const { handleJogarIdentify } = await import("../workers/poll/src/identify.ts");
    const body = JSON.stringify({ email: EMAIL, optin: true, name: "Ana", anonEmail: "33333333-3333-4333-8333-333333333333@web.eia.diaria.local" });
    const { logs } = await capture(async () => {
      await handleJogarGateSubscribe(botRequest(body, "application/json"), kvEnv());
      await handleJogarIdentify(botRequest(body, "application/json"), kvEnv());
    });
    assert.equal(blockedLogs(logs), 2);
  });

  it("POST /set-name: a rota passa o request, registra o bloqueio e avisa a falha", async () => {
    const worker = (await import("../workers/poll/src/index.ts")).default;
    const { signSetName } = await import("../workers/poll/src/setname-sig.ts");
    const env = kvEnv();
    await env.POLL.put(`clarice:score:${EMAIL}`, JSON.stringify({ total: 1, nickname: null }));
    const sig = await signSetName(SECRET, "clarice", EMAIL, "first");
    const form = new URLSearchParams({ email: EMAIL, name: "Ana", sig, brand: "clarice", optin: "on" });
    const { result, kit, logs } = await capture(() =>
      worker.fetch(
        botRequest(form.toString(), "application/x-www-form-urlencoded", "https://poll.diar.ia.br/set-name"),
        env,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        { waitUntil: () => undefined, passThroughOnException: () => undefined } as any,
      ),
    );
    assert.equal(result.status, 302, result.status === 302 ? "" : (await result.clone().text()).replace(/[\s\S]*<body[^>]*>/, ""));
    assert.equal(new URL(result.headers.get("Location")!).searchParams.get("signup"), "failed");
    assert.equal(kit.length, 0);
    assert.equal(blockedLogs(logs), 1);
  });
});

describe("link de confirmação do jogo", () => {
  it("handleConfirmMerge cria o assinante inactive", async () => {
    const { handleConfirmMerge, createPendingMerge } = await import("../workers/poll/src/magic-link.ts");
    const env = kvEnv();
    const token = await createPendingMerge(env, {
      email: EMAIL,
      anonEmail: "33333333-3333-4333-8333-333333333333@web.eia.diaria.local",
      name: "Ana",
      edition: "",
      optin: true,
    });
    const { kit } = await capture(() =>
      handleConfirmMerge(new URL(`https://eia.diar.ia.br/confirm-merge?brand=web&token=${token}`), env),
    );
    const created = kit.filter((c) => c.url.endsWith("/subscribers"));
    assert.equal(created.length, 1);
    assert.equal(created[0].body.state, "inactive");
  });
});
