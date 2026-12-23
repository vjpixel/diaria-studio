/**
 * #16367: Host, Origin e tipo de conteúdo conferidos em toda rota; JWT do
 * Access no host público. #16368: CSP sem script inline e linha de log como texto.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startStudioServer, type StudioServer } from "../scripts/studio-ui/server.ts";
import { JWKS_MAX_STALE_MS, checkRequest, createAccessVerifier, loadGuardConfig } from "../scripts/studio-ui/request-guard.ts";
import { PANEL_CSP, PANEL_INLINE_SCRIPTS, cspScriptHash } from "../scripts/studio-ui/page-csp.ts";
import { SECURITY_HEADERS } from "../scripts/studio-ui/static-serve.ts";
// @ts-ignore módulo .js do front, sem tipos
import { buildLogRow } from "../scripts/studio-ui/public/log-row.js";

/** `fetch` não deixa escolher o Host; `http.request` deixa. */
function call(
  port: number,
  path: string,
  opts: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; body: string; headers: Record<string, unknown> }> {
  return new Promise((done, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method: opts.method ?? "GET", headers: opts.headers }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => done({ status: res.statusCode ?? 0, body, headers: res.headers }));
    });
    req.on("error", reject);
    req.end(opts.body);
  });
}

const env = (vars: Record<string, string>) => loadGuardConfig(vars as NodeJS.ProcessEnv);

describe("request-guard (#16367)", () => {
  const config = env({ STUDIO_ALLOWED_HOSTS: "maquina.exemplo.ts.net" });
  const check = (headers: Record<string, string>, method = "GET", url = "/api/state") =>
    checkRequest({ method, url, headers }, config).ok;

  it("aceita loopback em qualquer porta, o host público e os extras; recusa o resto", () => {
    for (const host of ["127.0.0.1:4174", "localhost:8080", "[::1]:4174", "studio.diar.ia.br", "STUDIO.diar.ia.br", "maquina.exemplo.ts.net:443"]) {
      assert.equal(check({ host }), true, host);
    }
    for (const host of ["evil.example:4174", "studio.diar.ia.br.evil.example", "127.0.0.1.evil.example", "", "a@127.0.0.1"]) {
      assert.equal(check({ host }), false, host);
    }
  });

  it("o 403 de Host diz como liberar", () => {
    const d = checkRequest({ headers: { host: "outro.exemplo" } }, config);
    assert.ok(!d.ok && d.error.includes("STUDIO_ALLOWED_HOSTS"));
  });

  it("escrita do navegador: mesma origem e header próprio", () => {
    const host = "localhost:8080";
    const origin = "http://localhost:8080";
    assert.equal(check({ host, origin, "x-studio-request": "1", "sec-fetch-site": "same-origin" }, "POST"), true);
    assert.equal(check({ host: "studio.diar.ia.br", origin: "https://studio.diar.ia.br", "x-studio-request": "1" }, "PUT"), true);
    assert.equal(check({ host, origin }, "POST"), false, "sem o header do front");
    assert.equal(check({ host, origin: "https://evil.example", "x-studio-request": "1" }, "POST"), false);
    assert.equal(check({ host, origin: "http://localhost:9999", "x-studio-request": "1" }, "POST"), false, "outra porta local");
    assert.equal(check({ host, origin: "null", "x-studio-request": "1" }, "POST"), false);
    assert.equal(check({ host, "sec-fetch-site": "cross-site", "x-studio-request": "1" }, "POST"), false);
  });

  it("cliente fora do navegador (sem Origin nem Sec-Fetch-Site) segue escrevendo", () => {
    const host = "127.0.0.1:4174";
    assert.equal(check({ host }, "POST"), true);
    assert.equal(check({ host, "content-type": "text/plain;charset=UTF-8", "sec-fetch-mode": "cors" }, "POST"), true);
  });

  it("GET com efeito recusa outro site; GET comum não", () => {
    const h = { host: "127.0.0.1:4174", "sec-fetch-site": "cross-site" };
    assert.equal(check(h, "GET", "/painel/clarice?fresh=1"), false);
    assert.equal(check(h, "GET", "/api/utms?refresh=1"), false);
    assert.equal(check(h, "GET", "/painel/clarice"), true);
    assert.equal(check({ ...h, "sec-fetch-site": "same-origin" }, "GET", "/api/utms?refresh=1"), true);
    assert.equal(check({ host: h.host }, "GET", "/api/utms?refresh=1"), true);
  });
});

const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const TEAM = "https://exemplo.cloudflareaccess.com";
const AUD = "aud-de-teste";
const jwks = { keys: [{ ...keys.publicKey.export({ format: "jwk" }), kid: "k1" }] };
const fakeFetch = (async () => new Response(JSON.stringify(jwks))) as typeof fetch;

