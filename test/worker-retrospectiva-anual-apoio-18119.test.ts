/**
 * test/worker-retrospectiva-anual-apoio-18119.test.ts (#18119)
 *
 * `/2026` abre só para apoiadores (mesma allowlist das mensais);
 * `/aniversario2026` segue com cadastro grátis. Toda falha é fechada: o texto
 * completo nunca sai sem allowlist legível contendo o e-mail.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import worker, { handleGet, type Env } from "../workers/retrospectiva/src/index.ts";
import { resolveEntradaAlvo } from "../workers/retrospectiva/src/entrada.ts";
import {
  renderCycleNotFound,
  renderEmailForm,
  renderPaywall,
  renderTeaserWithPaywall,
  renderUseEmailLink,
} from "../workers/retrospectiva/src/render-mensal.ts";
import { isApoioGatedPath } from "../scripts/lib/shared/apoio-gate-token.ts";
import { annualGateCheck } from "../scripts/build-annual-page.ts";

const COMPLETO = "<html><body>TEXTO COMPLETO DA ANUAL</body></html>";
const TRECHO = "<html><head><title>Retrospectiva 2026</title></head><body><p>primeiro tema</p></body></html>";
const BASE = "https://retrospectiva.diar.ia.br";
const TOKEN = "a".repeat(32);

interface Opts {
  allowlist?: string | null;
  allowlistThrows?: boolean;
  semBinding?: boolean;
  semTrecho?: boolean;
}

function makeEnv(opts: Opts = {}): Env {
  const articles = new Map([
    ["article:2026", COMPLETO],
    ["article:aniversario2026", COMPLETO],
  ]);
  if (!opts.semTrecho) articles.set("article:2026:teaser", TRECHO);
  const env: Record<string, unknown> = {
    ARTICLES: { async get(k: string) { return articles.get(k) ?? null; } },
    KIT_API_KEY: "key",
    APOIO_GATE_ACCEPT_EMAIL: "true",
  };
  if (!opts.semBinding) {
    env.ALLOWLIST = {
      async get(k: string) {
        if (opts.allowlistThrows) throw new Error("KV fora do ar");
        if (k === "emails") return opts.allowlist === undefined ? JSON.stringify(["apoia@example.com"]) : opts.allowlist;
        return k === `apoiadorconteudo:${TOKEN}` ? "apoia@example.com" : null;
      },
    };
  }
  return env as unknown as Env;
}

/** Kit que confirma qualquer e-mail como assinante ativo. */
const kitAtivo = (async (url: string | URL) => {
  const email = new URL(String(url)).searchParams.get("email_address") ?? "";
  return new Response(JSON.stringify({ subscribers: [{ email_address: email, state: "active" }] }), { status: 200 });
}) as unknown as typeof fetch;

const get = (path: string, env: Env) => handleGet(new Request(`${BASE}${path}`), env, kitAtivo);
const corpo = async (path: string, env: Env) => (await get(path, env)).text();

