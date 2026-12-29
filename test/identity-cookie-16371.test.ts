/**
 * #16371: link com credencial vira 303 para a URL limpa + cookie HttpOnly, e a
 * assinatura por pessoa passa a ter validade sem quebrar o link já enviado.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";

import {
  checkFormEmailSig,
  isReusableFormSig,
  signFormEmail,
} from "../scripts/lib/onboarding-form-link-sig.ts";
import {
  computeReativarToken,
  isReusableReativarToken,
  verifyReativarToken,
} from "../scripts/lib/shared/reativar-token.ts";
import { LEGACY_LINK_SIG_UNTIL, LINK_SIG_TTL_SEC } from "../scripts/lib/shared/link-sig-ttl.ts";
import cursosWorker, { type Env as CursosEnv } from "../workers/cursos/src/index.ts";
import pollWorker, { LEADERBOARD_ID_COOKIE, type Env as PollEnv } from "../workers/poll/src/index.ts";
import { subscriberKvKey } from "../scripts/lib/shared/subscriber-verify.ts";
import { SETNAME_LEGACY_SIG_UNTIL, signSetName } from "../workers/poll/src/setname-sig.ts";
import retrospectivaWorker, { RETRO_ID_COOKIE } from "../workers/retrospectiva/src/index.ts";
import { makeTrackedKv } from "./_helpers/make-tracked-kv.ts";

const EMAIL = "leitora@example.com";
const Q = `email=${encodeURIComponent(EMAIL)}`;
const SECRET = "segredo-de-teste-com-mais-de-32-caracteres";
const DAY = 86_400_000;

/** Assinaturas no formato dos e-mails já enviados. */
const legacyFormSig = createHmac("sha256", SECRET).update(`onboarding-form:v1:${EMAIL}`).digest("base64url");
const legacyToken = createHmac("sha256", SECRET).update(`reativar:${EMAIL}`).digest("hex").slice(0, 32);

const cookiePair = (res: Response): string => res.headers.get("Set-Cookie")!.split(";")[0];

async function quiet<T>(run: () => Promise<T>): Promise<T> {
  const original = { log: console.log, warn: console.warn, error: console.error };
  console.log = console.warn = console.error = () => {};
  try {
    return await run();
  } finally {
    Object.assign(console, original);
  }
}

describe("#16371: validade da assinatura do formulário", () => {
  it("nova vale 180 dias e depois é recusada", async () => {
    const now = Date.now();
    const sig = await signFormEmail(EMAIL, SECRET, now);
    assert.match(sig, /^v2\.\d+\.[A-Za-z0-9_-]+$/);
    assert.deepEqual(await checkFormEmailSig(EMAIL, sig, SECRET, now + 179 * DAY), { ok: true });
    assert.deepEqual(await checkFormEmailSig(EMAIL, sig, SECRET, now + 181 * DAY), { ok: false, reason: "sig_vencida" });
    assert.equal((await checkFormEmailSig("outra@example.com", sig, SECRET, now)).ok, false);
  });

  it("esticar a validade no link invalida a assinatura", async () => {
    const [v, exp, mac] = (await signFormEmail(EMAIL, SECRET)).split(".");
    const forged = `${v}.${Number(exp) + LINK_SIG_TTL_SEC}.${mac}`;
    assert.deepEqual(await checkFormEmailSig(EMAIL, forged, SECRET), { ok: false, reason: "sig_divergente" });
  });

  it("link já enviado (sem validade) segue valendo até o fim da janela", async () => {
    assert.deepEqual(await checkFormEmailSig(EMAIL, legacyFormSig, SECRET, LEGACY_LINK_SIG_UNTIL - 1), { ok: true });
    assert.equal((await checkFormEmailSig(EMAIL, legacyFormSig, SECRET, LEGACY_LINK_SIG_UNTIL + 1)).ok, false);
  });

  it("só reaproveita a gravada se for nova, recente e do mesmo e-mail", async () => {
    const now = Date.now();
    const sig = await signFormEmail(EMAIL, SECRET, now);
    assert.equal(await isReusableFormSig(sig, EMAIL, SECRET, now + 29 * DAY), true);
    assert.equal(await isReusableFormSig(sig, EMAIL, SECRET, now + 31 * DAY), false);
    assert.equal(await isReusableFormSig(sig, "outra@example.com", SECRET, now), false);
    assert.equal(await isReusableFormSig(legacyFormSig, EMAIL, SECRET, now), false);
  });
});

