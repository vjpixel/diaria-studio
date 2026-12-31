/**
 * test/worker-retrospectiva-gate-apoio.test.ts (#3940)
 *
 * Teste de regressão do gate do artigo mensal (`workers/artigo-mensal/`):
 *   - `src/gate.ts` — lógica pura de decisão (normalize/parse/isAllowed/decide)
 *   - `src/index.ts` — `handleGet` fiado com um KV mock (Map em memória),
 *     mesmo padrão de `test/worker-draft.test.ts` (sem wrangler/unstable_dev).
 *
 * Casos centrais exigidos pelo dispatch (#3940):
 *   1. apoiador Mantenedor R$25+ (mockado): e-mail na allowlist + artigo no KV → artigo completo.
 *   2. R$5 (mockado fora da allowlist, "amigo" não qualifica) → paywall.
 *   3. não-apoiador (mockado fora da allowlist) → paywall.
 *   4. e-mail ausente/inválido → fail-closed (form de e-mail, NUNCA o artigo).
 *   5. allowlist KV corrompida/indisponível → fail-closed (paywall), mesmo
 *      que o e-mail "pareça" válido.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  normalizeEmail,
  parseAllowlist,
  isEmailAllowed,
  decideApoioGate,
} from "../workers/retrospectiva/src/gate-apoio.ts";
import { handleGet, type Env } from "../workers/retrospectiva/src/index.ts";

// ── gate.ts — funções puras ─────────────────────────────────────────────────

describe("normalizeEmail (#3940)", () => {
  it("trim + lowercase", () => {
    assert.equal(normalizeEmail("  Foo@Bar.COM  "), "foo@bar.com");
  });
  it("null/undefined → string vazia", () => {
    assert.equal(normalizeEmail(null), "");
    assert.equal(normalizeEmail(undefined), "");
  });
  it("string vazia → string vazia", () => {
    assert.equal(normalizeEmail(""), "");
  });
});

describe("parseAllowlist (#3940) — fail-closed em qualquer ambiguidade", () => {
  it("JSON válido de array de strings → array normalizado", () => {
    assert.deepEqual(parseAllowlist('["Foo@Bar.com", "baz@qux.com"]'), [
      "foo@bar.com",
      "baz@qux.com",
    ]);
  });
  it("null/undefined/string vazia → null (fail-closed)", () => {
    assert.equal(parseAllowlist(null), null);
    assert.equal(parseAllowlist(undefined), null);
    assert.equal(parseAllowlist(""), null);
  });
  it("JSON inválido → null (fail-closed)", () => {
    assert.equal(parseAllowlist("{not valid json"), null);
  });
  it("JSON válido mas não-array (objeto) → null (fail-closed)", () => {
    assert.equal(parseAllowlist('{"foo":"bar"}'), null);
  });
  it("array com elemento não-string → null (fail-closed, nunca allowlist parcial)", () => {
    assert.equal(parseAllowlist('["foo@bar.com", 123]'), null);
  });
  it("array vazio → [] (válido, mas ninguém qualifica)", () => {
    assert.deepEqual(parseAllowlist("[]"), []);
  });
});

describe("isEmailAllowed (#3940)", () => {
  it("e-mail presente na allowlist → true", () => {
    assert.equal(isEmailAllowed("foo@bar.com", ["foo@bar.com"]), true);
  });
  it("comparação é case/whitespace-insensitive (normaliza os dois lados)", () => {
    assert.equal(isEmailAllowed("  FOO@Bar.com  ", ["foo@bar.com"]), true);
  });
  it("e-mail ausente da allowlist → false", () => {
    assert.equal(isEmailAllowed("naoapoia@bar.com", ["foo@bar.com"]), false);
  });
  it("allowlist null (KV indisponível/corrompida) → SEMPRE false, fail-closed", () => {
    assert.equal(isEmailAllowed("foo@bar.com", null), false);
  });
  it("e-mail vazio/null → false mesmo com allowlist válida", () => {
    assert.equal(isEmailAllowed("", ["foo@bar.com"]), false);
    assert.equal(isEmailAllowed(null, ["foo@bar.com"]), false);
    assert.equal(isEmailAllowed(undefined, ["foo@bar.com"]), false);
  });
  it("allowlist vazia ([]) → false pra qualquer e-mail", () => {
    assert.equal(isEmailAllowed("foo@bar.com", []), false);
  });
});

describe("decideApoioGate (#3940)", () => {
  it("e-mail ausente → no_email", () => {
    assert.deepEqual(decideApoioGate(null, ["foo@bar.com"]), { state: "no_email" });
    assert.deepEqual(decideApoioGate("", ["foo@bar.com"]), { state: "no_email" });
  });
  it("e-mail presente mas fora da allowlist → not_backer", () => {
    assert.deepEqual(decideApoioGate("naoapoia@bar.com", ["foo@bar.com"]), { state: "not_backer" });
  });
  it("e-mail presente e na allowlist → allowed", () => {
    assert.deepEqual(decideApoioGate("foo@bar.com", ["foo@bar.com"]), { state: "allowed" });
  });
  it("e-mail presente mas allowlist null (fail-closed) → not_backer, NUNCA allowed", () => {
    assert.deepEqual(decideApoioGate("foo@bar.com", null), { state: "not_backer" });
  });
});

// `extractCycle` saiu no #7658: a resolução do path virou
// `classifyRetrospectivaPath` (`scripts/lib/shared/retrospectiva-path.ts`),
// compartilhada com os publishers e testada em
// `test/retrospectiva-path-7658.test.ts`. O ciclo `YYMM-MM` deixou de ser
// path público — virou `/AAMM`.


// ── handleGet — fiado com KV mock (Map em memória) ──────────────────────────

type MockKV = Map<string, string>;

function makeEnv(articles: MockKV, allowlistRaw: string | null): Env {
  return {
    ARTICLES: {
      async get(key: string): Promise<string | null> {
        return articles.get(key) ?? null;
      },
    },
    ALLOWLIST: {
      async get(_key: string): Promise<string | null> {
        return allowlistRaw;
      },
    },
  } as unknown as Env;
}

const ARTICLE_HTML = "<html><body>Artigo completo de julho</body></html>";
const CYCLE = "2607"; // #7658: path público, não mais o ciclo YYMM-MM

describe("handleGet — cenário 1: apoiador Mantenedor (R$25+) passa (#3940)", () => {
  it("e-mail na allowlist + artigo no KV → 200 com o artigo completo", async () => {
    const articles: MockKV = new Map([[`article:${CYCLE}`, ARTICLE_HTML]]);
    const env = makeEnv(articles, JSON.stringify(["apoiador10@x.com"]));
    const res = await handleGet(new Request(`https://retrospectiva.diar.ia.br/${CYCLE}?email=apoiador10@x.com`), env);
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.equal(body, ARTICLE_HTML);
  });

  it("comparação de e-mail é case-insensitive", async () => {
    const articles: MockKV = new Map([[`article:${CYCLE}`, ARTICLE_HTML]]);
    const env = makeEnv(articles, JSON.stringify(["apoiador10@x.com"]));
    const res = await handleGet(
      new Request(`https://retrospectiva.diar.ia.br/${CYCLE}?email=APOIADOR10@X.COM`),
      env,
    );
    assert.equal(res.status, 200);
    assert.equal(await res.text(), ARTICLE_HTML);
  });
});

describe("handleGet — cenário 2: R$5 (\"amigo\", abaixo do gate) bate no paywall (#3940)", () => {
  it("e-mail de apoiador R$5 NÃO está na allowlist (build-apoiador-allowlist já filtrou) → paywall", async () => {
    // Simula o resultado de computeApoiadorAllowlist: um apoiador de R$5
    // ("amigo") nunca entra na allowlist — só chega até aqui quem já
    // qualificou no build. O worker não conhece valores, só a allowlist final.
    const articles: MockKV = new Map([[`article:${CYCLE}`, ARTICLE_HTML]]);
    const env = makeEnv(articles, JSON.stringify(["apoiador10@x.com"])); // amigo5@x.com de fora
    const res = await handleGet(new Request(`https://retrospectiva.diar.ia.br/${CYCLE}?email=amigo5@x.com`), env);
    assert.equal(res.status, 200); // paywall é 200 (página normal, não erro)
    const body = await res.text();
    assert.match(body, /exclusivo para apoiadores/i);
    assert.doesNotMatch(body, /Artigo completo de julho/);
  });
});

describe("handleGet — cenário 3: não-apoiador bate no paywall (#3940)", () => {
  it("e-mail nunca apoiou → paywall, nunca o artigo", async () => {
    const articles: MockKV = new Map([[`article:${CYCLE}`, ARTICLE_HTML]]);
    const env = makeEnv(articles, JSON.stringify(["apoiador10@x.com"]));
    const res = await handleGet(
      new Request(`https://retrospectiva.diar.ia.br/${CYCLE}?email=naoapoia@x.com`),
      env,
    );
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.match(body, /exclusivo para apoiadores/i);
    assert.match(body, /apoia\.se\/diaria/);
  });
});

describe("handleGet — cenário 4: e-mail ausente/inválido → fail-closed (#3940)", () => {
  // #7580 inverteu a PRIMEIRA TELA: era o formulário de e-mail, que pedia
  // credencial antes de dar qualquer motivo para se importar — e era o que via
  // quem chegava de busca ou de link compartilhado. Agora é o trecho (ou o
  // paywall seco, quando não há trecho no KV). O que NÃO mudou, e é o que estes
  // testes guardam: o artigo completo nunca aparece.
  it("sem ?email= → paywall (nunca o artigo); form de e-mail só em ?entrar", async () => {
    const articles: MockKV = new Map([[`article:${CYCLE}`, ARTICLE_HTML]]);
    const env = makeEnv(articles, JSON.stringify(["apoiador10@x.com"]));
    const res = await handleGet(new Request(`https://retrospectiva.diar.ia.br/${CYCLE}`), env);
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.doesNotMatch(body, /Artigo completo de julho/, "o artigo pago nunca sai sem gate");
    assert.match(body, /exclusivo para apoiadores/i, "sem :teaser no KV, cai no paywall seco");

    const comEntrar = await handleGet(new Request(`https://retrospectiva.diar.ia.br/${CYCLE}?entrar=1`), env);
    assert.match(await comEntrar.text(), /Digite o e-mail/i, "a porta do apoiador continua existindo");
  });

  it("#7580: com :teaser no KV, o não-apoiador recebe o trecho + bloco de conversão", async () => {
    const articles: MockKV = new Map([
      [`article:${CYCLE}`, ARTICLE_HTML],
      [`article:${CYCLE}:teaser`, "<html><body><p>começo do artigo</p></body></html>"],
    ]);
    const env = makeEnv(articles, JSON.stringify(["apoiador10@x.com"]));
    const body = await (await handleGet(new Request(`https://retrospectiva.diar.ia.br/${CYCLE}`), env)).text();
    assert.match(body, /começo do artigo/, "o trecho aparece");
    assert.match(body, /apoia\.se\/diaria/, "com o CTA de apoio");
    assert.doesNotMatch(body, /Artigo completo de julho/, "e o artigo pago continua fora");
  });

  it("?email= vazio → tratado como ausente (paywall, nunca o artigo)", async () => {
    const articles: MockKV = new Map([[`article:${CYCLE}`, ARTICLE_HTML]]);
    const env = makeEnv(articles, JSON.stringify(["apoiador10@x.com"]));
    const res = await handleGet(new Request(`https://retrospectiva.diar.ia.br/${CYCLE}?email=`), env);
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.doesNotMatch(body, /Artigo completo de julho/);
    assert.match(body, /exclusivo para apoiadores/i);
  });

  it("path sem ciclo (/) → índice público (#12032), nunca a edição completa, mesmo com e-mail válido", async () => {
    const articles: MockKV = new Map([[`article:${CYCLE}`, ARTICLE_HTML]]);
    const env = makeEnv(articles, JSON.stringify(["apoiador10@x.com"]));
    const res = await handleGet(new Request(`https://retrospectiva.diar.ia.br/?email=apoiador10@x.com`), env);
    assert.equal(res.status, 200);
    assert.ok(!(await res.text()).includes(ARTICLE_HTML), "o índice nunca serve conteúdo pago");
  });
});

describe("handleGet — cenário 5: allowlist KV corrompida/indisponível → fail-closed (#3940)", () => {
  it("KV ALLOWLIST retorna JSON corrompido → paywall, mesmo pro e-mail certo", async () => {
    const articles: MockKV = new Map([[`article:${CYCLE}`, ARTICLE_HTML]]);
    const env = makeEnv(articles, "{not valid json");
    const res = await handleGet(
      new Request(`https://retrospectiva.diar.ia.br/${CYCLE}?email=apoiador10@x.com`),
      env,
    );
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.match(body, /exclusivo para apoiadores/i);
    assert.doesNotMatch(body, /Artigo completo de julho/);
  });

  it("KV ALLOWLIST ausente (get retorna null) → paywall, nunca o artigo", async () => {
    const articles: MockKV = new Map([[`article:${CYCLE}`, ARTICLE_HTML]]);
    const env = makeEnv(articles, null);
    const res = await handleGet(
      new Request(`https://retrospectiva.diar.ia.br/${CYCLE}?email=apoiador10@x.com`),
      env,
    );
    assert.equal(res.status, 200);
    assert.match(await res.text(), /exclusivo para apoiadores/i);
  });

  it("KV ALLOWLIST.get lança exceção → paywall (nunca propaga erro/vaza conteúdo)", async () => {
    const articles: MockKV = new Map([[`article:${CYCLE}`, ARTICLE_HTML]]);
    const env: Env = {
      ARTICLES: {
        async get(key: string): Promise<string | null> {
          return articles.get(key) ?? null;
        },
      } as never,
      ALLOWLIST: {
        async get(): Promise<string | null> {
          throw new Error("KV indisponível (simulado)");
        },
      } as never,
    };
    const res = await handleGet(
      new Request(`https://retrospectiva.diar.ia.br/${CYCLE}?email=apoiador10@x.com`),
      env,
    );
    assert.equal(res.status, 200);
    assert.match(await res.text(), /exclusivo para apoiadores/i);
  });
});

describe("handleGet — allowed mas artigo ausente do KV → 404 dedicado, não paywall (#3940)", () => {
  it("e-mail na allowlist, mas ciclo sem artigo publicado → 404", async () => {
    const articles: MockKV = new Map(); // KV ARTICLES vazio
    const env = makeEnv(articles, JSON.stringify(["apoiador10@x.com"]));
    const res = await handleGet(
      new Request(`https://retrospectiva.diar.ia.br/${CYCLE}?email=apoiador10@x.com`),
      env,
    );
    assert.equal(res.status, 404);
    const body = await res.text();
    assert.match(body, /não encontrado/i);
    assert.doesNotMatch(body, /exclusivo para apoiadores/i); // não é o mesmo copy do paywall
  });

  it("KV ARTICLES.get lança exceção → também 404 (fail-soft, não crasheia)", async () => {
    const env: Env = {
      ARTICLES: {
        async get(): Promise<string | null> {
          throw new Error("KV indisponível (simulado)");
        },
      } as never,
      ALLOWLIST: {
        async get(): Promise<string | null> {
          return JSON.stringify(["apoiador10@x.com"]);
        },
      } as never,
    };
    const res = await handleGet(
      new Request(`https://retrospectiva.diar.ia.br/${CYCLE}?email=apoiador10@x.com`),
      env,
    );
    assert.equal(res.status, 404);
  });
});

describe("fetch handler — método != GET → 405 (#3940)", () => {
  // #16508: o POST num gate de apoio é o pedido do link e responde a página
  // neutra; os demais métodos, e o POST no gate de cadastro, seguem 405.
  it("PUT no gate de apoio e POST no de cadastro → 405", async () => {
    const worker = (await import("../workers/retrospectiva/src/index.ts")).default;
    const articles: MockKV = new Map([[`article:${CYCLE}`, ARTICLE_HTML]]);
    const env = makeEnv(articles, JSON.stringify(["apoiador10@x.com"]));
    for (const [path, method] of [[CYCLE, "PUT"], ["aniversario2026", "POST"]]) {
      const res = await worker.fetch(new Request(`https://retrospectiva.diar.ia.br/${path}`, { method }), env);
      assert.equal(res.status, 405, `${method} /${path}`);
    }
  });
});

describe("GET /sitemap.xml — sitemap vazio válido, não a página de paywall/form (#4546 achado lateral)", () => {
  it("200 XML listando os ciclos COM trecho (#7580; era vazio, #4546) — antes disto, o catch-all tratava 'sitemap.xml' como {cycle} e devolvia o form de e-mail com 200", async () => {
    const worker = (await import("../workers/retrospectiva/src/index.ts")).default;
    // Nem allowlist nem artigo no KV — se o defeito antigo reaparecesse, o
    // gate cairia em "no_email" (sem `?email=`) e devolveria o form de
    // e-mail, não um sitemap.
    const env = makeEnv(new Map(), null);
    const res = await worker.fetch(new Request("https://retrospectiva.diar.ia.br/sitemap.xml"), env);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("Content-Type") ?? "", /xml/);
    const body = await res.text();
    assert.match(body, /<urlset/);
    assert.doesNotMatch(body, /<html/i, "não deve devolver HTML (form de e-mail/paywall) em /sitemap.xml");
    // #7580: era vazio porque "todo conteúdo é gated, não há URL pública
    // indexável". Com o trecho servido a quem não apoia, mudou o FATO — e o
    // sitemap passou a listar os ciclos que TÊM trecho.
    assert.match(body, /<loc>https:\/\/retrospectiva\.diar\.ia\.br\/2608<\/loc>/);
    assert.doesNotMatch(body, /2604-05/, "ciclo sem trecho não é anunciado ao crawler");
  });

  it("continua servindo /sitemap.xml mesmo com ?email= na query (não é tratado como cycle)", async () => {
    const worker = (await import("../workers/retrospectiva/src/index.ts")).default;
    const env = makeEnv(new Map(), JSON.stringify(["apoiador10@x.com"]));
    const res = await worker.fetch(
      new Request("https://retrospectiva.diar.ia.br/sitemap.xml?email=apoiador10@x.com"),
      env,
    );
    assert.equal(res.status, 200);
    assert.match(await res.text(), /<urlset/);
  });
});

describe("GET /robots.txt — robots.txt PRÓPRIO, não a página de paywall/form (#4777)", () => {
  it("200 texto com Allow: /, Sitemap: própria e liberação seletiva dos 7 crawlers de assistente/treino", async () => {
    const worker = (await import("../workers/retrospectiva/src/index.ts")).default;
    // Mesmo racional do teste de /sitemap.xml acima: sem allowlist/artigo no
    // KV, se o defeito do #4546 reaparecesse aqui o catch-all trataria
    // "robots.txt" como {cycle} e devolveria o form de e-mail com 200.
    const env = makeEnv(new Map(), null);
    const res = await worker.fetch(new Request("https://retrospectiva.diar.ia.br/robots.txt"), env);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("Content-Type") ?? "", /text\/plain/);
    const body = await res.text();
    assert.doesNotMatch(body, /<html/i, "não deve devolver HTML (form de e-mail/paywall) em /robots.txt");
    assert.match(body, /Allow: \//);
    assert.match(body, /Sitemap: https:\/\/retrospectiva\.diar\.ia\.br\/sitemap\.xml/);
    assert.match(body, /User-agent: Amazonbot\nDisallow: \//);
    assert.match(body, /User-agent: CloudflareBrowserRenderingCrawler\nDisallow: \//);
    for (const bot of [
      "GPTBot",
      "ClaudeBot",
      "CCBot",
      "Google-Extended",
      "Bytespider",
      "meta-externalagent",
      "Applebot-Extended",
    ]) {
      assert.doesNotMatch(body, new RegExp(`User-agent: ${bot}\\b`));
    }
  });

  it("continua servindo /robots.txt mesmo com ?email= na query (não é tratado como cycle)", async () => {
    const worker = (await import("../workers/retrospectiva/src/index.ts")).default;
    const env = makeEnv(new Map(), JSON.stringify(["apoiador10@x.com"]));
    const res = await worker.fetch(
      new Request("https://retrospectiva.diar.ia.br/robots.txt?email=apoiador10@x.com"),
      env,
    );
    assert.equal(res.status, 200);
    assert.match(await res.text(), /Allow: \//);
  });
});
