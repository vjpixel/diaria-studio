/**
 * #16372 (reativar sem token) e #16373 (limite por IP no acesso por e-mail da
 * retrospectiva e do cursos). KV e APIs falsos; nenhuma rede.
 *
 * Formato de `GET /v3/contacts/{email}` da Brevo (`listIds: number[]`,
 * `emailBlacklisted: boolean`, 404 para contato inexistente):
 * https://developers.brevo.com/reference/get-contact-info
 * Formato de `GET /v4/subscribers` do Kit (`subscribers[].state`):
 * https://developers.kit.com/api-reference/subscribers/list-subscribers
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  DEFAULT_BREVO_DIARIA_LIST_ID,
  TOKENLESS_GLOBAL_LIMIT,
  handleRequest,
  type Env as ReativarEnv,
} from "../workers/reativar/src/index.ts";
import { computeReativarToken } from "../scripts/lib/shared/reativar-token.ts";
import { handleGet, GATE_RATE_LIMIT, type Env as RetroEnv } from "../workers/retrospectiva/src/index.ts";
import cursos, { type Env as CursosEnv } from "../workers/cursos/src/index.ts";
import { subscriberKvKey } from "../scripts/lib/shared/subscriber-verify.ts";

function fakeKv(seed: Record<string, string> = {}, broken = false) {
  const store = new Map(Object.entries(seed));
  const kv = {
    store,
    async get(key: string) {
      if (broken && key.startsWith("rl:")) throw new Error("kv fora");
      return store.get(key) ?? null;
    },
    async put(key: string, value: string) {
      store.set(key, value);
    },
  };
  return kv as unknown as KVNamespace & { store: Map<string, string> };
}

// ── reativar ─────────────────────────────────────────────────────────────

const SECRET = "segredo-de-teste";

/** `kit`: estado no Kit (`null` = inexistente). `lists`: listas na Brevo (`null` = 404). */
function reativarFetch(kit: string | null, lists: number[] | null = [7]) {
  const calls: string[] = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    calls.push(`${method} ${url.host}${url.pathname}`);
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    if (url.host === "api.brevo.com") {
      if (method !== "GET") return json({});
      return lists === null ? json({ code: "document_not_found" }, 404) : json({ listIds: lists, emailBlacklisted: false });
    }
    if (url.pathname === "/v4/subscribers" && method === "GET") {
      const email = url.searchParams.get("email_address");
      return json({ subscribers: kit ? [{ id: 1, state: kit, email_address: email }] : [] });
    }
    return json({ subscriber: { id: 1, state: "active" } }, 201);
  }) as typeof fetch;
  return { impl, calls };
}

function reativarEnv(extra: Partial<ReativarEnv> = {}): ReativarEnv {
  return {
    SUBSCRIBE_BACKEND: "kit",
    KIT_API_KEY: "k",
    KIT_DOI_FORM_ID: "111",
    BREVO_DIARIA_API_KEY: "b",
    REATIVAR_SECRET: SECRET,
    RATE_LIMIT: fakeKv(),
    ...extra,
  };
}

function reativarReq(query: string, method = "POST", ip = "203.0.113.1") {
  return new Request(`https://reativar.diaria.workers.dev/?${query}`, { method, headers: { "CF-Connecting-IP": ip } });
}