function jwt(claims: Record<string, unknown> = {}, header: Record<string, unknown> = {}): string {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const data = `${enc({ alg: "RS256", kid: "k1", ...header })}.${enc({
    iss: TEAM,
    aud: [AUD],
    exp: Math.floor(Date.now() / 1000) + 600,
    ...claims,
  })}`;
  return `${data}.${sign("RSA-SHA256", Buffer.from(data), keys.privateKey).toString("base64url")}`;
}

describe("JWT do Access (#16367)", () => {
  const verifier = createAccessVerifier({ teamDomain: TEAM, aud: AUD }, { fetchImpl: fakeFetch });

  it("aceita o token válido e recusa os inválidos", async () => {
    assert.equal((await verifier(jwt())).ok, true);
    const [h, p] = jwt().split(".");
    for (const [name, token] of Object.entries({
      ausente: undefined,
      lixo: "a.b.c",
      "sem assinatura válida": `${h}.${p}.AAAA`,
      expirado: jwt({ exp: 1 }),
      "aud errado": jwt({ aud: ["outro"] }),
      "iss errado": jwt({ iss: "https://outro.cloudflareaccess.com" }),
      "alg none": jwt({}, { alg: "none" }),
      "kid desconhecido": jwt({}, { kid: "k2" }),
    })) {
      assert.equal((await verifier(token)).ok, false, name);
    }
  });

  it("JWKS fora do ar recusa (falha fechado)", async () => {
    const down = createAccessVerifier({ teamDomain: TEAM, aud: AUD }, { fetchImpl: (async () => new Response("", { status: 500 })) as typeof fetch });
    assert.equal((await down(jwt())).ok, false);
  });

  it("renovação falhando usa a chave em cache até o prazo, com aviso; depois recusa", async () => {
    let clock = Date.now();
    let up = true;
    let fetches = 0;
    const warnings: string[] = [];
    const flaky = (async () => {
      fetches++;
      if (!up) throw new Error("rede fora");
      return new Response(JSON.stringify(jwks));
    }) as typeof fetch;
    const v = createAccessVerifier(
      { teamDomain: TEAM, aud: AUD },
      { fetchImpl: flaky, now: () => clock, warn: (m) => warnings.push(m) },
    );
    const token = () => jwt({ exp: Math.floor(clock / 1000) + 600 });
    const start = clock;

    assert.equal((await v(token())).ok, true);
    up = false;
    clock = start + 2 * 3_600_000;
    assert.equal((await v(token())).ok, true);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /chave em cache/);
    // logo após a falha não busca de novo
    const before = fetches;
    assert.equal((await v(token())).ok, true);
    assert.equal(fetches, before);
    // kid que o cache não tem continua recusado
    assert.equal((await v(jwt({ exp: Math.floor(clock / 1000) + 600 }, { kid: "k2" }))).ok, false);

    clock = start + JWKS_MAX_STALE_MS - 1;
    assert.equal((await v(token())).ok, true);
    clock = start + JWKS_MAX_STALE_MS;
    assert.equal((await v(token())).ok, false, "prazo vencido falha fechado");

    up = true;
    clock += 60_000;
    assert.equal((await v(token())).ok, true, "volta quando a busca volta");
  });
});

