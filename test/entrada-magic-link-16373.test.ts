/**
 * #16373 item 3: `POST` nos gates de apoio manda o link mágico, responde sempre
 * igual e tem limite por IP e por e-mail. KV e Brevo falsos; nenhuma rede.
 *
 * Formato de `POST /v3/smtp/email` (`{sender, to, subject, htmlContent}`,
 * header `api-key`, 201 `{messageId}`):
 * https://developers.brevo.com/reference/sendtransacemail
 * `plan[]` de `GET /v3/account` (`type`, `creditsType`, `credits`):
 * https://developers.brevo.com/reference/get-account
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import worker, { handleGet, resolveApoioIdentity, type Env } from "../workers/retrospectiva/src/index.ts";
import {
  ENTRADA_EMAIL_LIMIT,
  ENTRADA_GLOBAL_LIMIT,
  ENTRADA_WINDOW_MS,
  EntradaLimiter,
} from "../workers/retrospectiva/src/entrada-limiter.ts";
import {
  ENTRADA_IP_LIMIT,
  ENTRADA_TOKEN_KV_PREFIX,
  ENTRADA_TOKEN_TTL_SEC,
  handleEntradaPost,
  resolveEntradaAlvo,
} from "../workers/retrospectiva/src/entrada.ts";

import { entradaTetoGlobalKey } from "../scripts/lib/shared/entrada-teto-alarm-key.ts";
import {
  buildEntradaLimitFindings,
  EntradaLimitAlarmError,
  RETROSPECTIVA_RATE_LIMIT_KV_ID,
} from "../scripts/lib/retrospectiva-entrada-limit-alarm.ts";
import { main, readThenRegister } from "../scripts/worker-dlq-alarm.ts";

const HOST = "https://retrospectiva.diar.ia.br";
const APOIADOR = "apoia@example.com";

function fakeKv(seed: Record<string, string> = {}) {
  const store = new Map(Object.entries(seed));
  const opcoes = new Map<string, KVNamespacePutOptions | undefined>();
  return {
    store,
    opcoes,
    async get(key: string) {
      return store.get(key) ?? null;
    },
    async put(key: string, value: string, options?: KVNamespacePutOptions) {
      store.set(key, value);
      opcoes.set(key, options);
    },
  } as unknown as KVNamespace & {
    store: Map<string, string>;
    opcoes: Map<string, KVNamespacePutOptions | undefined>;
  };
}

/** Namespace falso em cima da classe REAL; `blockConcurrencyWhile` serializa como no runtime. */
function fakeLimiter() {
  const data = new Map<string, unknown>();
  let fila: Promise<unknown> = Promise.resolve();
  const obj = new EntradaLimiter({
    storage: {
      // A espera deixa pedidos paralelos se cruzarem entre ler e gravar; sem ela a trava não é testada.
      get: async (k: string) => {
        const lido = structuredClone(data.get(k)); // lê ANTES de esperar
        await new Promise((r) => setTimeout(r, 2));
        return lido;
      },
      put: async (k: string, v: unknown) => void data.set(k, structuredClone(v)),
    },
    blockConcurrencyWhile: <T>(fn: () => Promise<T>) => {
      const r = fila.then(fn);
      fila = r.catch(() => {});
      return r;
    },
  } as unknown as DurableObjectState);
  return {
    idFromName: (name: string) => name,
    get: () => ({ fetch: (url: string, init?: RequestInit) => obj.fetch(new Request(url, init)) }),
  } as unknown as DurableObjectNamespace;
}

/** Resposta de `GET /v3/account`; a consulta não entra em `sent`, que conta só os envios. */
const conta = (credits: number) =>
  new Response(JSON.stringify({ plan: [{ type: "free", creditsType: "sendLimit", credits }] }), { status: 200 });
const ehConta = (input: unknown) => String(input).endsWith("/v3/account");

function fakeBrevo(status = 201, respostaConta: () => Response = () => conta(300)) {
  const sent: Array<{ url: string; body: any }> = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (ehConta(input)) return respostaConta();
    sent.push({ url: String(input), body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify({ messageId: "<x@y>" }), { status });
  }) as typeof fetch;
  return { impl, sent };
}

