/**
 * #17248: as rotas que liam o header direto também limitam IPv6 por /64. Um
 * pedido basta: a chave gravada no KV mostra o que foi contado. KV falso; sem
 * backend configurado, o que vem depois do limite não sai para a rede.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import cursos from "../workers/cursos/src/index.ts";
import { handleGateSubscribe } from "../workers/cursos/src/subscribe.ts";
import artigos from "../workers/artigos/src/index.ts";
import { isIpRateLimited } from "../workers/poll/src/index.ts";
import { handleJogarIdentify } from "../workers/poll/src/identify.ts";
import { handleJogarSubscribe } from "../workers/poll/src/subscribe.ts";

const IP = "2001:db8:1:2:aaaa:bbbb:cccc:dddd";
const PREFIXO = "2001:db8:1:2::/64";

function fakeKv() {
  const gravadas: string[] = [];
  return {
    gravadas,
    async get() {
      return null;
    },
    async put(key: string) {
      gravadas.push(key);
    },
    async delete() {},
    async list() {
      return { keys: [], list_complete: true };
    },
  } as unknown as KVNamespace & { gravadas: string[] };
}

const post = (url: string, body: unknown) =>
  new Request(url, {
    method: "POST",
    headers: { "CF-Connecting-IP": IP, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

function contou(kv: { gravadas: string[] }, chave: string) {
  const limites = kv.gravadas.filter((k) => k.includes("rl:"));
  assert.ok(limites.some((k) => k.includes(chave)), `${chave} não está em ${JSON.stringify(limites)}`);
  assert.ok(!limites.some((k) => k.includes("aaaa:bbbb")), "o IPv6 completo foi para a chave");
}

const email = "a@example.com";

describe("limite por /64 nas rotas com header direto (#17248)", () => {
  it("cursos /gate/verify", async (t) => {
    t.mock.method(console, "error", () => {});
    t.mock.method(console, "log", () => {});
    const kv = fakeKv();
    await cursos.fetch(post("https://cursos.diar.ia.br/gate/verify", { email }), {
      CURSOS_SUBSCRIBERS: kv,
      COOKIE_HMAC_SECRET: "s",
    } as never);
    contou(kv, `rl:cursos-gate:${PREFIXO}`);
  });

  it("cursos /gate/subscribe", async (t) => {
    t.mock.method(console, "error", () => {});
    t.mock.method(console, "log", () => {});
    const kv = fakeKv();
    await handleGateSubscribe(post("https://cursos.diar.ia.br/gate/subscribe", { email, optin: true }), {
      CURSOS_SUBSCRIBERS: kv,
      COOKIE_HMAC_SECRET: "s",
    } as never);
    contou(kv, `rl:cursos-subscribe:${PREFIXO}`);
  });

  it("artigos /gate/verify", async (t) => {
    t.mock.method(console, "error", () => {});
    t.mock.method(console, "log", () => {});
    const kv = fakeKv();
    await artigos.fetch(post("https://especial.diar.ia.br/gate/verify", { email }), {
      ARTIGOS_APOIO_NIVEL: kv,
      COOKIE_HMAC_SECRET: "s",
    } as never);
    contou(kv, `rl:artigos-gate:${PREFIXO}`);
  });

  it("poll /vote e /set-name", async () => {
    const kv = fakeKv();
    await isIpRateLimited(post("https://poll.example.com/vote", {}), kv, "vote", 0);
    contou(kv, `rl:vote:${PREFIXO}`);
  });

  it("poll identify", async (t) => {
    t.mock.method(console, "error", () => {});
    t.mock.method(console, "log", () => {});
    const kv = fakeKv();
    await handleJogarIdentify(
      post("https://poll.example.com/jogar/identify", { email, anonEmail: "11111111-1111-4111-8111-111111111111@web.eia.diaria.local", name: "Ana", edition: "261228" }),
      { POLL: kv } as never,
    );
    contou(kv, `rl:identify:${PREFIXO}`);
  });

  it("poll subscribe", async (t) => {
    t.mock.method(console, "error", () => {});
    t.mock.method(console, "log", () => {});
    const kv = fakeKv();
    await handleJogarSubscribe(post("https://poll.example.com/subscribe", { email, source: "jogar", optin: true }), { POLL: kv } as never);
    contou(kv, `rl:subscribe:${PREFIXO}`);
  });
});