describe("#16371: validade do token do reativar", () => {
  it("novo vale 180 dias; o já enviado vale até o fim da janela", async () => {
    const now = Date.now();
    const token = await computeReativarToken(SECRET, EMAIL, now);
    assert.equal(await verifyReativarToken(SECRET, EMAIL, token, now + 179 * DAY), true);
    assert.equal(await verifyReativarToken(SECRET, EMAIL, token, now + 181 * DAY), false);
    assert.equal(await verifyReativarToken(SECRET, EMAIL, legacyToken, LEGACY_LINK_SIG_UNTIL - 1), true);
    assert.equal(await verifyReativarToken(SECRET, EMAIL, legacyToken, LEGACY_LINK_SIG_UNTIL + 1), false);
    assert.equal(await isReusableReativarToken(SECRET, EMAIL, token, now + 29 * DAY), true);
    assert.equal(await isReusableReativarToken(SECRET, EMAIL, token, now + 31 * DAY), false);
    assert.equal(await isReusableReativarToken(SECRET, EMAIL, legacyToken, now), false);
  });
});

describe("#16371: cursos, 303 para a URL limpa", () => {
  const env = () => {
    const kv = makeTrackedKv();
    return {
      CURSOS_SUBSCRIBERS: kv,
      COOKIE_HMAC_SECRET: SECRET,
      KIT_API_KEY: "k",
      ASSETS: { fetch: async () => new Response("teaser", { headers: { "Content-Type": "text/html" } }) },
    } as unknown as CursosEnv;
  };

  it("com sessão, `?email=` redireciona e a URL limpa abre o conteúdo", async () => {
    const e = env();
    const { issueSessionCookie } = await import("../workers/cursos/src/cookie.ts");
    const Cookie = (await issueSessionCookie(SECRET, EMAIL)).split(";")[0];
    // Sem rede no teste: a reconsulta não confirma e vale a sessão do cookie.
    const res = await quiet(() =>
      cursosWorker.fetch(new Request(`https://cursos.diar.ia.br/?${Q}&utm_source=x`, { headers: { Cookie } }), e),
    );
    assert.equal(res.status, 303);
    // Sessão já existente: nada a gravar, sem marcador.
    assert.equal(res.headers.get("Location"), "/?utm_source=x");
    const clean = await quiet(() =>
      cursosWorker.fetch(new Request("https://cursos.diar.ia.br/?utm_source=x", { headers: { Cookie } }), e),
    );
    assert.equal(clean.status, 200);
    assert.notEqual(await clean.text(), "teaser");
  });

  it("#16821: sessão nova marca a URL; sem o cookie de volta, avisa o bloqueio", async () => {
    const e = env();
    await e.CURSOS_SUBSCRIBERS.put(await subscriberKvKey(EMAIL), "active");
    e.ASSETS = {
      fetch: async () => new Response("<html><body>teaser</body></html>", { headers: { "Content-Type": "text/html" } }),
    } as unknown as CursosEnv["ASSETS"];
    const get = (path: string, headers: Record<string, string> = {}) =>
      quiet(() => cursosWorker.fetch(new Request(`https://cursos.diar.ia.br${path}`, { headers }), e));
    const login = await get(`/?${Q}`);
    assert.equal(login.status, 303);
    const target = login.headers.get("Location")!;
    assert.match(target, /^\/\?c=\d+$/);
    assert.match(await (await get(target)).text(), /<body><p role="alert" id="cookie-bloqueado"/);
    assert.doesNotMatch(await (await get(target, { Cookie: cookiePair(login) })).text(), /cookie-bloqueado/);
    assert.doesNotMatch(await (await get("/")).text(), /cookie-bloqueado/);
  });

  it("e-mail não confirmado segue no teaser, sem redirect", async () => {
    const res = await quiet(() => cursosWorker.fetch(new Request(`https://cursos.diar.ia.br/?${Q}`), env()));
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "teaser");
  });
});

