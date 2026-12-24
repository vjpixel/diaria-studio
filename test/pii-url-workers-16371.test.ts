/**
 * #16371: e-mail e assinatura que chegam pela URL não vão para analytics,
 * `Referer` nem log.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { renderAnalyticsHead } from "../scripts/lib/shared/seo-meta.ts";
import {
  carriesIdentity,
  hardenIdentityResponse,
  logRequestWithoutIdentity,
  stripGtmLoader,
} from "../scripts/lib/shared/identity-request.ts";
import { redactEmails, redactPii } from "../scripts/lib/shared/redact-pii.ts";
import { extractUrl } from "../scripts/dump-worker-logs.ts";
import cursosWorker, { type Env as CursosEnv } from "../workers/cursos/src/index.ts";
import pollWorker, { type Env as PollEnv } from "../workers/poll/src/index.ts";
import retrospectivaWorker from "../workers/retrospectiva/src/index.ts";
import reativarWorker, { activateSubscriptionKit } from "../workers/reativar/src/index.ts";
import formWorker from "../workers/onboarding-form/src/index.ts";
import { makeTrackedKv } from "./_helpers/make-tracked-kv.ts";

const PAGE = `<!doctype html><head>${renderAnalyticsHead()}</head><body>ok</body>`;
const EMAIL = "leitora@example.com";
const Q = `email=${encodeURIComponent(EMAIL)}`;

async function captureLogs(run: () => unknown): Promise<string> {
  const original = { log: console.log, warn: console.warn, error: console.error };
  const lines: string[] = [];
  const push = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
  console.log = console.warn = console.error = push;
  try {
    await run();
  } finally {
    Object.assign(console, original);
  }
  return lines.join("\n");
}

describe("#16371: GTM fora das respostas com identidade na URL", () => {
  it("detecta e-mail e assinatura, e não URL comum", () => {
    for (const q of [Q, "sig=abc", "EMAIL=x", `ref=${encodeURIComponent(EMAIL)}`]) {
      assert.equal(carriesIdentity(new URL(`https://x.test/?${q}`)), true, q);
    }
    assert.equal(carriesIdentity(new URL("https://x.test/?utm_source=newsletter&edition=261201")), false);
    assert.equal(carriesIdentity(new URL("https://x.test/?t=abc"), ["t"]), true);
  });

  it("stripGtmLoader tira o container e preserva o resto", () => {
    const out = stripGtmLoader(`${PAGE}<script>var a = 1;</script>`);
    assert.doesNotMatch(out, /googletagmanager\.com/);
    assert.match(out, /var a = 1;/);
    assert.match(out, /<body>ok<\/body>/);
  });

  it("sem identidade a resposta sai intacta; redirect com identidade ganha Referrer-Policy", async () => {
    const res = new Response(PAGE, { headers: { "Content-Type": "text/html" } });
    assert.equal(await hardenIdentityResponse(new Request("https://x.test/"), res), res);
    const redirect = await hardenIdentityResponse(
      new Request(`https://x.test/?${Q}`),
      Response.redirect("https://x.test/y", 302),
    );
    assert.equal(redirect.status, 302);
    assert.equal(redirect.headers.get("Location"), "https://x.test/y");
    assert.equal(redirect.headers.get("Referrer-Policy"), "no-referrer");
  });

  it("cursos: `?email=` sai sem GTM; acesso normal segue medido", async () => {
    const env = {
      CURSOS_SUBSCRIBERS: makeTrackedKv(),
      ASSETS: {
        fetch: async () => new Response(PAGE, { headers: { "Content-Type": "text/html; charset=utf-8", ETag: '"a"' } }),
      },
    } as unknown as CursosEnv;
    let withEmail!: Response;
    let plain!: Response;
    await captureLogs(async () => {
      withEmail = await cursosWorker.fetch(new Request(`https://cursos.diar.ia.br/?${Q}`), env);
      plain = await cursosWorker.fetch(new Request("https://cursos.diar.ia.br/"), env);
    });
    assert.doesNotMatch(await withEmail.text(), /googletagmanager\.com/);
    assert.equal(withEmail.headers.get("Referrer-Policy"), "no-referrer");
    assert.equal(withEmail.headers.get("ETag"), null);
    assert.match(await plain.text(), /googletagmanager\.com/);
    assert.equal(plain.headers.get("Referrer-Policy"), "strict-origin-when-cross-origin"); // #16389
  });

  it("poll: leaderboard e jogo com e-mail na URL saem sem GTM", async () => {
    const env = {
      POLL: makeTrackedKv(),
      POLL_SECRET: "poll-secret",
      ADMIN_SECRET: "admin-secret",
      ALLOWED_ORIGINS: "*",
    } as unknown as PollEnv;
    for (const path of ["/leaderboard/2026-12", "/jogar"]) {
      let plain!: Response;
      let identified!: Response;
      await captureLogs(async () => {
        plain = await pollWorker.fetch(new Request(`https://eia.diar.ia.br${path}`), env);
        identified = await pollWorker.fetch(new Request(`https://eia.diar.ia.br${path}?${Q}&sig=abc`), env);
      });
      assert.match(await plain.text(), /googletagmanager\.com/, path);
      assert.doesNotMatch(await identified.text(), /googletagmanager\.com/, path);
      assert.equal(identified.headers.get("Referrer-Policy"), "no-referrer", path);
    }
  });

  it("retrospectiva: o token de apoio na URL também conta", async () => {
    let res!: Response;
    await captureLogs(async () => {
      res = await retrospectivaWorker.fetch(new Request("https://retrospectiva.diar.ia.br/?t=abc"), {
        ARTICLES: makeTrackedKv(),
      } as never);
    });
    assert.equal(res.headers.get("Referrer-Policy"), "no-referrer");
  });
});

describe("#16371: log sem e-mail nem assinatura", () => {
  it("o log estruturado guarda só evento, caminho e utm_*", async () => {
    const out = await captureLogs(() =>
      logRequestWithoutIdentity(
        "teste",
        new Request(`https://reativar.diar.ia.br/?${Q}&t=tok123&sig=abc&utm_source=brevo&utm_campaign=c-20261223`),
      ),
    );
    const line = JSON.parse(out);
    assert.deepEqual(line, {
      message: "GET https://reativar.diar.ia.br/?utm_source=brevo&utm_campaign=c-20261223",
      event: "teste",
      utm_source: "brevo",
      utm_campaign: "c-20261223",
    });
    assert.equal(extractUrl({ source: { message: out } }), "https://reativar.diar.ia.br/?utm_source=brevo&utm_campaign=c-20261223");
  });

  it("do Referer só entra o host", async () => {
    const out = await captureLogs(() =>
      logRequestWithoutIdentity(
        "teste",
        new Request("https://x.test/", { headers: { Referer: `https://origem.test/p?${Q}` } }),
      ),
    );
    assert.equal(JSON.parse(out).referrer_host, "origem.test");
    assert.doesNotMatch(out, /leitora/);
  });

  it("poll e cursos logam a requisição sem identidade", async () => {
    const calls: Array<[{ fetch: (r: Request, e: never) => Promise<Response> }, unknown, string]> = [
      [pollWorker as never, { POLL: makeTrackedKv(), POLL_SECRET: "s", ADMIN_SECRET: "a" }, "https://eia.diar.ia.br/jogar"],
      [cursosWorker as never, { CURSOS_SUBSCRIBERS: makeTrackedKv(), ASSETS: { fetch: async () => new Response("ok") } }, "https://cursos.diar.ia.br/"],
    ];
    for (const [worker, env, base] of calls) {
      const out = await captureLogs(() => worker.fetch(new Request(`${base}?${Q}&sig=abc123`), env as never));
      assert.doesNotMatch(out, /leitora|abc123/, base);
      assert.match(out, /_request"/, base);
    }
  });

  it("e-mail dentro de um utm_* é redigido", async () => {
    const out = await captureLogs(() =>
      logRequestWithoutIdentity("teste", new Request(`https://x.test/?utm_content=${encodeURIComponent(EMAIL)}`)),
    );
    assert.doesNotMatch(out, /leitora/);
  });

  it("reativar e formulário logam a requisição sem identidade e mandam no-referrer", async () => {
    const calls: Array<[typeof reativarWorker, unknown, string]> = [
      [reativarWorker, {}, `https://reativar.diar.ia.br/?${Q}&t=tok123`],
      [formWorker as never, { ONBOARDING_FORM: makeTrackedKv() }, `https://formulario.diar.ia.br/?${Q}&sig=abc123`],
    ];
    for (const [worker, env, url] of calls) {
      let res!: Response;
      const out = await captureLogs(async () => {
        res = await worker.fetch(new Request(url), env as never);
      });
      assert.doesNotMatch(out, /leitora|tok123|abc123/);
      assert.match(out, /_request"/);
      if (res.status !== 503) assert.equal(res.headers.get("Referrer-Policy"), "no-referrer");
    }
  });

  it("erro do Kit que ecoa o e-mail é redigido antes do log", async () => {
    const fetchImpl = (async () =>
      new Response(`{"errors":["${EMAIL} is invalid"]}`, { status: 422 })) as typeof fetch;
    const out = await captureLogs(() => activateSubscriptionKit({ KIT_API_KEY: "k" } as never, EMAIL, fetchImpl));
    assert.match(out, /reativar_kit_non_2xx/);
    assert.match(out, /email redigido/);
    assert.doesNotMatch(out, /leitora/);
  });

  it("redactEmails cobre a forma codificada e preserva datas", () => {
    assert.equal(redactEmails("x a%40example.com y"), "x [email redigido] y");
    assert.equal(redactEmails("c-20261223"), "c-20261223");
    assert.doesNotMatch(redactPii("falhou para leitora@example.com"), /leitora/);
  });

  for (const worker of ["reativar", "onboarding-form", "retrospectiva", "poll", "cursos"]) {
    it(`${worker}: wrangler.toml sem log de invocação nem query string`, () => {
      const toml = readFileSync(new URL(`../workers/${worker}/wrangler.toml`, import.meta.url), "utf8");
      assert.match(toml, /^\[observability\.logs\]\nenabled = true\ninvocation_logs = false$/m);
      assert.match(toml, /^redact_query_string = true$/m);
    });
  }
});