function env(extra: Partial<Env> = {}): Env {
  return {
    ARTICLES: fakeKv({
      "article:2611": "<p>completo</p>",
      "manual-de-bolso:2611": "<p>guia</p>",
      "semanal:claude-em-dia:261220": "<p>semanal</p>",
    }),
    ALLOWLIST: fakeKv({
      emails: JSON.stringify([APOIADOR]),
      "emails-manual-de-bolso": JSON.stringify(["conselho@example.com"]),
    }),
    RATE_LIMIT: fakeKv(),
    ENTRADA_LIMITER: fakeLimiter(),
    BREVO_API_KEY: "k",
    BREVO_SENDER_EMAIL: "envio@example.com",
    APOIO_GATE_ACCEPT_EMAIL: "false",
    ...extra,
  };
}

function post(path: string, email: string, ip = "203.0.113.9") {
  return new Request(`${HOST}${path}`, {
    method: "POST",
    headers: { "CF-Connecting-IP": ip, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ email }).toString(),
  });
}

async function pedir(e: Env, brevo: ReturnType<typeof fakeBrevo>, email: string, path = "/2611", ip?: string) {
  const res = await handleEntradaPost(post(path, email, ip), e, resolveEntradaAlvo(path)!, HOST, undefined, brevo.impl);
  return { status: res.status, headers: [...res.headers], body: await res.text() };
}

const tokenDoLink = (html: string) => /\?t=([0-9a-f]{32})"/.exec(html)![1];

describe("resolveEntradaAlvo (#16373)", () => {
  it("só gates de apoio", () => {
    assert.deepEqual(resolveEntradaAlvo("/2611"), { path: "/2611", allowlistKey: "emails", conteudoKey: "article:2611" });
    assert.equal(resolveEntradaAlvo("/manual-de-bolso/2611.pdf")?.path, "/manual-de-bolso/2611");
    assert.equal(resolveEntradaAlvo("/claude-em-dia/261220")?.allowlistKey, "emails-manual-de-bolso");
    assert.equal(resolveEntradaAlvo("/aniversario2026"), null);
    assert.equal(resolveEntradaAlvo("/"), null);
  });
});