describe("#18119 — /2026 com a trava de apoio", () => {
  it("apoiador (e-mail ou link mágico) recebe o texto completo", async () => {
    assert.equal(await corpo("/2026?email=apoia@example.com", makeEnv()), COMPLETO);
    assert.equal(await corpo(`/2026?t=${TOKEN}`, makeEnv()), COMPLETO);
  });

  it("assinante ativo que não apoia recebe trecho e chamada de apoio, marcados como pagos", async () => {
    for (const path of ["/2026", "/2026?email=assinante@example.com"]) {
      const body = await corpo(path, makeEnv());
      assert.ok(!body.includes("TEXTO COMPLETO"), path);
      assert.match(body, /primeiro tema/);
      assert.match(body, /id="retrospectiva-paywall"/);
      assert.match(body, /Retrospectiva 2026 completa/);
      assert.doesNotMatch(body, /Retrospectiva do Mês completa|retrospectiva-signup/);
      assert.match(body, /apoia\.se\/diaria\?[^"]*utm_campaign=retrospectiva-anual-2026/);
      const jsonLd = JSON.parse(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(body)![1]);
      assert.equal(jsonLd.isAccessibleForFree, false);
      assert.equal(jsonLd.hasPart.cssSelector, "#retrospectiva-paywall");
    }
  });

  const falhas: Array<[string, Opts]> = [
    ["sem binding ALLOWLIST", { semBinding: true }],
    ["allowlist ausente", { allowlist: null }],
    ["allowlist corrompida", { allowlist: "{nao-e-json" }],
    ["KV da allowlist com erro", { allowlistThrows: true }],
    ["sem trecho no KV", { allowlist: null, semTrecho: true }],
  ];
  for (const [nome, opts] of falhas) {
    it(`fail-closed: ${nome}`, async () => {
      for (const q of ["", "?email=apoia@example.com", `?t=${TOKEN}`]) {
        const body = await corpo(`/2026${q}`, makeEnv(opts));
        assert.ok(!body.includes("TEXTO COMPLETO"), `${nome} ${q}`);
        assert.match(body, /apoi/i);
      }
    });
  }

  it("trecho sem </body> cai no paywall seco, e ARTICLES com erro nunca serve a edição", async () => {
    const env = makeEnv();
    env.ARTICLES = {
      async get(k: string) {
        if (k.endsWith(":teaser")) return "<html>sem fechamento";
        return COMPLETO;
      },
    } as unknown as KVNamespace;
    const seco = await corpo("/2026", env);
    assert.ok(!seco.includes("TEXTO COMPLETO"));
    assert.match(seco, /exclusiva para apoiadores/);
    env.ARTICLES = { async get() { throw new Error("KV fora do ar"); } } as unknown as KVNamespace;
    const res = await get("/2026?email=apoia@example.com", env);
    assert.equal(res.status, 404);
    assert.ok(!(await res.text()).includes("TEXTO COMPLETO"));
  });

  it("fail-closed também pelo fetch do Worker", async () => {
    const res = await worker.fetch(new Request(`${BASE}/2026`), makeEnv({ allowlistThrows: true }));
    assert.ok(!(await res.text()).includes("TEXTO COMPLETO"));
  });

  it("link mágico pedido na página: POST em /2026 usa a allowlist das mensais", () => {
    assert.deepEqual(resolveEntradaAlvo("/2026"), {
      path: "/2026",
      allowlistKey: "emails",
      conteudoKey: "article:2026",
    });
    assert.equal(resolveEntradaAlvo("/aniversario2026"), null);
    assert.equal(isApoioGatedPath("/2026"), true);
    assert.equal(isApoioGatedPath("/aniversario2026"), false);
    assert.equal(isApoioGatedPath("/2025"), false);
  });

  it("telas da anual não se apresentam como Retrospectiva do Mês", () => {
    for (const html of [renderPaywall("2026"), renderEmailForm("2026", true), renderUseEmailLink("2026")]) {
      assert.match(html, /A Retrospectiva 2026 faz parte/);
      assert.match(html, /R\$10\/mês/);
      assert.doesNotMatch(html, /Retrospectiva do Mês|[Aa]rtigo/);
    }
    assert.match(renderPaywall("2026"), /<h1>Esta retrospectiva é exclusiva para apoiadores/);
    assert.match(renderEmailForm("2026"), />Acessar retrospectiva</);
    assert.match(renderPaywall("2607"), /<h1>Este artigo é exclusivo para apoiadores/);
    assert.match(renderEmailForm("2607"), /<h1>Artigo exclusivo para apoiadores<\/h1>[\s\S]*>Acessar artigo</);
    assert.match(renderUseEmailLink("2607"), /<h1>Artigo exclusivo para apoiadores<\/h1>/);
    assert.match(renderTeaserWithPaywall(TRECHO, "2607"), /Retrospectiva do Mês completa/);
    assert.match(renderCycleNotFound("2026"), /2026/);
  });
});

describe("#18119 — /2026 pelo worker.fetch com ?email= desligado (como em produção)", () => {
  const TOKEN_FORA = "b".repeat(32);

  function envProducao(): Env {
    const env = makeEnv() as unknown as Record<string, unknown>;
    env.APOIO_GATE_ACCEPT_EMAIL = "false";
    env.ALLOWLIST = {
      async get(k: string) {
        if (k === "emails") return JSON.stringify(["apoia@example.com"]);
        if (k === `apoiadorconteudo:${TOKEN}`) return "apoia@example.com";
        return k === `apoiadorconteudo:${TOKEN_FORA}` ? "fora@example.com" : null;
      },
    };
    return env as unknown as Env;
  }

  const abre = (path: string, cookie?: string) =>
    worker.fetch(new Request(`${BASE}${path}`, cookie ? { headers: { Cookie: cookie } } : undefined), envProducao());
  const cookieDe = (res: Response) => (res.headers.get("Set-Cookie") ?? "").split(";")[0];

  function soTrecho(body: string, msg: string) {
    assert.ok(!body.includes("TEXTO COMPLETO"), msg);
    assert.match(body, /primeiro tema/, msg);
    assert.match(body, /id="retrospectiva-paywall"/, msg);
  }

  it("?email= de apoiador leva a 303 para a URL limpa, sem acesso", async () => {
    const res = await abre("/2026?email=apoia@example.com");
    assert.equal(res.status, 303);
    assert.equal(res.headers.get("Location"), "/2026");
    assert.equal(res.headers.get("Set-Cookie"), null);
    soTrecho(await (await abre("/2026")).text(), "URL limpa");
  });

  it("cookie antigo de cadastro (e-mail) mostra só o trecho", async (t) => {
    t.mock.method(globalThis, "fetch", kitAtivo);
    for (const email of ["assinante@example.com", "apoia@example.com"]) {
      const login = await abre(`/aniversario2026?email=${email}`);
      assert.equal(login.status, 303, email);
      const cookie = cookieDe(login);
      assert.match(cookie, /^__Host-diaria_retro_id=.*email/, email);
      soTrecho(await (await abre("/2026", cookie)).text(), email);
    }
  });

  it("?t= de apoiador vira cookie e depois mostra o texto completo", async () => {
    const res = await abre(`/2026?t=${TOKEN}`);
    assert.equal(res.status, 303);
    assert.doesNotMatch(res.headers.get("Location")!, /[?&]t=/);
    const cookie = cookieDe(res);
    assert.match(cookie, /^__Host-diaria_retro_id=/);
    assert.equal(await (await abre(res.headers.get("Location")!, cookie)).text(), COMPLETO);
  });

  it("?t= de quem está fora da allowlist mostra só o trecho", async () => {
    const res = await abre(`/2026?t=${TOKEN_FORA}`);
    assert.equal(res.status, 303);
    soTrecho(await (await abre(res.headers.get("Location")!, cookieDe(res))).text(), "token fora");
  });
});

describe("#18119 — /aniversario2026 não muda", () => {
  it("assinante ativo lê completo, mesmo sem allowlist", async () => {
    assert.equal(await corpo("/aniversario2026?email=a@example.com", makeEnv({ semBinding: true })), COMPLETO);
  });

  it("sem e-mail: tela de cadastro, sem paywall de apoio", async () => {
    const body = await corpo("/aniversario2026", makeEnv());
    assert.ok(!body.includes("TEXTO COMPLETO"));
    assert.doesNotMatch(body, /retrospectiva-paywall|apoia\.se/);
  });
});

describe("#18119 — build-annual-page diz qual trava conferir", () => {
  it("janeiro de 2026 é apoio; aniversário é cadastro", () => {
    assert.deepEqual(annualGateCheck("2026-janeiro"), { gate: "apoio", marcador: 'id="retrospectiva-paywall"' });
    assert.deepEqual(annualGateCheck("2026-aniversario"), {
      gate: "cadastro",
      marcador: 'id="retrospectiva-signup"',
    });
  });
});