describe("#16371: leaderboard, 303 + cookie", () => {
  const env = () =>
    ({ POLL: makeTrackedKv(), POLL_SECRET: SECRET, ADMIN_SECRET: "a", ALLOWED_ORIGINS: "*" }) as unknown as PollEnv;

  it("link já enviado (formato antigo) e o novo redirecionam sem e-mail na Location", async (t) => {
    // O Worker não recebe `now`: sem fixar, o formato antigo vence no relógio real (#17780).
    t.mock.method(Date, "now", () => SETNAME_LEGACY_SIG_UNTIL - 86_400_000);
    const e = env();
    await e.POLL.put(`score:${EMAIL}`, JSON.stringify({ total: 1, correct: 1 }));
    const legacy = createHmac("sha256", SECRET).update(`setname:${EMAIL}`).digest("hex");
    for (const sig of [legacy, await signSetName(SECRET, "diaria", EMAIL, "proven")]) {
      const res = await quiet(() =>
        pollWorker.fetch(new Request(`https://eia.diar.ia.br/leaderboard/2026-12?${Q}&sig=${sig}&v=1`), e),
      );
      assert.equal(res.status, 303);
      assert.equal(res.headers.get("Location"), "/leaderboard/2026-12?v=1");
      assert.match(res.headers.get("Set-Cookie")!, /^__Host-diaria_lb_id=.*HttpOnly; Secure; SameSite=Lax$/);
      const clean = await quiet(() =>
        pollWorker.fetch(
          new Request("https://eia.diar.ia.br/leaderboard/2026-12?v=1", { headers: { Cookie: cookiePair(res) } }),
          e,
        ),
      );
      const body = await clean.text();
      assert.equal(clean.status, 200);
      // Identificada: o form de apelido aparece, sem GTM e sem cache.
      assert.match(body, /set-name/);
      assert.doesNotMatch(body, /googletagmanager\.com/);
      assert.match(clean.headers.get("Cache-Control")!, /no-store/);
      assert.match(clean.headers.get("Vary")!, /Cookie/);
    }
  });

  it("#16821: cada brand tem seu cookie; o da diaria não deixa a da clarice sem GTM", async () => {
    const e = env();
    const sig = await signSetName(SECRET, "clarice", EMAIL, "proven");
    const res = await quiet(() =>
      pollWorker.fetch(new Request(`https://eia.diar.ia.br/leaderboard?brand=clarice&${Q}&sig=${sig}`), e),
    );
    assert.equal(res.status, 303);
    assert.ok(cookiePair(res).startsWith(`${LEADERBOARD_ID_COOKIE}_clarice=`));
    const other = await quiet(() =>
      pollWorker.fetch(new Request("https://eia.diar.ia.br/leaderboard", { headers: { Cookie: cookiePair(res) } }), e),
    );
    assert.match(await other.text(), /googletagmanager\.com/);
  });

  it("assinatura inválida não redireciona nem grava cookie; cookie forjado não identifica", async () => {
    const e = env();
    await e.POLL.put(`score:${EMAIL}`, JSON.stringify({ total: 1 }));
    const res = await quiet(() =>
      pollWorker.fetch(new Request(`https://eia.diar.ia.br/leaderboard/2026-12?${Q}&sig=abc`), e),
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("Set-Cookie"), null);
    const forged = await quiet(() =>
      pollWorker.fetch(
        new Request("https://eia.diar.ia.br/leaderboard/2026-12", {
          headers: { Cookie: `${LEADERBOARD_ID_COOKIE}=${encodeURIComponent(`${Q}&sig=abc`)}` },
        }),
        e,
      ),
    );
    assert.doesNotMatch(await forged.text(), /name="email"/);
  });
});

