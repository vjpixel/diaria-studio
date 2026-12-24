/**
 * #16389: cabeçalhos de segurança nas páginas HTML dos Workers e `private,
 * no-store` em conteúdo completo atrás de gate e em página com token.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";

import {
  FRAME_ANCESTORS_VALUE,
  HSTS_VALUE,
  REFERRER_POLICY_VALUE,
  SECURITY_HEADERS,
  applySecurityHeaders,
  withSecurityHeaders,
  withVaryCookie,
} from "../scripts/lib/shared/security-headers.ts";
import { issueSessionCookie as issueCursosCookie } from "../workers/cursos/src/cookie.ts";
import { issueSessionCookie as issueArtigosCookie } from "../workers/artigos/src/cookie.ts";
import { apoioLevelKvKey } from "../scripts/lib/shared/apoio-level-verify.ts";

const ROOT = resolve(import.meta.dirname, "..");
const SECRET = "segredo-de-teste";

function kv(entries: Record<string, string> = {}) {
  const map = new Map(Object.entries(entries));
  return {
    async get(key: string, type?: unknown) {
      const v = map.get(key) ?? null;
      return v !== null && type === "json" ? JSON.parse(v) : v;
    },
    async put(key: string, value: string) {
      map.set(key, value);
    },
    async delete(key: string) {
      map.delete(key);
    },
    async list() {
      return { keys: [], list_complete: true };
    },
  };
}

function assets(cacheControl = "public, max-age=0, must-revalidate") {
  return {
    async fetch() {
      return new Response("<!doctype html><html><body>publico</body></html>", {
        headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": cacheControl },
      });
    },
  };
}

async function load(worker: string): Promise<{ fetch(r: Request, env: any): Promise<Response> }> {
  const mod: any = await import(`../workers/${worker}/src/index.ts`);
  return mod.default.default ?? mod.default;
}

async function get(worker: string, url: string, env: unknown = {}, headers: Record<string, string> = {}) {
  return (await load(worker)).fetch(new Request(url, { headers }), env);
}

function assertSecurityHeaders(res: Response, frame: string = FRAME_ANCESTORS_VALUE) {
  assert.match(res.headers.get("Content-Type") ?? "", /text\/html/i);
  assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
  assert.ok(res.headers.get("Referrer-Policy"));
  assert.equal(res.headers.get("Strict-Transport-Security"), HSTS_VALUE);
  assert.equal(res.headers.get("Content-Security-Policy"), frame);
}

const PAGES: Array<[string, string, () => unknown, string?]> = [
  ["apoiador", "https://apoiador.diar.ia.br/", () => ({ POLL: kv() })],
  ["arquivo", "https://arquivo.diar.ia.br/privacidade", () => ({})],
  ["artigos", "https://especial.diar.ia.br/gate", () => ({ ASSETS: assets() })],
  ["brevo-dashboard", "https://dash.example.com/login", () => ({ AUTH_TOKEN: "t" })],
  ["cursos", "https://cursos.diar.ia.br/gate", () => ({ ASSETS: assets() })],
  ["diaria-dashboard", "https://dash.example.com/login", () => ({ AUTH_TOKEN: "t" })],
  ["draft", "https://draft.example.com/261222", () => ({ DRAFT: { get: async () => "<p>previa</p>" } })],
  ["livros", "https://livros.diar.ia.br/", () => ({ ASSETS: assets() })],
  ["onboarding-form", "https://formulario.diar.ia.br/", () => ({ ONBOARDING_FORM: kv(), ONBOARDING_FORM_LINK_SECRET: "x".repeat(64) })],
  ["poll", "https://eia.diar.ia.br/jogar/gate", () => ({ POLL: kv() }), "frame-ancestors 'none'"],
  ["reativar", "https://reativar.example.com/", () => ({})],
  ["retrospectiva", "https://retrospectiva.diar.ia.br/", () => ({})],
  ["site", "https://diar.ia.br/confirmada", () => ({ ASSETS: assets() })],
];

describe("#16389 — cabeçalhos nas páginas HTML de cada Worker", () => {
  for (const [worker, url, env, frame] of PAGES) {
    it(worker, async () => {
      assertSecurityHeaders(await get(worker, url, env()), frame);
    });
  }

  it("todo Worker que monta HTML passa pelo wrapper", () => {
    for (const worker of readdirSync(resolve(ROOT, "workers"))) {
      let source: string;
      try {
        source = readFileSync(resolve(ROOT, "workers", worker, "src", "index.ts"), "utf8");
      } catch {
        continue;
      }
      const semHtml = ["infra-watchdog", "kit-events", "linkedin-cron", "meta-leads"].includes(worker);
      if (semHtml) continue;
      assert.match(source, /export default withSecurityHeaders\(/, worker);
      assert.ok(PAGES.some(([w]) => w === worker), `${worker} sem caso em PAGES`);
    }
  });
});

describe("#16389 — gate completo e página com token saem private, no-store", () => {
  it("cursos: conteúdo completo pelo cookie; teaser com Vary: Cookie e o cache de antes", async () => {
    const env = { ASSETS: assets(), COOKIE_HMAC_SECRET: SECRET, CURSOS_SUBSCRIBERS: kv() };
    const cookie = (await issueCursosCookie(SECRET, "leitor@example.com")).split(";")[0];
    const full = await get("cursos", "https://cursos.diar.ia.br/", env, { Cookie: cookie });
    assert.equal(full.headers.get("Cache-Control"), "private, no-store");
    assert.doesNotMatch(await full.text(), /<body>publico<\/body>/);

    const teaser = await get("cursos", "https://cursos.diar.ia.br/", env);
    assert.equal(teaser.headers.get("Cache-Control"), "public, max-age=0, must-revalidate");
    assert.equal(teaser.headers.get("Vary"), "Cookie");
    assertSecurityHeaders(teaser);
  });

  it("artigos: idem", async () => {
    const env = {
      ASSETS: assets(),
      COOKIE_HMAC_SECRET: SECRET,
      ARTIGOS_APOIO_NIVEL: kv({ [await apoioLevelKvKey("apoiador@example.com")]: "patrono" }),
    };
    const cookie = (await issueArtigosCookie(SECRET, "apoiador@example.com")).split(";")[0];
    const url = "https://especial.diar.ia.br/2026/o-agente/";
    const full = await get("artigos", url, env, { Cookie: cookie });
    assert.equal(full.headers.get("Cache-Control"), "private, no-store");
    assert.doesNotMatch(await full.text(), /<body>publico<\/body>/);

    const teaser = await get("artigos", url, env);
    assert.equal(teaser.headers.get("Cache-Control"), "public, max-age=0, must-revalidate");
    assert.equal(teaser.headers.get("Vary"), "Cookie");
  });

  it("artigos: página com token de voto", async () => {
    const res = await get("artigos", "https://especial.diar.ia.br/votacao/2612/1?t=abc", { POLL: kv() });
    assert.equal(res.headers.get("Cache-Control"), "private, no-store");
  });

  it("retrospectiva: conteúdo completo; o índice público mantém o cache", async () => {
    const env = {
      ALLOWLIST: kv({ emails: JSON.stringify(["apoiador@example.com"]) }),
      ARTICLES: kv({ "article:2607": "<html><body>completo</body></html>" }),
      APOIO_GATE_ACCEPT_EMAIL: "true",
    };
    // #16371: o `?email=` vira 303; o conteúdo sai na URL limpa, pelo cookie.
    const hop = await get("retrospectiva", "https://retrospectiva.diar.ia.br/2607?email=apoiador@example.com", env);
    assert.equal(hop.status, 303);
    const cookie = hop.headers.get("Set-Cookie")!.split(";")[0];
    const full = await get("retrospectiva", "https://retrospectiva.diar.ia.br/2607", env, { Cookie: cookie });
    assert.match(await full.clone().text(), /completo/);
    assert.equal(full.headers.get("Cache-Control"), "private, no-store");
    assert.equal(full.headers.get("Referrer-Policy"), "no-referrer");

    const index = await get("retrospectiva", "https://retrospectiva.diar.ia.br/", env);
    assert.equal(index.headers.get("Cache-Control"), "public, max-age=3600");
    assert.equal(index.headers.get("Referrer-Policy"), REFERRER_POLICY_VALUE);
  });

  it("apoiador e formulário: toda página é de token", async () => {
    for (const [worker, url, env] of [PAGES[0], PAGES[8]]) {
      const res = await get(worker, url, env());
      assert.equal(res.headers.get("Cache-Control"), "private, no-store", worker);
    }
  });
});

describe("#16389 — o que não muda", () => {
  const request = new Request("https://x.example.com/?email=a@example.com");

  it("JSON, imagem e redirect saem intactos (mesmo objeto)", () => {
    for (const res of [
      new Response("{}", { headers: { "Content-Type": "application/json" } }),
      new Response("x", { headers: { "Content-Type": "image/jpeg" } }),
      new Response(null, { status: 302, headers: { Location: "/" } }),
      Response.redirect("https://x.example.com/", 301),
    ]) {
      assert.equal(applySecurityHeaders(request, res), res);
    }
  });

  it("cabeçalho definido pela rota fica; CSP sem frame-ancestors ganha a diretiva", () => {
    const res = applySecurityHeaders(
      new Request("https://x.example.com/"),
      new Response("<p></p>", {
        headers: {
          "Content-Type": "text/html",
          "Referrer-Policy": "no-referrer",
          "Content-Security-Policy": "object-src 'none'",
          "Cache-Control": "public, max-age=120",
        },
      }),
    );
    assert.equal(res.headers.get("Referrer-Policy"), "no-referrer");
    assert.equal(res.headers.get("Content-Security-Policy"), `object-src 'none'; ${FRAME_ANCESTORS_VALUE}`);
    assert.equal(res.headers.get("Cache-Control"), "public, max-age=120");
  });

  it("HSTS sem preload nem includeSubDomains", () => {
    assert.doesNotMatch(HSTS_VALUE, /preload|includeSubDomains/i);
  });

  it("/embed do É IA? segue embutível", async () => {
    const env = { POLL: kv(), EMBED_ALLOWED_ORIGINS: "https://parceiro.example.com" };
    const res = await get("poll", "https://eia.diar.ia.br/embed", env);
    assertSecurityHeaders(res, "frame-ancestors https://parceiro.example.com");
    assert.equal(res.headers.get("X-Frame-Options"), null);
    assert.match(res.headers.get("Cache-Control") ?? "", /public/);
  });

  it("Vary: Cookie soma ao Vary existente, sem duplicar, e não toca redirect", () => {
    const res = withVaryCookie(new Response("", { headers: { Vary: "Origin" } }));
    assert.equal(res.headers.get("Vary"), "Origin, Cookie");
    assert.equal(withVaryCookie(res), res);
    const redirect = new Response(null, { status: 307, headers: { Location: "/" } });
    assert.equal(withVaryCookie(redirect), redirect);
  });

  it("o wrapper preserva os demais handlers do Worker", () => {
    const scheduled = () => {};
    const wrapped = withSecurityHeaders({ fetch: async (_r: Request, _e: unknown) => new Response(""), scheduled });
    assert.equal(wrapped.scheduled, scheduled);
  });

  it("_headers do site: mesmo conjunto do helper, sem repetir cabeçalho de outra regra", () => {
    const rules = new Map<string, Map<string, string>>();
    let current: Map<string, string> | undefined;
    for (const line of readFileSync(resolve(ROOT, "workers/site/public/_headers"), "utf8").split("\n")) {
      if (!line.trim() || line.startsWith("#")) continue;
      if (!/^\s/.test(line)) rules.set(line.trim(), (current = new Map()));
      else current!.set(line.slice(0, line.indexOf(":")).trim(), line.slice(line.indexOf(":") + 1).trim());
    }
    const all = rules.get("/*")!;
    assert.deepEqual(
      Object.fromEntries(all),
      Object.fromEntries([...SECURITY_HEADERS, ["Content-Security-Policy", FRAME_ANCESTORS_VALUE]]),
    );
    const feed = rules.get("/feed.xml")!;
    assert.equal(feed.get("Content-Type"), "application/rss+xml; charset=utf-8");
    assert.equal(feed.get("Cache-Control"), "public, max-age=3600");
    for (const [path, headers] of rules) {
      if (path !== "/*") for (const name of headers.keys()) assert.ok(!all.has(name), `${path}: ${name}`);
    }
  });
});