describe("POST do link mágico (#16373)", () => {
  it("apoiador recebe o link e o token abre o conteúdo", async () => {
    const e = env();
    const brevo = fakeBrevo();
    await pedir(e, brevo, ` ${APOIADOR.toUpperCase()} `);
    assert.equal(brevo.sent.length, 1);
    assert.equal(brevo.sent[0].url, "https://api.brevo.com/v3/smtp/email");
    assert.deepEqual(brevo.sent[0].body.to, [{ email: APOIADOR }]);
    const token = tokenDoLink(brevo.sent[0].body.htmlContent);
    const url = new URL(`${HOST}/2611?t=${token}`);
    assert.equal((await resolveApoioIdentity(url, e)).email, APOIADOR);
    assert.match(await (await handleGet(new Request(url), e)).text(), /completo/);
  });

  it("o link aponta para o conteúdo pedido e o token é gravado com validade de 30 dias", async () => {
    assert.equal(ENTRADA_TOKEN_TTL_SEC, 30 * 24 * 60 * 60);
    for (const [path, email] of [
      ["/2611", APOIADOR],
      ["/manual-de-bolso/2611", "conselho@example.com"],
      ["/claude-em-dia/261220", "conselho@example.com"],
    ]) {
      const e = env();
      const brevo = fakeBrevo();
      await pedir(e, brevo, email, path);
      assert.equal(brevo.sent.length, 1, path);
      const html: string = brevo.sent[0].body.htmlContent;
      const token = tokenDoLink(html);
      assert.deepEqual(
        [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]),
        [`${HOST}${path}?t=${token}`],
      );
      const kv = e.ALLOWLIST as ReturnType<typeof fakeKv>;
      const chave = `${ENTRADA_TOKEN_KV_PREFIX}${token}`;
      assert.equal(kv.store.get(chave), email, path);
      assert.deepEqual(kv.opcoes.get(chave), { expirationTtl: ENTRADA_TOKEN_TTL_SEC }, path);
    }
  });

  it("resposta igual para apoiador, desconhecido, e-mail inválido e falha de envio", async () => {
    const e = env();
    const brevo = fakeBrevo();
    const ok = await pedir(e, brevo, APOIADOR);
    assert.deepEqual(await pedir(e, brevo, "outro@example.com"), ok);
    assert.deepEqual(await pedir(e, brevo, "lixo"), ok);
    assert.equal(brevo.sent.length, 1);
    assert.deepEqual(await pedir(env(), fakeBrevo(400), APOIADOR), ok);
    const lanca = { impl: (async (u: unknown) => { if (ehConta(u)) return conta(300); throw new Error("rede"); }) as typeof fetch, sent: [] };
    assert.deepEqual(await pedir(env(), lanca, APOIADOR), ok);
  });

  it("allowlist é a do conteúdo pedido", async () => {
    const brevo = fakeBrevo();
    await pedir(env(), brevo, APOIADOR, "/manual-de-bolso/2611");
    assert.equal(brevo.sent.length, 0);
  });

  it("limite por e-mail, mesmo trocando de IP", async () => {
    const e = env();
    const brevo = fakeBrevo();
    for (let i = 0; i < ENTRADA_EMAIL_LIMIT + 2; i++) await pedir(e, brevo, APOIADOR, "/2611", `198.51.100.${i}`);
    assert.equal(brevo.sent.length, ENTRADA_EMAIL_LIMIT);
  });

  it("#16863: POSTs paralelos não passam do limite por e-mail", async () => {
    const e = env();
    const brevo = fakeBrevo();
    await Promise.all(
      Array.from({ length: ENTRADA_EMAIL_LIMIT * 3 }, (_, i) => pedir(e, brevo, APOIADOR, "/2611", `198.51.100.${i}`)),
    );
    assert.equal(brevo.sent.length, ENTRADA_EMAIL_LIMIT);
  });

  it("#16508: teto global é 50 por 24 h (decisão do editor de 27/12/2026)", () => {
    assert.equal(ENTRADA_GLOBAL_LIMIT, 50);
  });

  it("#16863: teto global somando todos os e-mails", async () => {
    const emails = Array.from({ length: ENTRADA_GLOBAL_LIMIT + 3 }, (_, i) => `a${i}@example.com`);
    const e = env({ ALLOWLIST: fakeKv({ emails: JSON.stringify(emails) }) });
    const brevo = fakeBrevo();
    await Promise.all(emails.map((email, i) => pedir(e, brevo, email, "/2611", `198.51.100.${i}`)));
    assert.equal(brevo.sent.length, ENTRADA_GLOBAL_LIMIT);
  });

  it("a vaga do teto global volta depois de 24 h, não antes", async (t) => {
    const DIA_MS = 24 * 60 * 60 * 1000;
    assert.equal(ENTRADA_WINDOW_MS, DIA_MS);
    const inicio = Date.UTC(2026, 11, 27, 12);
    t.mock.timers.enable({ apis: ["Date"], now: inicio });
    const ns = fakeLimiter();
    const stub = ns.get(ns.idFromName("envios"));
    const reservar = async (hash: string) =>
      (await (
        await stub.fetch("https://entrada-limiter/reserve", { method: "POST", body: JSON.stringify({ hash }) })
      ).json()) as { ok: boolean; motivo?: string };
    for (let i = 0; i < ENTRADA_GLOBAL_LIMIT; i++) assert.equal((await reservar(`h${i}`)).ok, true);
    t.mock.timers.setTime(inicio + DIA_MS - 1);
    assert.deepEqual(await reservar("outro"), { ok: false, motivo: "global" });
    t.mock.timers.setTime(inicio + DIA_MS);
    assert.equal((await reservar("outro")).ok, true);
  });

  it("#16912: dois e-mails no limite não travam os demais; teto global cheio vai pro log sem e-mail", async (t) => {
    const erros = t.mock.method(console, "error", () => {});
    const emails = Array.from({ length: ENTRADA_GLOBAL_LIMIT + 1 }, (_, i) => `a${i}@example.com`);
    const e = env({ ALLOWLIST: fakeKv({ emails: JSON.stringify(emails) }) });
    const brevo = fakeBrevo();
    let ip = 0;
    const de = (email: string) => pedir(e, brevo, email, "/2611", `198.51.100.${ip++}`);
    for (const email of emails.slice(0, 2)) for (let i = 0; i < ENTRADA_GLOBAL_LIMIT; i++) await de(email);
    assert.equal(brevo.sent.length, 2 * ENTRADA_EMAIL_LIMIT);
    const livres = ENTRADA_GLOBAL_LIMIT - 2 * ENTRADA_EMAIL_LIMIT;
    assert.ok(livres >= 4, "sobra cota para pelo menos 4 outras pessoas");
    for (const email of emails.slice(2, 2 + livres)) await de(email);
    assert.equal(brevo.sent.length, ENTRADA_GLOBAL_LIMIT);
    assert.equal(erros.mock.callCount(), 0);
    const barrado = emails[2 + livres];
    await de(barrado);
    assert.equal(brevo.sent.length, ENTRADA_GLOBAL_LIMIT);
    assert.deepEqual(
      erros.mock.calls.map((c) => c.arguments),
      [["[retrospectiva] entrada: teto global de envios atingido"]],
    );
  });

  it("#16863: falha da Brevo não gasta a cota da pessoa", async () => {
    const e = env();
    const recusa = fakeBrevo(500);
    for (let i = 0; i < ENTRADA_EMAIL_LIMIT + 1; i++) await pedir(e, recusa, APOIADOR);
    let tentativas = 0;
    const lanca = { impl: (async (u: unknown) => { if (ehConta(u)) return conta(300); tentativas++; throw new Error("rede"); }) as typeof fetch, sent: [] };
    for (let i = 0; i < ENTRADA_EMAIL_LIMIT + 1; i++) await pedir(e, lanca, APOIADOR);
    assert.equal(recusa.sent.length + tentativas, 2 * (ENTRADA_EMAIL_LIMIT + 1));
    const ok = fakeBrevo();
    for (let i = 0; i < ENTRADA_EMAIL_LIMIT + 1; i++) await pedir(e, ok, APOIADOR);
    assert.equal(ok.sent.length, ENTRADA_EMAIL_LIMIT);
  });

  it("#17389: sem crédito não envia, devolve a cota, loga sem e-mail e responde igual", async (t) => {
    const erros = t.mock.method(console, "error", () => {});
    const e = env();
    const zerada = fakeBrevo(201, () => conta(0));
    const ok = await pedir(env(), fakeBrevo(), APOIADOR);
    for (let i = 0; i < ENTRADA_EMAIL_LIMIT + 1; i++) assert.deepEqual(await pedir(e, zerada, APOIADOR), ok);
    assert.equal(zerada.sent.length, 0);
    assert.deepEqual(
      erros.mock.calls.map((c) => c.arguments),
      Array(ENTRADA_EMAIL_LIMIT + 1).fill(["[retrospectiva] entrada: Brevo sem crédito de envio, link não enviado"]),
    );
    const kv = e.ALLOWLIST as ReturnType<typeof fakeKv>;
    assert.ok(![...kv.store.keys()].some((k) => k.startsWith(ENTRADA_TOKEN_KV_PREFIX)));
    const comCredito = fakeBrevo(201, () => conta(1));
    for (let i = 0; i < ENTRADA_EMAIL_LIMIT + 1; i++) await pedir(e, comCredito, APOIADOR);
    assert.equal(comCredito.sent.length, ENTRADA_EMAIL_LIMIT);
  });

  it("#17389: consulta de créditos que falha não segura o envio e vai pro log", async (t) => {
    const erros = t.mock.method(console, "error", () => {});
    const brevo = fakeBrevo(201, () => new Response("{}", { status: 429 }));
    await pedir(env(), brevo, APOIADOR);
    assert.equal(brevo.sent.length, 1);
    assert.deepEqual(
      erros.mock.calls.map((c) => c.arguments),
      [["[retrospectiva] entrada: créditos da Brevo não conferidos, seguindo com o envio"]],
    );
  });

  it("limite por IP em e-mails diferentes; outro IP segue", async () => {
    const e = env();
    const brevo = fakeBrevo();
    for (let i = 0; i < ENTRADA_IP_LIMIT; i++) await pedir(e, brevo, `x${i}@example.com`);
    await pedir(e, brevo, APOIADOR);
    assert.equal(brevo.sent.length, 0);
    await pedir(e, brevo, APOIADOR, "/2611", "198.51.100.200");
    assert.equal(brevo.sent.length, 1);
  });

  it("responde antes do envio quando há ctx", async () => {
    const pendentes: Promise<unknown>[] = [];
    const brevo = fakeBrevo();
    await handleEntradaPost(post("/2611", APOIADOR), env(), resolveEntradaAlvo("/2611")!, HOST, {
      waitUntil: (p) => void pendentes.push(p),
    }, brevo.impl);
    assert.equal(pendentes.length, 1);
    await Promise.all(pendentes);
    assert.equal(brevo.sent.length, 1);
  });

  it("#16508: sem secret ou binding, o POST responde igual, nada sai e o log nomeia o que falta", async (t) => {
    const erros = t.mock.method(console, "error", () => {});
    // Só a chamada de envio passa por `rede`; a de créditos responde fora da contagem.
    const rede = t.mock.fn(async () => new Response("{}", { status: 201 }));
    t.mock.method(globalThis, "fetch", async (u: unknown) => (ehConta(u) ? conta(300) : rede()));
    const resposta = async (res: Response) => ({
      status: res.status,
      headers: [...res.headers],
      body: await res.text(),
    });
    const ok = await resposta(await worker.fetch(post("/2611", APOIADOR), env()));
    assert.equal(rede.mock.callCount(), 1);
    for (const nome of ["BREVO_API_KEY", "BREVO_SENDER_EMAIL", "ALLOWLIST", "RATE_LIMIT", "ENTRADA_LIMITER"] as const) {
      erros.mock.resetCalls();
      assert.deepEqual(await resposta(await worker.fetch(post("/2611", APOIADOR), env({ [nome]: undefined }))), ok);
      assert.deepEqual(erros.mock.calls.map((c) => c.arguments), [
        [`[retrospectiva] entrada: envio desligado, falta configurar ${nome}`],
      ]);
    }
    assert.equal(rede.mock.callCount(), 1);
  });

  it("#16508: sem secret a página não mostra o form de envio", async () => {
    const semSecret = { BREVO_API_KEY: undefined };
    const fechado = await (await handleGet(new Request(`${HOST}/2611?entrar=1`), env(semSecret))).text();
    assert.doesNotMatch(fechado, /<form/);
    const aberto = await (
      await handleGet(new Request(`${HOST}/2611?entrar=1`), env({ ...semSecret, APOIO_GATE_ACCEPT_EMAIL: "true" }))
    ).text();
    assert.match(aberto, /<form method="GET" action="\/2611">/);
  });

  it("com secret, o worker aceita o POST e as páginas de entrada têm o form", async () => {
    const e = env();
    assert.equal((await worker.fetch(post("/2611", "lixo"), e)).status, 303);
    assert.equal((await worker.fetch(post("/aniversario2026", "lixo"), e)).status, 405);
    for (const path of ["/2611", "/manual-de-bolso/2611", "/claude-em-dia/261220"]) {
      const html = await (await handleGet(new Request(`${HOST}${path}?entrar=1`), e)).text();
      assert.ok(html.includes(`<form method="POST" action="${path}">`), path);
    }
  });

  it("#16508: com o ?email= ligado o form também pede o link, e o ?email= segue abrindo", async () => {
    const e = env({ APOIO_GATE_ACCEPT_EMAIL: "true" });
    for (const path of ["/2611", "/manual-de-bolso/2611", "/claude-em-dia/261220"]) {
      const html = await (await handleGet(new Request(`${HOST}${path}?entrar=1`), e)).text();
      assert.ok(html.includes(`<form method="POST" action="${path}">`), path);
      assert.doesNotMatch(html, /method="GET"/, path);
    }
    const direto = await handleGet(new Request(`${HOST}/2611?email=${APOIADOR}`), e);
    assert.match(await direto.text(), /completo/);
  });

  it("#16508: resposta, cabeçalhos e log não trazem e-mail nem token; falha de envio vai pro log", async (t) => {
    const erros = t.mock.method(console, "error", () => {});
    const logs = t.mock.method(console, "log", () => {});
    let corpo = "";
    t.mock.method(globalThis, "fetch", async (url: unknown, init: RequestInit) => {
      if (ehConta(url)) return conta(300);
      corpo = String(init.body);
      return new Response("{}", { status: 500 });
    });
    const res = await worker.fetch(post("/2611", APOIADOR), env());
    const pagina = await worker.fetch(new Request(`${HOST}${res.headers.get("Location")}`), env());
    const visivel = JSON.stringify([[...res.headers], await res.text(), [...pagina.headers], await pagina.text()]);
    const token = tokenDoLink(JSON.parse(corpo).htmlContent);
    const log = JSON.stringify([...erros.mock.calls, ...logs.mock.calls].map((c) => c.arguments));
    assert.match(log, /envio recusado pela Brevo \(HTTP 500\)/);
    for (const segredo of [APOIADOR, token]) {
      assert.ok(!visivel.includes(segredo) && !log.includes(segredo));
    }
  });

  it("#16508: o que o visitante digita não entra na resposta", async () => {
    const hostil = `"><script>x</script>@example.com`;
    const res = await pedir(env(), fakeBrevo(), hostil);
    assert.doesNotMatch(JSON.stringify(res), /script/);
  });

  it("#16508: pelo Worker, a resposta sai antes do envio (waitUntil)", async (t) => {
    let liberar!: () => void;
    const preso = new Promise<void>((r) => (liberar = r));
    t.mock.method(globalThis, "fetch", async (url: unknown) => {
      if (ehConta(url)) return conta(300);
      await preso;
      return new Response("{}", { status: 201 });
    });
    const pendentes: Promise<unknown>[] = [];
    let prazo: NodeJS.Timeout | undefined;
    const res = await Promise.race([
      worker.fetch(post("/2611", APOIADOR), env(), {
        waitUntil: (p: Promise<unknown>) => void pendentes.push(p),
      } as unknown as ExecutionContext),
      // Sem o prazo, a regressão (await no envio) trava a suíte em vez de falhar.
      new Promise<null>((r) => (prazo = setTimeout(() => r(null), 1000))),
    ]);
    clearTimeout(prazo);
    liberar();
    assert.ok(res, "a resposta esperou o envio terminar");
    assert.equal(res.status, 303);
    assert.equal(pendentes.length, 2); // envio + contagem de uso da página
    await Promise.all(pendentes);
  });

  it("#16508: POST de outra origem responde a mesma página e não envia", async (t) => {
    const erros = t.mock.method(console, "error", () => {});
    // Só a chamada de envio passa por `rede`; a de créditos responde fora da contagem.
    const rede = t.mock.fn(async () => new Response("{}", { status: 201 }));
    t.mock.method(globalThis, "fetch", async (u: unknown) => (ehConta(u) ? conta(300) : rede()));
    const pedirCom = async (headers: Record<string, string>, base = HOST) => {
      const req = new Request(`${base}/2611`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
        body: new URLSearchParams({ email: APOIADOR }).toString(),
      });
      const antes = rede.mock.callCount();
      const res = await worker.fetch(req, env());
      return {
        pagina: { status: res.status, headers: [...res.headers], body: await res.text() },
        enviou: rede.mock.callCount() > antes,
      };
    };
    const semOrigin = await pedirCom({});
    assert.equal(semOrigin.enviou, true);
    const aceitos: Array<[Record<string, string>, string?]> = [
      [{ Origin: HOST }],
      // Form servido com `Referrer-Policy: no-referrer`.
      [{ Origin: "null", "Sec-Fetch-Site": "same-origin" }],
      // Host de preview local: vale a origem do próprio pedido.
      [{ Origin: "http://localhost:8787" }, "http://localhost:8787"],
    ];
    for (const [headers, base] of aceitos) {
      assert.equal((await pedirCom(headers, base)).enviou, true, JSON.stringify(headers));
    }
    assert.equal(erros.mock.callCount(), 0);
    const barrados: Array<Record<string, string>> = [
      { Origin: "https://evil.example" },
      { Origin: "null" },
      { Origin: "null", "Sec-Fetch-Site": "cross-site" },
    ];
    for (const headers of barrados) {
      erros.mock.resetCalls();
      const r = await pedirCom(headers);
      assert.equal(r.enviou, false, JSON.stringify(headers));
      assert.deepEqual(r.pagina, semOrigin.pagina);
      assert.deepEqual(erros.mock.calls.map((c) => c.arguments), [
        ["[retrospectiva] entrada: POST de outra origem, nada enviado"],
      ]);
    }
  });
});

