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
import { resolveKitCreateState } from "../scripts/lib/shared/kit-doi.ts";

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