describe("reativar sem token (#16372)", () => {
  const casos: [string, string | null][] = [
    ["ativo", "active"],
    ["cancelado", "cancelled"],
    ["inativo", "inactive"],
    ["inexistente", null],
  ];

  for (const method of ["GET", "POST"]) {
    it(`${method}: os quatro estados e quem está fora da lista respondem igual, sem CORS`, async () => {
      const vistos = new Set<string>();
      for (const [, estado] of casos) {
        for (const lists of [[7], [3], null]) {
          const { impl } = reativarFetch(estado, lists);
          const res = await handleRequest(reativarReq("email=a%40example.com", method), reativarEnv(), impl);
          assert.equal(res.headers.get("Access-Control-Allow-Origin"), null);
          vistos.add(`${res.status} ${await res.text()}`);
        }
      }
      assert.equal(vistos.size, 1);
      assert.ok([...vistos][0].startsWith("200 "));
    });
  }

  it("GET sem token, com t vazio ou inválido: só a página com botão, nenhuma chamada", async () => {
    for (const q of ["email=a%40example.com", "email=a%40example.com&t=", `email=a%40example.com&t=${"0".repeat(32)}`, "email=a%40example.com&t=&utm_campaign=semanal"]) {
      const { impl, calls } = reativarFetch("inactive");
      const res = await handleRequest(reativarReq(q, "GET"), reativarEnv(), impl);
      assert.match(await res.text(), /<form method="post">/);
      assert.deepEqual(calls, []);
    }
  });

  it("POST responde antes de qualquer consulta externa (tempo igual)", async () => {
    let soltar!: () => void;
    const trava = new Promise<void>((r) => (soltar = r));
    const { impl, calls } = reativarFetch("inactive");
    const pendentes: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => void pendentes.push(p) } as unknown as ExecutionContext;
    const lento = (async (i: RequestInfo | URL, init?: RequestInit) => {
      await trava;
      return impl(i, init);
    }) as typeof fetch;
    const res = await handleRequest(reativarReq("email=a%40example.com"), reativarEnv(), lento, ctx);
    assert.equal(res.status, 200);
    assert.equal(calls.length, 0);
    soltar();
    await Promise.all(pendentes);
    assert.ok(calls.includes("POST api.kit.com/v4/subscribers"), "contato da lista segue o fluxo com confirmação");
  });

  it("fora da lista Pending, ou sem chave da Brevo, não chama o Kit", async () => {
    for (const [lists, extra] of [[[3], {}], [null, {}], [[7], { BREVO_DIARIA_API_KEY: undefined }]] as const) {
      const { impl, calls } = reativarFetch("inactive", lists as number[] | null);
      await handleRequest(reativarReq("email=a%40example.com"), reativarEnv(extra), impl);
      assert.ok(!calls.some((c) => c.includes("api.kit.com")), calls.join(","));
    }
  });

  it("sexto pedido do mesmo IP recebe 429 e não chama nada", async () => {
    const env = reativarEnv();
    for (let i = 1; i <= 5; i++) {
      const { impl } = reativarFetch(null);
      const res = await handleRequest(reativarReq(`email=a${i}%40example.com`), env, impl);
      assert.equal(res.status, 200);
    }
    const { impl, calls } = reativarFetch(null);
    const res = await handleRequest(reativarReq("email=a6%40example.com"), env, impl);
    assert.equal(res.status, 429);
    assert.deepEqual(calls, []);
    const chaves = [...(env.RATE_LIMIT as ReturnType<typeof fakeKv>).store.keys()];
    assert.ok(chaves.every((k) => !k.includes("@")));
  });

  it("teto por hora vale entre IPs diferentes", async () => {
    const env = reativarEnv();
    for (let i = 0; i < TOKENLESS_GLOBAL_LIMIT; i++) {
      const { impl } = reativarFetch(null, null);
      await handleRequest(reativarReq("email=a%40example.com", "POST", `198.51.100.${i}`), env, impl);
    }
    const { impl, calls } = reativarFetch(null);
    const res = await handleRequest(reativarReq("email=a%40example.com", "POST", "192.0.2.9"), env, impl);
    assert.equal(res.status, 429);
    assert.deepEqual(calls, []);
  });

  it("KV ausente ou com erro fecha o caminho sem token", async () => {
    for (const RATE_LIMIT of [undefined, fakeKv({}, true)]) {
      const { impl, calls } = reativarFetch("inactive");
      const res = await handleRequest(reativarReq("email=a%40example.com"), reativarEnv({ RATE_LIMIT }), impl);
      assert.equal(res.status, 503);
      assert.deepEqual(calls, []);
    }
  });

  it("com token válido o GET confirma num passo, sem limite e sem depender do KV", async () => {
    const t = await computeReativarToken(SECRET, "a@example.com");
    for (let i = 0; i < 8; i++) {
      const { impl, calls } = reativarFetch("inactive");
      const res = await handleRequest(
        reativarReq(`email=a%40example.com&t=${t}&utm_campaign=semanal`, "GET"),
        reativarEnv({ RATE_LIMIT: fakeKv({}, true) }),
        impl,
      );
      assert.equal(res.status, 303);
      assert.equal(res.headers.get("Access-Control-Allow-Origin"), null);
      assert.ok(calls.includes("POST api.kit.com/v4/subscribers"));
    }
  });

  it("lista padrão é a do platform.config.json", () => {
    const cfg = JSON.parse(readFileSync(new URL("../platform.config.json", import.meta.url), "utf8"));
    assert.equal(DEFAULT_BREVO_DIARIA_LIST_ID, cfg.brevo_diaria.list_id);
  });
});

// ── retrospectiva ────────────────────────────────────────────────────────