describe("reforço do pedido de link (#17248)", () => {
  it("IPv6: endereços do mesmo /64 dividem o limite por IP; outro /64 segue", async () => {
    const e = env();
    const brevo = fakeBrevo();
    for (let i = 0; i < ENTRADA_IP_LIMIT; i++) {
      await pedir(e, brevo, `x${i}@example.com`, "/2611", `2001:db8:1:2::${i + 1}`);
    }
    await pedir(e, brevo, APOIADOR, "/2611", "2001:0DB8:0001:0002:ffff:ffff:ffff:ffff");
    assert.equal(brevo.sent.length, 0);
    await pedir(e, brevo, APOIADOR, "/2611", "2001:db8:1:3::1");
    assert.equal(brevo.sent.length, 1);
  });

  it("conteúdo não publicado: não envia, não grava token nem gasta cota, e a resposta é a mesma", async (t) => {
    const erros = t.mock.method(console, "error", () => {});
    const casos = [
      ["/2612", APOIADOR, "article:2612"],
      ["/manual-de-bolso/2612", "conselho@example.com", "manual-de-bolso:2612"],
      ["/claude-em-dia/261227", "conselho@example.com", "semanal:claude-em-dia:261227"],
    ];
    const publicado = await pedir(env(), fakeBrevo(), APOIADOR);
    for (const [path, email, chave] of casos) {
      erros.mock.resetCalls();
      const e = env();
      const brevo = fakeBrevo();
      for (let i = 0; i < ENTRADA_EMAIL_LIMIT + 1; i++) {
        assert.deepEqual(await pedir(e, brevo, email, path), publicado, path);
      }
      assert.equal(brevo.sent.length, 0, path);
      assert.ok(![...(e.ALLOWLIST as ReturnType<typeof fakeKv>).store.keys()].some((k) => k.startsWith(ENTRADA_TOKEN_KV_PREFIX)));
      assert.deepEqual(erros.mock.calls[0].arguments, [
        `[retrospectiva] entrada: ${path} não está publicado, link não enviado`,
      ]);
      // Publicado depois, a cota da pessoa está inteira.
      (e.ARTICLES as ReturnType<typeof fakeKv>).store.set(chave, "<p>x</p>");
      for (let i = 0; i < ENTRADA_EMAIL_LIMIT + 1; i++) await pedir(e, brevo, email, path);
      assert.equal(brevo.sent.length, ENTRADA_EMAIL_LIMIT, path);
    }
  });

  it("POST responde 303 para uma página fixa; recarregá-la não envia", async (t) => {
    const rede = t.mock.fn(async () => new Response("{}", { status: 201 }));
    t.mock.method(globalThis, "fetch", async (u: unknown) => (ehConta(u) ? conta(300) : rede()));
    const e = env();
    for (const [path, email] of [["/2611", APOIADOR], ["/2611", "outro@example.com"], ["/2612", APOIADOR]]) {
      const res = await worker.fetch(post(path, email), e);
      assert.equal(res.status, 303);
      assert.equal(res.headers.get("Location"), "/pedido-recebido");
    }
    assert.equal(rede.mock.callCount(), 1);
    for (let i = 0; i < 3; i++) {
      const pagina = await worker.fetch(
        new Request(`${HOST}/pedido-recebido`, { headers: { Cookie: `__Host-diaria_retro_id=t=${"a".repeat(32)}` } }),
        e,
      );
      assert.equal(pagina.status, 200);
      // Fora dos gates: o cookie de identidade não entra nesta página.
      assert.doesNotMatch(pagina.headers.get("Vary") ?? "", /Cookie/);
      assert.match(await pagina.text(), /<h1>Pedido recebido<\/h1>/);
    }
    assert.equal(rede.mock.callCount(), 1);
  });

  it("teto global atingido grava a marca do dia que o alarme lê", async (t) => {
    t.mock.method(console, "error", () => {});
    const emails = Array.from({ length: ENTRADA_GLOBAL_LIMIT + 1 }, (_, i) => `a${i}@example.com`);
    const rate = fakeKv();
    const e = env({ ALLOWLIST: fakeKv({ emails: JSON.stringify(emails) }), RATE_LIMIT: rate });
    const brevo = fakeBrevo();
    const get = (k: string) => rate.store.get(k) ?? null;
    for (let i = 0; i < ENTRADA_GLOBAL_LIMIT; i++) await pedir(e, brevo, emails[i], "/2611", `198.51.100.${i}`);
    assert.deepEqual(buildEntradaLimitFindings(get, new Date()), []);
    await pedir(e, brevo, emails[ENTRADA_GLOBAL_LIMIT], "/2611", "203.0.113.200");
    const achados = buildEntradaLimitFindings(get, new Date());
    assert.equal(achados.length, 1);
    assert.equal(achados[0].fingerprint, `retrospectiva-entrada-global-limit:${new Date().toISOString().slice(0, 10)}`);
    assert.equal(achados[0].family, "evento");
  });

  it("recusas seguintes do mesmo dia não regravam a marca", async (t) => {
    t.mock.method(console, "error", () => {});
    const emails = Array.from({ length: ENTRADA_GLOBAL_LIMIT + 3 }, (_, i) => `a${i}@example.com`);
    const rate = fakeKv();
    const put = t.mock.method(rate, "put");
    const e = env({ ALLOWLIST: fakeKv({ emails: JSON.stringify(emails) }), RATE_LIMIT: rate });
    for (let i = 0; i < emails.length; i++) await pedir(e, fakeBrevo(), emails[i], "/2611", `198.51.100.${i}`);
    const marca = entradaTetoGlobalKey(new Date().toISOString().slice(0, 10));
    assert.equal(put.mock.calls.filter((c) => c.arguments[0] === marca).length, 1);
  });
});

