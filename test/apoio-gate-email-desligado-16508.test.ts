/** #16508: o `?email=` dos gates de apoio fica desligado no deploy de produção. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import worker, { acceptsEmailParam, RETRO_ID_COOKIE } from "../workers/retrospectiva/src/index.ts";
import { makeTrackedKv } from "./_helpers/make-tracked-kv.ts";

describe("#16508 — ?email= desligado", () => {
  it("o wrangler.toml publica a var como \"false\", e o Worker a lê como desligado", () => {
    const toml = readFileSync(resolve(import.meta.dirname, "../workers/retrospectiva/wrangler.toml"), "utf8");
    // A var ausente vale como ligada (`parseAcceptEmailFlag`), então ela precisa estar aqui.
    const valores = [...toml.matchAll(/^APOIO_GATE_ACCEPT_EMAIL\s*=\s*"([^"]*)"/gm)].map((m) => m[1]);
    assert.deepEqual(valores, ["false"]);
    assert.equal(acceptsEmailParam({ APOIO_GATE_ACCEPT_EMAIL: valores[0] }), false);
  });
});

describe("#16508 — cookie comum aos dois gates, com o ?email= desligado", () => {
  const EMAIL = "leitora@example.com";
  const TOKEN = "a".repeat(32);
  const HOST = "https://retrospectiva.diar.ia.br";

  async function cenario() {
    const e = { ARTICLES: makeTrackedKv(), ALLOWLIST: makeTrackedKv(), KIT_API_KEY: "k", APOIO_GATE_ACCEPT_EMAIL: "false" };
    await e.ALLOWLIST.put(`apoiotoken:${TOKEN}`, EMAIL);
    await e.ALLOWLIST.put("emails", JSON.stringify([EMAIL]));
    await e.ARTICLES.put("article:2611", "<html><body>MARCADOR-PAGO</body></html>");
    const get = (path: string, cookie?: string) =>
      worker.fetch(new Request(`${HOST}${path}`, cookie ? { headers: { Cookie: cookie } } : undefined), e as never);
    return { get };
  }
  const par = (res: Response) => res.headers.get("Set-Cookie")!.split(";")[0];

  it("entrar no gate de cadastro não apaga o token de apoio, nem o contrário", async (t) => {
    // Só os campos que o Worker lê; forma em developers.kit.com/api-reference/subscribers/list-subscribers
    t.mock.method(globalThis, "fetch", async () =>
      Response.json({ subscribers: [{ state: "active", email_address: EMAIL }] }));
    const { get } = await cenario();
    const apoio = await get(`/2611?t=${TOKEN}`);
    assert.equal(apoio.status, 303);
    const cadastro = await get(`/aniversario2026?email=${encodeURIComponent(EMAIL)}`, par(apoio));
    assert.equal(cadastro.status, 303);
    const guardado = new URLSearchParams(decodeURIComponent(par(cadastro).slice(RETRO_ID_COOKIE.length + 1)));
    assert.deepEqual([guardado.get("t"), guardado.get("email")], [TOKEN, EMAIL]);
    assert.match(await (await get("/2611", par(cadastro))).text(), /MARCADOR-PAGO/);
    const deNovo = await get(`/2611?t=${TOKEN}`, par(cadastro));
    assert.match(decodeURIComponent(par(deNovo)), /email=/);
  });

  it("link antigo com ?email= perde o parâmetro e o cookie de quem já entrou vale", async () => {
    const { get } = await cenario();
    const cookie = par(await get(`/2611?t=${TOKEN}`));
    const antigo = await get(`/2611?email=${encodeURIComponent(EMAIL)}&utm_source=x`, cookie);
    assert.equal(antigo.status, 303);
    assert.equal(antigo.headers.get("Location"), "/2611?utm_source=x");
    assert.equal(antigo.headers.get("Set-Cookie"), null);
    assert.match(await (await get("/2611?utm_source=x", cookie)).text(), /MARCADOR-PAGO/);
  });

  it("sem cookie, o ?email= de um apoiador não abre nada", async () => {
    const { get } = await cenario();
    assert.equal((await get(`/2611?email=${encodeURIComponent(EMAIL)}`)).headers.get("Location"), "/2611");
    assert.doesNotMatch(await (await get("/2611")).text(), /MARCADOR-PAGO/);
  });
});