describe("#16371: retrospectiva, 303 + cookie", () => {
  const TOKEN = "a".repeat(32);
  const env = () => ({ ARTICLES: makeTrackedKv(), ALLOWLIST: makeTrackedKv() }) as never;

  /** Env em que o token resolve e o e-mail apoia. */
  const envApoiador = async () => {
    const e = { ARTICLES: makeTrackedKv(), ALLOWLIST: makeTrackedKv() };
    await e.ALLOWLIST.put(`apoiotoken:${TOKEN}`, EMAIL);
    await e.ALLOWLIST.put("emails", JSON.stringify([EMAIL]));
    return e as never;
  };

  it("`?t=` e `?email=` válidos saem da URL e o cookie devolve a identidade", async () => {
    for (const q of [`t=${TOKEN}`, Q]) {
      const e = await envApoiador();
      const res = await quiet(() =>
        retrospectivaWorker.fetch(new Request(`https://retrospectiva.diar.ia.br/2611?${q}&utm_source=x`), e),
      );
      assert.equal(res.status, 303, q);
      assert.match(res.headers.get("Location")!, /^\/2611\?utm_source=x&c=\d+$/);
      assert.ok(cookiePair(res).startsWith(`${RETRO_ID_COOKIE}=`));
    }
  });

  it("#16821: credencial inválida não grava cookie nem substitui o bom", async () => {
    const e = await envApoiador();
    const Cookie = `${RETRO_ID_COOKIE}=${encodeURIComponent(Q)}`;
    const urls = [
      `/2611?t=${"b".repeat(32)}`,
      "/2611?t=quebrado",
      "/2611?email=outra%40example.com",
      "/manual-de-bolso/2611?email=outra%40example.com",
      "/atualiza-ai/261201?email=outra%40example.com",
    ];
    for (const path of urls) {
      const res = await quiet(() =>
        retrospectivaWorker.fetch(new Request(`https://retrospectiva.diar.ia.br${path}`, { headers: { Cookie } }), e),
      );
      assert.notEqual(res.status, 303, path);
      assert.equal(res.headers.get("Set-Cookie"), null, path);
      assert.match(res.headers.get("Cache-Control")!, /no-store/, path);
      assert.equal(res.headers.get("Referrer-Policy"), "no-referrer", path);
      assert.doesNotMatch(await res.text(), /googletagmanager\.com/, path);
    }
  });

  it("#16821: no gate de cadastro, só grava o e-mail que o Kit confirma", async () => {
    const original = globalThis.fetch;
    let state = "cancelled";
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ subscribers: [{ state, email_address: EMAIL }] }), {
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch;
    try {
      const e = { ARTICLES: makeTrackedKv(), KIT_API_KEY: "k" } as never;
      const get = () =>
        quiet(() => retrospectivaWorker.fetch(new Request(`https://retrospectiva.diar.ia.br/2025?${Q}`), e));
      assert.equal((await get()).headers.get("Set-Cookie"), null);
      state = "active";
      const ok = await get();
      assert.equal(ok.status, 303);
      assert.ok(cookiePair(ok).startsWith(`${RETRO_ID_COOKIE}=`));
    } finally {
      globalThis.fetch = original;
    }
  });

  it("#16821: URL limpa sem o cookie avisa que o navegador bloqueou", async () => {
    const e = await envApoiador();
    const get = (path: string, headers: Record<string, string> = {}) =>
      quiet(() => retrospectivaWorker.fetch(new Request(`https://retrospectiva.diar.ia.br${path}`, { headers }), e));
    const login = await get(`/2611?t=${TOKEN}`);
    const target = login.headers.get("Location")!;
    assert.match(await (await get(target)).text(), /id="cookie-bloqueado"/);
    assert.doesNotMatch(await (await get(target, { Cookie: cookiePair(login) })).text(), /cookie-bloqueado/);
    // Link salvo ou repassado depois: o marcador venceu.
    const old = Math.floor(Date.now() / 60_000) - 60;
    assert.doesNotMatch(await (await get(`/2611?c=${old}`)).text(), /cookie-bloqueado/);
    assert.doesNotMatch(await (await get("/2611")).text(), /cookie-bloqueado/);
  });

  it("URL limpa com cookie responde como a URL com o e-mail respondia; `?entrar=1` mostra o form", async () => {
    const Cookie = `${RETRO_ID_COOKIE}=${encodeURIComponent(Q)}`;
    const get = (path: string, headers: Record<string, string> = {}) =>
      quiet(() => retrospectivaWorker.fetch(new Request(`https://retrospectiva.diar.ia.br${path}`, { headers }), env()));
    const anon = await (await get("/manual-de-bolso/2611")).text();
    const identified = await get("/manual-de-bolso/2611", { Cookie });
    assert.notEqual(await identified.text(), anon);
    assert.equal(identified.headers.get("Cache-Control"), "private, no-store");
    assert.equal(await (await get("/manual-de-bolso/2611?entrar=1", { Cookie })).text(), anon);
  });

  it("o PDF não redireciona", async () => {
    const res = await quiet(() =>
      retrospectivaWorker.fetch(new Request(`https://retrospectiva.diar.ia.br/manual-de-bolso/2611.pdf?${Q}`), env()),
    );
    assert.notEqual(res.status, 303);
  });
});