describe("alarme do teto global da retrospectiva (#17248)", () => {
  const now = new Date("2026-12-28T01:00:00Z");

  it("lê ontem e hoje; um dia ilegível não cala o outro", () => {
    const lidas: string[] = [];
    assert.deepEqual(buildEntradaLimitFindings((k) => (lidas.push(k), null), now), []);
    assert.deepEqual(lidas, [entradaTetoGlobalKey("2026-12-27"), entradaTetoGlobalKey("2026-12-28")]);
    assert.throws(
      () =>
        buildEntradaLimitFindings((k) => {
          if (k === entradaTetoGlobalKey("2026-12-27")) throw new Error("leitura");
          return "1";
        }, now),
      (err: unknown) => err instanceof EntradaLimitAlarmError && err.findings.length === 1,
    );
  });

  it("erro de leitura faz a rodada do alarme falhar e ainda registra o que leu", (t) => {
    t.mock.method(console, "error", () => {});
    const registrados: unknown[] = [];
    const ok = readThenRegister(
      () =>
        buildEntradaLimitFindings((k) => {
          if (k === entradaTetoGlobalKey("2026-12-27")) throw new Error("leitura");
          return "1";
        }, now),
      (f) => (registrados.push(...f), true),
    );
    assert.equal(ok, false);
    assert.equal(registrados.length, 1);
  });

  it("main() lê os dois tetos e registra o da retrospectiva", async (t) => {
    t.mock.method(console, "log", () => {});
    const registrados: string[] = [];
    const code = await main({
      argv: [],
      worker: { url: "https://worker.example", token: "t" },
      fetchDlq: (async () => ({ items: [] })) as never,
      fetchFallbacks: (async () => []) as never,
      pollGet: () => null,
      retroGet: () => "1",
      register: (f) => (registrados.push(...f.map((x) => x.check)), true),
    });
    assert.equal(code, 0);
    assert.deepEqual([...new Set(registrados)], ["retrospectiva-entrada-global-limit"]);
  });

  it("o namespace lido é o RATE_LIMIT do wrangler.toml", () => {
    const toml = readFileSync(new URL("../workers/retrospectiva/wrangler.toml", import.meta.url), "utf8");
    const id = /binding = "RATE_LIMIT"\s*\nid = "([0-9a-f]{32})"/.exec(toml)?.[1];
    assert.equal(RETROSPECTIVA_RATE_LIMIT_KV_ID, id);
  });
});
