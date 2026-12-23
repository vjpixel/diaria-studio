/**
 * test/signup-policy-8548.test.ts (#8548, #16560)
 *
 * Cadastro do Brasil entra direto, de fora confirma o e-mail, e o padrão de
 * robô medido no #16560 é barrado antes de tocar o Kit.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  isBotSignup,
  isDirectSignupCountry,
  signupCountry,
} from "../scripts/lib/shared/signup-policy.ts";
import { isNewKitSubscriber, resolveKitCreateState } from "../scripts/lib/shared/kit-doi.ts";

const CHROME = (v: number) =>
  `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v}.0.0.0 Safari/537.36`;
const FORM = "9897918";

function req(country: string | null, ua = CHROME(159)): Request {
  const headers: Record<string, string> = { "User-Agent": ua, "Content-Type": "application/json" };
  if (country) headers["CF-IPCountry"] = country;
  return new Request("https://eia.diar.ia.br/jogar/subscribe", {
    method: "POST",
    headers,
    body: JSON.stringify({ email: "novo@example.com", optin: true, source: "apex" }),
  });
}

function kitMock(status = 201) {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fn = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : {} });
    return new Response(JSON.stringify({ subscriber: { id: 42 } }), { status });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

function pollEnv() {
  const kv = new Map<string, string>();
  return {
    SUBSCRIBE_BACKEND: "kit",
    KIT_API_KEY: "k",
    KIT_DOI_FORM_ID: FORM,
    POLL: {
      get: async (k: string) => kv.get(k) ?? null,
      put: async (k: string, v: string) => void kv.set(k, v),
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;
}

describe("signup-policy — país e robô", () => {
  it("lê o país do request e descarta o que não é país", () => {
    assert.equal(signupCountry(req("br")), "BR");
    assert.equal(signupCountry(req(null)), "");
    assert.equal(signupCountry(req("XX")), "");
    assert.equal(signupCountry(req("T1")), "");
  });

  it("com request.cf, o cabeçalho do cliente não vale", () => {
    const comCf = (cf: unknown) => Object.assign(req("BR"), { cf });
    assert.equal(signupCountry(comCf({ country: "US" })), "US");
    assert.equal(signupCountry(comCf({})), "");
  });

  it("só o Brasil entra direto; país desconhecido confirma", () => {
    assert.equal(isDirectSignupCountry("BR"), true);
    for (const c of ["US", "", undefined]) assert.equal(isDirectSignupCountry(c), false);
    assert.equal(resolveKitCreateState(FORM, "poll", () => {}, "BR"), "active");
    assert.equal(resolveKitCreateState(FORM, "poll", () => {}, "US"), "inactive");
    assert.equal(resolveKitCreateState(FORM, "poll", () => {}), "inactive");
  });

  it("barra Chrome antigo só de fora do Brasil e com país conhecido", () => {
    assert.equal(isBotSignup(req("SE", CHROME(134))), true);
    assert.equal(isBotSignup(req("BR", CHROME(134))), false);
    assert.equal(isBotSignup(req("SE", CHROME(159))), false);
    assert.equal(isBotSignup(req(null, CHROME(134))), false);
    assert.equal(isBotSignup(req("PT", "Mozilla/5.0 (iPhone) Safari/605.1.15")), false);
  });
});

describe("POST /jogar/subscribe", () => {
  it("Brasil: cria active, não manda e-mail de confirmação e avisa a página", async () => {
    const { handleJogarSubscribe } = await import("../workers/poll/src/subscribe.ts");
    const kit = kitMock();
    const res = await handleJogarSubscribe(req("BR"), pollEnv(), { fetchImpl: kit.fn });
    assert.deepEqual(await res.json(), { ok: true, confirm: false });
    assert.equal(kit.calls[0].body.state, "active");
    assert.equal(kit.calls.some((c) => c.url.includes("/forms/")), false);
  });

  it("Brasil, e-mail que já existia: continua no caminho de confirmação", async () => {
    const { handleJogarSubscribe } = await import("../workers/poll/src/subscribe.ts");
    const kit = kitMock(200);
    const res = await handleJogarSubscribe(req("BR"), pollEnv(), { fetchImpl: kit.fn });
    assert.deepEqual(await res.json(), { ok: true });
    assert.equal(kit.calls.some((c) => c.url.includes(`/forms/${FORM}/`)), true);
  });

  it("fora do Brasil: cria inactive e manda a confirmação", async () => {
    const { handleJogarSubscribe } = await import("../workers/poll/src/subscribe.ts");
    const kit = kitMock();
    const res = await handleJogarSubscribe(req("PT"), pollEnv(), { fetchImpl: kit.fn });
    assert.deepEqual(await res.json(), { ok: true });
    assert.equal(kit.calls[0].body.state, "inactive");
    assert.equal(kit.calls.some((c) => c.url.includes(`/forms/${FORM}/`)), true);
  });

  it("robô: 403 sem nenhuma chamada ao Kit", async () => {
    const { handleJogarSubscribe } = await import("../workers/poll/src/subscribe.ts");
    const kit = kitMock();
    const res = await handleJogarSubscribe(req("KR", CHROME(133)), pollEnv(), { fetchImpl: kit.fn });
    assert.equal(res.status, 403);
    assert.equal(kit.calls.length, 0);
  });
});

describe("worker cursos", () => {
  it("Brasil novo entra active; e-mail que já existia não ganha sessão confirmada", async () => {
    const { subscribeViaConfiguredBackend } = await import("../workers/cursos/src/subscribe.ts");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const env = { SUBSCRIBE_BACKEND: "kit", KIT_API_KEY: "k", KIT_DOI_FORM_ID: FORM } as any;
    const input = { name: "", email: "novo@example.com", country: "BR" };
    assert.equal((await subscribeViaConfiguredBackend(env, input, kitMock(201).fn)).beehiivStatus, "active");
    assert.equal((await subscribeViaConfiguredBackend(env, input, kitMock(200).fn)).beehiivStatus, "inactive");
  });
});

describe("resposta do Kit: novo ou já existente", () => {
  const now = Date.parse("2026-12-23T18:00:00Z");
  const res = (status: number, createdAt?: string) =>
    new Response(JSON.stringify({ subscriber: { id: 1, created_at: createdAt } }), { status });

  it("201 é novo e 200 é existente; no 202 decide o created_at", async () => {
    assert.equal(await isNewKitSubscriber(res(201), now), true);
    assert.equal(await isNewKitSubscriber(res(200, "2026-12-23T17:59:59Z"), now), false);
    assert.equal(await isNewKitSubscriber(res(202, "2026-12-23T17:59:58Z"), now), true);
    assert.equal(await isNewKitSubscriber(res(202, "2026-09-18T12:00:00Z"), now), false);
    assert.equal(await isNewKitSubscriber(res(202), now), false);
  });
});

describe("outros formulários do poll", () => {
  const EMAIL = "vitima@example.com";
  const SECRET = "segredo-de-teste";

  /** Cria no KV o score que o /set-name exige e devolve o que foi ao Kit. */
  async function setName(level: "proven" | "first", country: string, ua = CHROME(159)) {
    const { handleSetName } = await import("../workers/poll/src/index.ts");
    const { signSetName } = await import("../workers/poll/src/setname-sig.ts");
    const url = new URL("https://poll.diar.ia.br/set-name");
    const sig = await signSetName(SECRET, "clarice", EMAIL, level);
    for (const [k, v] of Object.entries({ email: EMAIL, name: "Ana", sig, brand: "clarice", optin: "on" })) {
      url.searchParams.set(k, v);
    }
    const env = pollEnv();
    env.POLL_SECRET = SECRET;
    env.POLL.delete = async () => undefined;
    env.POLL.list = async () => ({ keys: [], list_complete: true });
    await env.POLL.put(`score:${EMAIL}`, JSON.stringify({ total: 1, nickname: null }));
    const kit = kitMock();
    const original = globalThis.fetch;
    globalThis.fetch = kit.fn;
    try {
      await handleSetName(url, env, "clarice", req(country, ua));
    } finally {
      globalThis.fetch = original;
    }
    return kit.calls.filter((c) => c.url.endsWith("/subscribers"));
  }

  it("/set-name: assinatura `first` não prova posse, então vale o país e o bloqueio de robô", async () => {
    assert.equal((await setName("first", "US"))[0].body.state, "inactive");
    assert.equal((await setName("first", "BR"))[0].body.state, "active");
    assert.equal((await setName("first", "US", CHROME(134))).length, 0);
  });

  it("/set-name: link assinado recebido no e-mail entra direto de qualquer país", async () => {
    assert.equal((await setName("proven", "PT"))[0].body.state, "active");
  });

  it("/jogar/gate/subscribe e /jogar/identify barram o robô antes do Kit", async () => {
    const { handleJogarGateSubscribe } = await import("../workers/poll/src/web-gate.ts");
    const { handleJogarIdentify } = await import("../workers/poll/src/identify.ts");
    const corpo = (extra: object) =>
      new Request("https://eia.diar.ia.br/x", {
        method: "POST",
        headers: { "CF-IPCountry": "SE", "User-Agent": CHROME(134), "Content-Type": "application/json" },
        body: JSON.stringify({ email: EMAIL, optin: true, ...extra }),
      });
    const kit = kitMock();
    const gate = await handleJogarGateSubscribe(corpo({}), pollEnv(), { fetchImpl: kit.fn });
    const identify = await handleJogarIdentify(
      corpo({ name: "Ana", anonEmail: "33333333-3333-4333-8333-333333333333@web.eia.diaria.local" }),
      pollEnv(),
      { fetchImpl: kit.fn },
    );
    assert.deepEqual([gate.status, identify.status], [403, 403]);
    assert.equal(kit.calls.length, 0);
  });
});

it("as páginas dizem que a assinatura já vale quando o servidor responde confirm: false", () => {
  for (const f of [
    "scripts/lib/site-home-page.ts",
    "scripts/lib/site-assinar-page.ts",
    "scripts/lib/shared/curadoria-page.ts",
    "scripts/build-livros-page.ts",
    "workers/poll/src/jogar.ts",
    "workers/site/public/index.html",
  ]) {
    assert.match(readFileSync(new URL(`../${f}`, import.meta.url), "utf8"), /r\.body\.confirm === false/, f);
  }
});
