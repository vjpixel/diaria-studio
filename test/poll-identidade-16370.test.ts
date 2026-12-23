/**
 * #16370: pontuação e apelido só mudam com prova de identidade; rotas que
 * gravam pedem POST; teto do link mágico por destinatário e global.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import worker, { hmacSign, type Env } from "../workers/poll/src/index.ts";
import { handleJogarIdentify } from "../workers/poll/src/identify.ts";
import {
  checkMagicLinkSendRateLimit,
  createPendingMerge,
  MAGIC_LINK_GLOBAL_DAILY_LIMIT,
} from "../workers/poll/src/magic-link.ts";
import { signSetName, verifySetNameSig, SETNAME_LEGACY_SIG_UNTIL } from "../workers/poll/src/setname-sig.ts";
import { makeTrackedKv } from "./_helpers/make-tracked-kv.ts";

const ANON = "11111111-1111-4111-8111-111111111111@web.eia.diaria.local";
const EMAIL = "leitor@example.com";
const HOST = "https://poll.example.com";
const score = (nickname: string | null) =>
  JSON.stringify({ total: 5, correct: 3, streak: 1, last_edition: "261220", nickname });

function makeEnv(seed: Record<string, string> = {}): Env & { POLL: ReturnType<typeof makeTrackedKv> } {
  return {
    POLL: makeTrackedKv(seed),
    POLL_SECRET: "poll-secret",
    ADMIN_SECRET: "admin-secret",
    ALLOWED_ORIGINS: "*",
    BREVO_API_KEY: "k",
    BREVO_SENDER_EMAIL: "envio@example.com",
  } as unknown as Env & { POLL: ReturnType<typeof makeTrackedKv> };
}

function fakeFetch() {
  const bodies: string[] = [];
  const fn = (async (_url: unknown, init?: RequestInit) => {
    bodies.push(String(init?.body ?? ""));
    return new Response("{}", { status: 201 });
  }) as unknown as typeof fetch;
  return { fn, bodies };
}

function identify(body: Record<string, unknown>, query = "?brand=web"): Request {
  return new Request(`${HOST}/jogar/identify${query}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: EMAIL, anonEmail: ANON, optin: false, edition: "261222", ...body }),
  });
}

const call = (env: Env, path: string, init?: RequestInit) => worker.fetch(new Request(`${HOST}${path}`, init), env);
const form = (params: Record<string, string>): RequestInit => ({
  method: "POST",
  headers: { "Content-Type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(params).toString(),
});

describe("/jogar/identify sem prova de posse (#16370)", () => {
  it("name vazio não mescla nem marca o par; pedido seguinte com nome também não", async () => {
    const env = makeEnv({
      [`score:${EMAIL}`]: score("Dona"),
      [`score:${ANON}`]: score(null),
    });
    const f = fakeFetch();
    for (const name of ["", "Outro"]) {
      const res = await handleJogarIdentify(identify({ name }), env, { fetchImpl: f.fn });
      assert.deepEqual(await res.json(), { ok: true, pending: true });
    }
    assert.equal(await env.POLL.get(`score:${EMAIL}`), score("Dona"));
    assert.equal(await env.POLL.get(`identify-linked:${EMAIL}:${ANON}`), null);
    assert.equal(f.bodies.length, 1, "um e-mail por par pendente");
  });

  it("sem posse, a resposta não varia conforme o apelido informado", async () => {
    const env = makeEnv({ [`score:${EMAIL}`]: score("Dona"), "nickname:ana": "outra@example.com" });
    for (const name of ["Dona", "Ana", "eu"]) {
      const res = await handleJogarIdentify(identify({ name }), env, { fetchImpl: fakeFetch().fn });
      assert.deepEqual(await res.json(), { ok: true, pending: true });
    }
  });

  it("par já confirmado segue somando no re-sync, sem perder o apelido", async () => {
    const env = makeEnv({
      [`score:${EMAIL}`]: score("Dona"),
      [`score:${ANON}`]: score(null),
      [`identify-linked:${EMAIL}:${ANON}`]: "1",
    });
    const res = await handleJogarIdentify(identify({ name: "" }), env);
    assert.deepEqual(await res.json(), { ok: true, subscribed: false });
    const merged = JSON.parse((await env.POLL.get(`score:${EMAIL}`))!);
    assert.equal(merged.total, 10);
    assert.equal(merged.nickname, "Dona");
  });

  it("?brand=diaria é ignorado: grava só no namespace web", async () => {
    const env = makeEnv({ [`score:${EMAIL}`]: score("Dona"), [`web:score:${ANON}`]: score(null) });
    const res = await worker.fetch(identify({ name: "" }, "?brand=diaria"), env);
    assert.equal(res.status, 200);
    assert.equal(await env.POLL.get(`score:${EMAIL}`), score("Dona"));
    assert.ok(await env.POLL.get(`web:score:${EMAIL}`));
  });

  it("apelido de outra pessoa ou não permitido é recusado, sem gravar", async () => {
    const env = makeEnv({ "nickname:ana": "outra@example.com" });
    const taken = await handleJogarIdentify(identify({ name: "Ana" }), env);
    assert.equal(taken.status, 409);
    const invalid = await handleJogarIdentify(identify({ name: "eu" }), env);
    assert.equal(invalid.status, 400);
    assert.equal(await env.POLL.get(`score:${EMAIL}`), null);
  });
});

describe("assinatura de apelido (#16370)", () => {
  it("amarrada a marca e validade", async () => {
    const sig = await signSetName("s", "clarice", EMAIL, "proven");
    assert.equal(await verifySetNameSig("s", "clarice", EMAIL, sig), "proven");
    assert.equal(await verifySetNameSig("s", "diaria", EMAIL, sig), null);
    assert.equal(await verifySetNameSig("s", "clarice", EMAIL, sig, Date.now() + 8 * 86_400_000), null);
    assert.equal(await verifySetNameSig("s", "clarice", EMAIL, sig.replace(".p.", ".f.")), null);
  });

  it("formato antigo vale até a data de fim, só como primeiro apelido", async () => {
    const old = await hmacSign("s", `setname:${EMAIL}`);
    assert.equal(await verifySetNameSig("s", "diaria", EMAIL, old, SETNAME_LEGACY_SIG_UNTIL - 1000), "first");
    assert.equal(await verifySetNameSig("s", "diaria", EMAIL, old, SETNAME_LEGACY_SIG_UNTIL + 1000), null);
  });

  it("voto sem sig não permite trocar o apelido da diária", async () => {
    const env = makeEnv({ [`score:${EMAIL}`]: score("Dona") });
    const vote = await call(env, `/vote?brand=clarice&email=${EMAIL}&edition=2612-01&choice=A`);
    const sig = /name="sig" value="([^"]+)"/.exec(await vote.text())![1];
    const res = await call(env, "/set-name", form({ email: EMAIL, sig, name: "Outro" }));
    assert.equal(res.status, 403);
    assert.equal(JSON.parse((await env.POLL.get(`score:${EMAIL}`))!).nickname, "Dona");
  });

  it("voto pelo link do e-mail (sem sig) ainda define o primeiro apelido", async () => {
    const env = makeEnv();
    const vote = await call(env, `/vote?email=${EMAIL}&edition=261222&choice=A`);
    const html = await vote.text();
    assert.match(html, /action="\/set-name" method="POST"/);
    const sig = /name="sig" value="([^"]+)"/.exec(html)![1];
    const res = await call(env, "/set-name", form({ email: EMAIL, sig, name: "Primeiro" }));
    assert.equal(res.status, 302);
    assert.equal(JSON.parse((await env.POLL.get(`score:${EMAIL}`))!).nickname, "Primeiro");
  });

  it("sig de nível first não troca apelido existente; proven troca", async () => {
    const env = makeEnv({ [`score:${EMAIL}`]: score("Dona") });
    const first = await signSetName("poll-secret", "diaria", EMAIL, "first");
    assert.equal((await call(env, "/set-name", form({ email: EMAIL, sig: first, name: "Outro" }))).status, 403);
    const proven = await signSetName("poll-secret", "diaria", EMAIL, "proven");
    assert.equal((await call(env, "/set-name", form({ email: EMAIL, sig: proven, name: "Outro" }))).status, 302);
  });

  it("GET /set-name mostra o botão e não grava", async () => {
    const env = makeEnv({ [`score:${EMAIL}`]: score(null) });
    const sig = await hmacSign("poll-secret", `setname:${EMAIL}`);
    const res = await call(env, `/set-name?email=${EMAIL}&sig=${sig}&name=Ana&brand=clarice`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /<form method="POST" action="\/set-name">/);
    assert.match(html, /name="brand" value="clarice"/);
    assert.equal(env.POLL.puts.length, 0);
  });
});

describe("/confirm-merge (#16370)", () => {
  it("GET não consome o token nem grava; o POST do botão confirma", async () => {
    const env = makeEnv();
    const token = await createPendingMerge(
      { ...env, POLL: prefixed(env.POLL, "web:") as unknown as KVNamespace },
      { email: EMAIL, anonEmail: ANON, name: "Ana", edition: "261222", optin: false },
    );
    // Mesma URL dos e-mails já enviados.
    const path = `/confirm-merge?token=${token}&brand=web`;
    const before = env.POLL.puts.length;
    const page = await call(env, path);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /<form method="POST" action="\/confirm-merge\?token=/);
    assert.equal(env.POLL.puts.length, before);
    assert.ok(await env.POLL.get(`web:magiclink:${token}`));

    const done = await call(env, path, { method: "POST" });
    assert.equal(done.status, 200);
    assert.equal(await env.POLL.get(`web:magiclink:${token}`), null);
    assert.ok(await env.POLL.get(`web:score:${EMAIL}`));
  });
});

/** Só o necessário de `brandedNamespace` para semear o registro pendente. */
function prefixed(kv: ReturnType<typeof makeTrackedKv>, prefix: string): ReturnType<typeof makeTrackedKv> {
  return {
    ...kv,
    put: (k: string, v: string, o?: unknown) => (kv.put as (...a: unknown[]) => Promise<void>)(prefix + k, v, o),
  } as ReturnType<typeof makeTrackedKv>;
}

describe("teto do link mágico (#16370)", () => {
  it("o quarto pedido para o mesmo destinatário não envia, com anonEmail diferente", async () => {
    const env = makeEnv({ [`score:${EMAIL}`]: score("Dona") });
    const f = fakeFetch();
    for (let i = 1; i <= 4; i++) {
      const anonEmail = `${i}1111111-1111-4111-8111-111111111111@web.eia.diaria.local`;
      await handleJogarIdentify(identify({ name: "Texto do pedido", anonEmail }), env, { fetchImpl: f.fn });
    }
    assert.equal(f.bodies.length, 3);
    assert.ok(f.bodies.every((b) => !b.includes("Texto do pedido")), "sem texto de quem pede no e-mail");
  });

  it("teto global diário", async () => {
    const env = makeEnv();
    for (let i = 0; i < MAGIC_LINK_GLOBAL_DAILY_LIMIT; i++) {
      assert.equal((await checkMagicLinkSendRateLimit(env.POLL, `p${i}@example.com`)).allowed, true);
    }
    assert.equal((await checkMagicLinkSendRateLimit(env.POLL, "extra@example.com")).allowed, false);
  });
});