describe("studio-server com o guard (#16367)", () => {
  let dir: string;
  let server: StudioServer;
  let protectedServer: StudioServer;
  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "studio-guard-"));
    mkdirSync(join(dir, "data", "snippets"), { recursive: true });
    writeFileSync(join(dir, "platform.config.json"), "{}");
    server = await startStudioServer({ port: 0, rootDir: dir, guardConfig: env({}) });
    protectedServer = await startStudioServer({
      port: 0,
      rootDir: dir,
      guardConfig: env({ STUDIO_ACCESS_TEAM_DOMAIN: TEAM, STUDIO_ACCESS_AUD: AUD }),
      accessFetchImpl: fakeFetch,
    });
  });
  after(async () => {
    await server.close();
    await protectedServer.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it("Host estranho recebe 403 em API e em asset estático", async () => {
    for (const path of ["/api/state", "/", "/app.js"]) {
      assert.equal((await call(server.port, path, { headers: { host: "evil.example:4174" } })).status, 403, path);
    }
    assert.equal((await call(server.port, "/api/state")).status, 200);
  });

  it("escrita com Origin alheia recebe 403 e nada é gravado", async () => {
    const body = JSON.stringify({ slug: "caixa-teste", nome: "Teste", body: "Texto" });
    const res = await call(server.port, "/api/boxes", {
      method: "POST",
      headers: { origin: "https://evil.example", "content-type": "text/plain" },
      body,
    });
    assert.equal(res.status, 403);
    assert.deepEqual(readdirSync(join(dir, "data", "snippets")), []);
  });

  it("escrita legítima do front mantém o status da rota", async () => {
    const res = await call(server.port, "/api/boxes", {
      method: "POST",
      headers: {
        origin: `http://127.0.0.1:${server.port}`,
        "x-studio-request": "1",
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
      },
      body: "{",
    });
    assert.equal(res.status, 400);
  });

  it("host público: sem JWT 403, com JWT válido 200; loopback não exige", async () => {
    const host = "studio.diar.ia.br";
    assert.equal((await call(protectedServer.port, "/api/state", { headers: { host } })).status, 403);
    const ok = await call(protectedServer.port, "/api/state", { headers: { host, "cf-access-jwt-assertion": jwt() } });
    assert.equal(ok.status, 200);
    assert.equal((await call(protectedServer.port, "/api/state")).status, 200);
  });

  it("sem config do Access o host público segue como antes", async () => {
    assert.equal((await call(server.port, "/api/state", { headers: { host: "studio.diar.ia.br" } })).status, 200);
  });

  it("config pela metade recusa o host público", async () => {
    const half = await startStudioServer({ port: 0, rootDir: dir, guardConfig: env({ STUDIO_ACCESS_AUD: AUD }) });
    try {
      assert.equal((await call(half.port, "/api/state", { headers: { host: "studio.diar.ia.br" } })).status, 403);
    } finally {
      await half.close();
    }
  });

  it("nosniff e frame-ancestors em toda resposta; relatório e preview sem scripts", async () => {
    for (const path of ["/", "/api/state", "/tokens.generated.css", "/nao-existe", "/relatorios/nada"]) {
      const res = await call(server.port, path);
      assert.equal(res.headers["x-content-type-options"], "nosniff", path);
      assert.match(String(res.headers["content-security-policy"]), /frame-ancestors 'self'/, path);
    }
    assert.match(String((await call(server.port, "/relatorios/nada")).headers["content-security-policy"]), /sandbox[^;]*;.*script-src 'none'/);
    const preview = await call(server.port, "/api/editions/261225/preview.html");
    assert.match(String(preview.headers["content-security-policy"]), /script-src 'none'/);
  });
});

describe("CSP sem script inline (#16368)", () => {
  const scriptSrc = (csp: string) => csp.split(";").find((d) => d.trim().startsWith("script-src"))!;

  it("script-src sem 'unsafe-inline' nos assets e nos painéis", () => {
    assert.doesNotMatch(scriptSrc(SECURITY_HEADERS["Content-Security-Policy"]), /unsafe-inline/);
    assert.doesNotMatch(scriptSrc(PANEL_CSP), /unsafe-inline/);
    for (const s of PANEL_INLINE_SCRIPTS) assert.ok(PANEL_CSP.includes(cspScriptHash(s)));
  });

  it("todo <script> dos renderers dos painéis é um texto fixo liberado por hash", () => {
    const root = resolve(import.meta.dirname, "..", "scripts");
    let found = 0;
    for (const f of [
      "lib/shared/diaria-dashboard-render.ts",
      "lib/shared/brevo-dashboard-sections-core.ts",
      "lib/shared/brevo-dashboard-experiment-cta.ts",
    ]) {
      const tags = readFileSync(join(root, f), "utf8").match(/^\s*(return `)?<script>.*$/gm) ?? [];
      for (const tag of tags) assert.match(tag, /<script>\$\{[A-Z_]+_SCRIPT\}<\/script>/, `${f}: ${tag}`);
      found += tags.length;
    }
    assert.equal(found, PANEL_INLINE_SCRIPTS.length - 1, "o outro é o de inscritos da aula");
  });

  it("nenhum HTML estático tem script inline nem handler on*=", () => {
    const pub = resolve(import.meta.dirname, "..", "scripts", "studio-ui", "public");
    for (const f of readdirSync(pub).filter((n) => n.endsWith(".html"))) {
      const html = readFileSync(join(pub, f), "utf8");
      assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i, f);
      assert.doesNotMatch(html, /<[^>]+\son[a-z]+\s*=/i, f);
    }
    assert.ok(existsSync(join(pub, "studio-fetch.js")));
  });

  it("mensagem de log com markup sai como texto e nível desconhecido vira info", () => {
    const make = () => ({ className: "", textContent: "", children: [] as unknown[], appendChild(c: unknown) { this.children.push(c); } });
    const message = "<b>titulo externo</b>";
    const row = buildLogRow({ createElement: make }, { level: "x y", message, agent: "a" });
    assert.equal(row.className, "log-row info");
    assert.equal(row.children[1].textContent, `[] a: ${message}`);
  });
});