function retroEnv(rate = fakeKv()): RetroEnv {
  const emails = JSON.stringify(["a1@example.com"]);
  return {
    ARTICLES: fakeKv(),
    ALLOWLIST: fakeKv({
      emails,
      "emails-manual-de-bolso": emails,
      [`apoiadorconteudo:${"a".repeat(32)}`]: "a1@example.com",
    }),
    RATE_LIMIT: rate,
  };
}

function retroGet(env: RetroEnv, path: string, query: string, ip = "203.0.113.7") {
  return handleGet(
    new Request(`https://retrospectiva.diar.ia.br/${path}?${query}`, { headers: { "CF-Connecting-IP": ip } }),
    env,
  );
}

describe("retrospectiva: limite por IP no ?email= (#16373)", () => {
  for (const path of ["2607", "manual-de-bolso/2607"]) {
    it(`/${path}: nono e-mail diferente do mesmo IP recebe 429; token não tem limite`, async () => {
      const env = retroEnv();
      for (let i = 1; i <= GATE_RATE_LIMIT; i++) {
        assert.notEqual((await retroGet(env, path, `email=a${i}%40example.com`)).status, 429);
      }
      assert.equal((await retroGet(env, path, "email=a9%40example.com")).status, 429);
      // o mesmo leitor recarregando não consome nem é barrado
      assert.notEqual((await retroGet(env, path, "email=a1%40example.com")).status, 429);
      assert.notEqual((await retroGet(env, path, `t=${"a".repeat(32)}`)).status, 429);
      const gravado = [...(env.RATE_LIMIT as ReturnType<typeof fakeKv>).store.values()].join();
      assert.ok(!gravado.includes("@"));
    });
  }

  it("a chave é comum aos handlers, inclusive o semanal", async () => {
    const env = retroEnv();
    for (let i = 1; i <= GATE_RATE_LIMIT; i++) await retroGet(env, "2607", `email=a${i}%40example.com`);
    for (const path of ["manual-de-bolso/2607", "claude-em-dia/261220", "atualiza-ai/261221"]) {
      const res = await retroGet(env, path, "email=a9%40example.com");
      assert.equal(res.status, 429, path);
    }
  });

  it("erro do KV fecha o ?email= e não afeta o token", async () => {
    const env = retroEnv(fakeKv({}, true));
    assert.equal((await retroGet(env, "2607", "email=a1%40example.com")).status, 429);
    assert.notEqual((await retroGet(env, "2607", `t=${"a".repeat(32)}`)).status, 429);
  });
});

// ── cursos ───────────────────────────────────────────────────────────────

async function cursosEnv(broken = false): Promise<CursosEnv> {
  const seed: Record<string, string> = {};
  for (let i = 1; i <= 9; i++) seed[await subscriberKvKey(`a${i}@example.com`)] = "1";
  return {
    ASSETS: { fetch: async () => new Response("TEASER", { headers: { "Content-Type": "text/plain" } }) } as unknown as Fetcher,
    CURSOS_SUBSCRIBERS: fakeKv(seed, broken),
    COOKIE_HMAC_SECRET: "segredo-de-teste",
  } as CursosEnv;
}

function cursosGet(env: CursosEnv, i: number, headers: Record<string, string> = {}) {
  return cursos.fetch(
    new Request(`https://cursos.diar.ia.br/?email=a${i}%40example.com`, {
      headers: { "CF-Connecting-IP": "203.0.113.8", ...headers },
    }),
    env,
  );
}

describe("cursos: limite por IP no ?email= (#16373)", () => {
  it("nono pedido do mesmo IP serve o trecho público sem cookie; quem tem sessão segue", async () => {
    const env = await cursosEnv();
    let cookie = "";
    for (let i = 1; i <= 8; i++) {
      const res = await cursosGet(env, i);
      cookie = res.headers.get("Set-Cookie") ?? "";
      assert.ok(cookie, `pedido ${i}`);
    }
    const nono = await cursosGet(env, 9);
    assert.equal(nono.headers.get("Set-Cookie"), null);
    assert.equal(await nono.text(), "TEASER");
    const comSessao = await cursosGet(env, 9, { Cookie: cookie.split(";")[0] });
    assert.notEqual(await comSessao.text(), "TEASER");
  });

  it("erro do KV no limite serve o trecho público", async () => {
    const res = await cursosGet(await cursosEnv(true), 1);
    assert.equal(res.headers.get("Set-Cookie"), null);
    assert.equal(await res.text(), "TEASER");
  });
});
