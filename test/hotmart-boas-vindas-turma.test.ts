/**
 * test/hotmart-boas-vindas-turma.test.ts (vjpixel/fluxo-criativo#46)
 *
 * E-mail de boas-vindas da turma Delegue ao Claude (produto 9237893), disparado
 * pelo webhook de compra aprovada da Hotmart no Worker `site`:
 * - compra aprovada da turma manda um e-mail pela Brevo, para o comprador;
 * - reenvio do mesmo webhook não manda de novo;
 * - outro produto, reembolso e chargeback não mandam;
 * - 1ª onda (até 21/12, 23h59 de Brasília) leva os bônus; depois, sem eles;
 * - BOAS_VINDAS_SEM_CONVERSA=1 tira a conversa individual do texto;
 * - falha da Brevo devolve 502 (a Hotmart reenvia) e não grava a marca;
 * - sem BREVO_API_KEY a venda é gravada, o e-mail não sai e o webhook dá 200.
 * Nenhum teste toca a rede: `fetch` é substituído.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import worker from "../workers/site/src/index.ts";
import type { Env } from "../workers/site/src/index.ts";
import { HOTMART_WEBHOOK_PATH } from "../scripts/lib/shared/hotmart-abandono.ts";
import {
  BOAS_VINDAS_KV_PREFIX,
  BOAS_VINDAS_PENDENTE_PREFIX,
  BOAS_VINDAS_RESERVA_PREFIX,
  BOAS_VINDAS_RESERVA_TTL_SECONDS,
  enviarBoasVindas,
  FIM_BONUS_MS,
  GRUPO_TURMA_URL,
  TURMA_PRODUTO_ID,
  ehCompraDaTurma,
  lerComprador,
  montarMensagem,
  montarMensagemConteudoAutentico,
  CONTEUDO_AUTENTICO_PRODUTO_ID,
  FICHA_PLANEJAMENTO_URL,
  AGENDA_CONVERSA_URL,
  ondaDaCompra,
  bonus2aOnda,
  FIM_BONUS_2A_ONDA_MS,
  INICIO_BONUS_2A_ONDA_MS,
  SESSAO_1H_DISPONIVEL,
} from "../scripts/lib/shared/hotmart-boas-vindas.ts";
import { makeTrackedKv, type TrackedKv } from "./_helpers/make-tracked-kv.ts";

const HOTTOK = "hottok-de-teste";
const APROVADA_1A_ONDA = Date.UTC(2026, 11, 18, 22, 0); // 18/12, 19h em Brasília
const APROVADA_2A_ONDA = FIM_BONUS_MS + 60_000;

/**
 * FONTE DA FIXTURE (#16055): documentação oficial da Hotmart, webhook v2.0.0,
 * "Eventos de pedido": https://developers.hotmart.com/docs/pt-BR/2.0.0/webhook/purchase-webhook/
 * Conferida pelo editor em 21/12/2026 (a doc devolve 403 só para acesso automatizado).
 * Campos que o código lê, todos conferidos: `event` (string, inclui PURCHASE_APPROVED),
 * `data.product.id` (integer), `data.purchase.status` (enum com APPROVED),
 * `data.buyer.email` (string) e `data.purchase.approved_date` (long, em ms desde 1970
 * UTC); `creation_date` também em ms. O exemplo JSON da doc usa status "STARTED":
 * copiar o exemplo inteiro como fixture exige trocar para APPROVED. O hottok vem no
 * cabeçalho X-HOTMART-HOTTOK. Sem captura real de comprador no repo (dado pessoal).
 */
function payload(opts: { event?: string; produto?: number; transacao?: string; aprovada?: number; email?: string; nome?: string; status?: string } = {}) {
  return {
    id: `evt-${opts.transacao ?? "HP1"}-${opts.event ?? "PURCHASE_APPROVED"}`,
    creation_date: opts.aprovada ?? APROVADA_1A_ONDA,
    event: opts.event ?? "PURCHASE_APPROVED",
    version: "2.0.0",
    data: {
      product: { id: opts.produto ?? TURMA_PRODUTO_ID, name: "Delegue ao Claude sem programar: turma ao vivo" },
      buyer: { email: opts.email ?? " maria.souza@example.com ", name: opts.nome ?? "MARIA de Souza", first_name: undefined },
      commissions: [{ value: 265.11, source: "PRODUCER", currency_value: "BRL" }],
      purchase: {
        transaction: opts.transacao ?? "HP1",
        status: opts.status ?? "APPROVED",
        approved_date: opts.aprovada ?? APROVADA_1A_ONDA,
        price: { value: 297, currency_value: "BRL" },
        offer: { code: "abc" },
        origin: { src: "aula", sck: "aula-1712-slide" },
      },
    },
  };
}

interface Chamada { url: string; body: Record<string, unknown> }
let chamadas: Chamada[] = [];
/** Resposta de GET /v3/account; não entra em `chamadas`, que conta só os envios. */
let respostaConta: () => Response = () => new Response("{}", { status: 200 });
const conta = (credits: number) => () => new Response(JSON.stringify({ plan: [{ type: "free", creditsType: "sendLimit", credits }] }), { status: 200 });
let respostaBrevo: () => Response = () => new Response(JSON.stringify({ messageId: "<x@brevo>" }), { status: 201 });
const fetchOriginal = globalThis.fetch;
const consoleOriginal = { log: console.log, warn: console.warn, error: console.error };
let logs: string[] = [];

beforeEach(() => {
  chamadas = [];
  logs = [];
  respostaConta = conta(300);
  respostaBrevo = () => new Response(JSON.stringify({ messageId: "<x@brevo>" }), { status: 201 });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith("/v3/account")) return respostaConta();
    chamadas.push({ url: String(input), body: JSON.parse(String(init?.body ?? "{}")) });
    return respostaBrevo();
  }) as typeof fetch;
  for (const k of ["log", "warn", "error"] as const) console[k] = (...a: unknown[]) => void logs.push(a.map(String).join(" "));
});
afterEach(() => {
  globalThis.fetch = fetchOriginal;
  Object.assign(console, consoleOriginal);
  // O e-mail do comprador nunca vai para o log.
  assert.ok(!logs.join("\n").includes("maria.souza"), "e-mail do comprador apareceu no log");
});

function envWith(kv: TrackedKv, overrides: Partial<Env> = {}): Env {
  return {
    ASSETS: { fetch: async () => new Response("asset", { status: 404 }) } as unknown as Env["ASSETS"],
    POLL: { get: async () => null } as unknown as Env["POLL"],
    CURSOS_SUBSCRIBERS: kv as unknown as KVNamespace,
    HOTMART_HOTTOK: HOTTOK,
    BREVO_API_KEY: "xkeysib-teste",
    ...overrides,
  };
}

function webhook(body: unknown): Request {
  return new Request(`https://diar.ia.br${HOTMART_WEBHOOK_PATH}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-HOTMART-HOTTOK": HOTTOK },
    body: JSON.stringify(body),
  });
}

const marcas = (kv: TrackedKv) => [...kv._map.keys()].filter((k) => k.startsWith(BOAS_VINDAS_KV_PREFIX));

describe("boas-vindas da turma: regras puras", () => {
  it("só compra aprovada da turma com status APPROVED", () => {
    assert.equal(ehCompraDaTurma(payload()), true);
    assert.equal(ehCompraDaTurma(payload({ produto: 8596324 })), false);
    assert.equal(ehCompraDaTurma(payload({ event: "PURCHASE_REFUNDED" })), false);
    assert.equal(ehCompraDaTurma(payload({ event: "PURCHASE_CHARGEBACK" })), false);
    assert.equal(ehCompraDaTurma(payload({ status: "REFUNDED" })), false);
  });

  it("lê e-mail e primeiro nome, e recusa e-mail inválido", () => {
    assert.deepEqual(lerComprador(payload()), { email: "maria.souza@example.com", primeiroNome: "Maria" });
    assert.equal(lerComprador(payload({ email: "sem-arroba" })), null);
    assert.equal(lerComprador(payload({ nome: "" }))?.primeiroNome, null);
  });

  it("a 1ª onda vai até 21/12 às 23h59 de Brasília", () => {
    assert.equal(ondaDaCompra(Date.UTC(2026, 11, 22, 2, 59)), 1); // 21/12 23h59 BRT
    assert.equal(ondaDaCompra(Date.UTC(2026, 11, 22, 3, 0)), 2); // 22/12 00h00 BRT
  });

  it("o texto da 2ª onda não fala em bônus; o da 1ª fala, com ou sem conversa", () => {
    const m2 = montarMensagem("Maria", 2, false);
    assert.ok(!/bônus da 1ª onda|Ficha de Planejamento|conversa individual|sessão individual/i.test(m2.texto));
    assert.ok(m2.texto.includes(GRUPO_TURMA_URL) && m2.texto.includes("18/01") && m2.texto.includes("19h às 21h"));
    const m1 = montarMensagem("Maria", 1, true);
    assert.ok(m1.texto.includes("conversa individual") && m1.texto.includes("24/01 e 04/02") && m1.texto.includes("Ficha de Planejamento"));
    const m1sem = montarMensagem("Maria", 1, false);
    assert.ok(!m1sem.texto.includes("conversa individual") && m1sem.texto.includes("24/01 e 04/02"));
  });

  it("a 1ª onda traz o link da Ficha; a conversa, como marcar", () => {
    const comConversa = montarMensagem("Maria", 1, true);
    assert.ok(comConversa.texto.includes(`Antes da conversa, preencha a Ficha de Planejamento: ${FICHA_PLANEJAMENTO_URL}`));
    assert.ok(!comConversa.texto.includes("10/01"));
    assert.ok(comConversa.html.includes(`<a href="${FICHA_PLANEJAMENTO_URL}">`));
    assert.ok(comConversa.texto.includes(AGENDA_CONVERSA_URL ? AGENDA_CONVERSA_URL : "O link para marcar a sua conversa chega por e-mail em breve."));
    assert.ok(!/domingo|20\/12/.test(comConversa.texto));
    const semConversa = montarMensagem("Maria", 1, false).texto;
    assert.ok(semConversa.includes(`Preencha a Ficha de Planejamento antes do primeiro encontro: ${FICHA_PLANEJAMENTO_URL}`) && !semConversa.includes("marcar a sua conversa"));
    assert.ok(!montarMensagem("Maria", 2, false).texto.includes(FICHA_PLANEJAMENTO_URL));
    assert.ok(!/Ficha de Planejamento[^.]*PDF/.test(comConversa.texto));
  });

  it("2ª onda: bônus só no período, e a sessão de 1 hora só enquanto houver vaga (fluxo-criativo#87)", () => {
    assert.equal(bonus2aOnda(INICIO_BONUS_2A_ONDA_MS - 1, true), "nenhum");
    assert.equal(bonus2aOnda(INICIO_BONUS_2A_ONDA_MS, true), "ficha_e_sessao");
    assert.equal(bonus2aOnda(Date.UTC(2027, 0, 17, 2, 59), true), "ficha_e_sessao"); // 16/01 23h59 BRT
    assert.equal(bonus2aOnda(FIM_BONUS_2A_ONDA_MS + 1, true), "nenhum");
    assert.equal(bonus2aOnda(INICIO_BONUS_2A_ONDA_MS, false), "ficha");
    const com = montarMensagem("Maria", 2, false, "ficha_e_sessao").texto;
    assert.ok(com.includes("sessão individual de 1 hora") && com.includes("24/01 e 04/02") && com.includes(FICHA_PLANEJAMENTO_URL));
    assert.ok(!/30 minutos|1ª onda|conversa/i.test(com));
    const sem = montarMensagem("Maria", 2, false, "ficha").texto;
    assert.ok(sem.includes(FICHA_PLANEJAMENTO_URL) && !sem.includes("sessão individual"));
  });

  it("todas as versões citam o Guia do Curso e as skills", () => {
    for (const m of [montarMensagem("Maria", 1, true), montarMensagem("Maria", 1, false), montarMensagem("Maria", 2, false)]) {
      assert.ok(m.texto.includes("Guia do Curso em PDF") && m.texto.includes("as skills usadas nas demonstrações"));
    }
  });

  it("todas as versões dizem que o guia das 6 partes já está na área de membros", () => {
    for (const m of [montarMensagem("Maria", 1, true), montarMensagem("Maria", 2, false)]) {
      assert.ok(m.texto.includes('Lá já está disponível o bônus para todos: o guia "As 6 partes de um bom prompt", em PDF.'));
    }
  });

  it("escapa o nome no HTML", () => {
    assert.ok(!montarMensagem("<b>", 2, false).html.includes("<b>,"));
  });
});

describe("boas-vindas da turma: webhook", () => {
  it("compra aprovada manda um e-mail pela Brevo, de pixel@diar.ia.br, para o comprador", async () => {
    const kv = makeTrackedKv({}, { listPageSize: 1 });
    const res = await worker.fetch(webhook(payload()), envWith(kv));
    assert.equal(res.status, 200);
    assert.equal(chamadas.length, 1);
    const c = chamadas[0]!;
    assert.equal(c.url, "https://api.brevo.com/v3/smtp/email");
    assert.deepEqual(c.body.to, [{ email: "maria.souza@example.com", name: "Maria" }]);
    assert.deepEqual(c.body.sender, { email: "pixel@diar.ia.br", name: "Pixel" });
    assert.ok(String(c.body.textContent).startsWith("Oi, Maria!"));
    assert.ok(String(c.body.textContent).includes("conversa individual"));
    assert.deepEqual(marcas(kv), [`${BOAS_VINDAS_KV_PREFIX}HP1`]);
    // A marca não guarda dado pessoal.
    assert.ok(!kv._map.get(`${BOAS_VINDAS_KV_PREFIX}HP1`)!.includes("maria"));
  });

  it("reenvio do mesmo webhook não manda de novo", async () => {
    const kv = makeTrackedKv({}, { listPageSize: 1 });
    await worker.fetch(webhook(payload()), envWith(kv));
    const res = await worker.fetch(webhook(payload()), envWith(kv));
    assert.equal(res.status, 200);
    assert.equal(chamadas.length, 1);
  });

  it("outro produto, reembolso e chargeback não mandam", async () => {
    const kv = makeTrackedKv({}, { listPageSize: 1 });
    for (const p of [payload({ produto: 8576469 }), payload({ event: "PURCHASE_REFUNDED" }), payload({ event: "PURCHASE_CHARGEBACK" })]) {
      assert.equal((await worker.fetch(webhook(p), envWith(kv))).status, 200);
    }
    assert.equal(chamadas.length, 0);
    assert.deepEqual(marcas(kv), []);
  });

  it("compra depois de 21/12 recebe o texto sem os bônus da 1ª onda", async () => {
    const kv = makeTrackedKv({}, { listPageSize: 1 });
    await worker.fetch(webhook(payload({ aprovada: APROVADA_2A_ONDA })), envWith(kv));
    assert.equal(chamadas.length, 1);
    assert.ok(!/bônus da 1ª onda/i.test(String(chamadas[0]!.body.textContent)));
  });

  it("compra na 2ª onda recebe os bônus dela pelo webhook (fluxo-criativo#87)", async () => {
    const kv = makeTrackedKv({}, { listPageSize: 1 });
    await worker.fetch(webhook(payload({ aprovada: INICIO_BONUS_2A_ONDA_MS + 60_000 })), envWith(kv));
    const texto = String(chamadas[0]!.body.textContent);
    assert.ok(texto.includes(FICHA_PLANEJAMENTO_URL));
    assert.equal(texto.includes("sessão individual de 1 hora"), SESSAO_1H_DISPONIVEL);
  });

  it("com BOAS_VINDAS_SEM_CONVERSA=1 a 1ª onda sai sem a conversa individual", async () => {
    const kv = makeTrackedKv({}, { listPageSize: 1 });
    await worker.fetch(webhook(payload()), envWith(kv, { BOAS_VINDAS_SEM_CONVERSA: "1" }));
    const texto = String(chamadas[0]!.body.textContent);
    assert.ok(texto.includes("Ficha de Planejamento"));
    assert.ok(!texto.includes("conversa individual"));
  });

  it("Conteúdo Autêntico: manda o texto próprio uma vez só, sem onda (fluxo-criativo#59)", async () => {
    const kv = makeTrackedKv({}, { listPageSize: 1 });
    const compra = () => webhook(payload({ produto: CONTEUDO_AUTENTICO_PRODUTO_ID }));
    assert.equal((await worker.fetch(compra(), envWith(kv))).status, 200);
    assert.equal((await worker.fetch(compra(), envWith(kv))).status, 200);
    assert.equal(chamadas.length, 1);
    assert.equal(chamadas[0].body.subject, "Seu acesso ao Conteúdo Autêntico com IA");
    assert.deepEqual(chamadas[0].body.tags, ["boas-vindas-conteudo-autentico"]);
    assert.doesNotMatch(String(chamadas[0].body.textContent), /turma|18\/01|WhatsApp/);
    assert.equal(JSON.parse(String(kv._map.get(`${BOAS_VINDAS_KV_PREFIX}HP1`))).onda, null);
    const reembolso = webhook(payload({ produto: CONTEUDO_AUTENTICO_PRODUTO_ID, event: "PURCHASE_REFUNDED", transacao: "HP2" }));
    await worker.fetch(reembolso, envWith(kv));
    assert.equal(chamadas.length, 1);
    assert.match(montarMensagemConteudoAutentico(null).texto, /^Oi!/);
  });

  it("sem créditos na Brevo: não manda, grava pendência e devolve 502; com créditos, manda e limpa (fluxo-criativo#67)", async () => {
    const kv = makeTrackedKv({}, { listPageSize: 1 });
    const pendencia = "hotmart:boas-vindas-pendente:HP1";
    respostaConta = conta(0);
    assert.equal((await worker.fetch(webhook(payload()), envWith(kv))).status, 502);
    assert.equal(chamadas.length, 0);
    assert.deepEqual(marcas(kv), []);
    assert.equal(JSON.parse(String(kv._map.get(pendencia))).motivo, "sem_creditos");
    respostaConta = conta(1);
    assert.equal((await worker.fetch(webhook(payload()), envWith(kv))).status, 200);
    assert.equal(chamadas.length, 1);
    assert.equal(marcas(kv).length, 1);
    assert.ok(!kv._map.has(pendencia));
  });

  // Formato de `plan[]` do exemplo oficial: https://developers.brevo.com/reference/get-account
  it("#17164: crédito de SMS não conta como crédito de e-mail", async () => {
    const plan = (email: number) => () =>
      new Response(JSON.stringify({ plan: [
        { type: "free", creditsType: "sendLimit", credits: email },
        { type: "sms", creditsType: "sendLimit", credits: 15 },
      ] }), { status: 200 });
    const kv = makeTrackedKv();
    respostaConta = plan(0);
    const res = await enviarBoasVindas(payload(), "HP1", envWith(kv), APROVADA_1A_ONDA);
    assert.deepEqual(res, { status: "erro", motivo: "brevo_sem_creditos" });
    assert.equal(chamadas.length, 0);
    assert.deepEqual(marcas(kv), []);
    respostaConta = plan(250);
    assert.equal((await enviarBoasVindas(payload(), "HP1", envWith(kv), APROVADA_1A_ONDA)).status, "enviado");
  });

  it("consulta de créditos com erro não segura o e-mail", async () => {
    const kv = makeTrackedKv();
    respostaConta = () => new Response("{}", { status: 500 });
    assert.equal((await worker.fetch(webhook(payload()), envWith(kv))).status, 200);
    assert.equal(chamadas.length, 1);
  });

  it("falha da Brevo devolve 502 e não grava a marca; o reenvio manda", async () => {
    const kv = makeTrackedKv({}, { listPageSize: 1 });
    respostaBrevo = () => new Response("{}", { status: 500 });
    assert.equal((await worker.fetch(webhook(payload()), envWith(kv))).status, 502);
    assert.deepEqual(marcas(kv), []);
    respostaBrevo = () => new Response("{}", { status: 201 });
    assert.equal((await worker.fetch(webhook(payload()), envWith(kv))).status, 200);
    assert.equal(chamadas.length, 2);
    assert.equal(marcas(kv).length, 1);
  });

  it("sem BREVO_API_KEY a venda é gravada, nada é enviado e o webhook dá 200", async () => {
    const kv = makeTrackedKv({}, { listPageSize: 1 });
    const res = await worker.fetch(webhook(payload()), envWith(kv, { BREVO_API_KEY: undefined }));
    assert.equal(res.status, 200);
    assert.equal(chamadas.length, 0);
    assert.ok([...kv._map.keys()].some((k) => k.startsWith("hotmart:venda:")));
    assert.ok(logs.some((l) => l.includes("BREVO_API_KEY ausente")));
  });
});

describe("boas-vindas da turma: reserva, pendência e 4xx permanente (#16048)", () => {
  it("duas execuções concorrentes da mesma transação mandam 1 só POST à Brevo", async () => {
    const kv = makeTrackedKv({}, { listPageSize: 1 });
    const env = envWith(kv);
    const [a, b] = await Promise.all([
      worker.fetch(webhook(payload()), env),
      worker.fetch(webhook(payload()), env),
    ]);
    assert.equal(chamadas.length, 1);
    // Quem perdeu a reserva recebe 502 (a Hotmart tenta de novo) ou, se chegou
    // depois da marca, 200.
    assert.ok([a.status, b.status].every((x) => x === 200 || x === 502));
    // O reenvio depois da marca gravada não manda de novo.
    assert.equal((await worker.fetch(webhook(payload()), env)).status, 200);
    assert.equal(chamadas.length, 1);
  });

  it("a reserva é gravada antes do POST, com TTL curto, e o fetch leva timeout", async () => {
    const kv = makeTrackedKv();
    let reservaVista = false;
    let sinal: AbortSignal | null | undefined;
    const fake = (async (_u: unknown, init?: RequestInit) => {
      reservaVista = [...kv._map.keys()].some((k) => k.startsWith(BOAS_VINDAS_RESERVA_PREFIX));
      sinal = init?.signal;
      return new Response("{}", { status: 201 });
    }) as typeof fetch;
    const r = await enviarBoasVindas(payload(), "HP1", { CURSOS_SUBSCRIBERS: kv as unknown as KVNamespace, BREVO_API_KEY: "k" }, Date.now(), fake);
    assert.equal(r.status, "enviado");
    assert.ok(reservaVista, "reserva não existia no momento do POST");
    assert.ok(sinal instanceof AbortSignal, "fetch sem AbortSignal");
    const put = kv.puts.find((p) => p.key.startsWith(BOAS_VINDAS_RESERVA_PREFIX))!;
    assert.equal(put.opts?.expirationTtl, BOAS_VINDAS_RESERVA_TTL_SECONDS);
  });

  it("reserva viva de outro envio: nenhum POST e 502 para a Hotmart tentar depois", async () => {
    const kv = makeTrackedKv({ [`${BOAS_VINDAS_RESERVA_PREFIX}HP1`]: "outro" });
    const res = await worker.fetch(webhook(payload()), envWith(kv));
    assert.equal(res.status, 502);
    assert.equal(chamadas.length, 0);
    assert.deepEqual(marcas(kv), []);
  });

  it("timeout ou resposta perdida mantém a reserva: o reenvio imediato não duplica", async () => {
    const kv = makeTrackedKv();
    globalThis.fetch = (async () => { throw new DOMException("timeout", "TimeoutError"); }) as typeof fetch;
    assert.equal((await worker.fetch(webhook(payload()), envWith(kv))).status, 502);
    assert.ok(kv._map.has(`${BOAS_VINDAS_RESERVA_PREFIX}HP1`));
    let posts = 0;
    globalThis.fetch = (async () => { posts++; return new Response("{}", { status: 201 }); }) as typeof fetch;
    assert.equal((await worker.fetch(webhook(payload()), envWith(kv))).status, 502);
    assert.equal(posts, 0);
  });

  it("5xx da Brevo solta a reserva para o reenvio mandar", async () => {
    const kv = makeTrackedKv();
    respostaBrevo = () => new Response("{}", { status: 503 });
    assert.equal((await worker.fetch(webhook(payload()), envWith(kv))).status, 502);
    assert.ok(!kv._map.has(`${BOAS_VINDAS_RESERVA_PREFIX}HP1`));
    assert.ok(!kv._map.has(`${BOAS_VINDAS_PENDENTE_PREFIX}HP1`));
  });

  it("sem BREVO_API_KEY grava a pendência da transação, sem dado pessoal", async () => {
    const kv = makeTrackedKv();
    const res = await worker.fetch(webhook(payload()), envWith(kv, { BREVO_API_KEY: undefined }));
    assert.equal(res.status, 200);
    const pend = kv._map.get(`${BOAS_VINDAS_PENDENTE_PREFIX}HP1`);
    assert.ok(pend, "pendência não gravada");
    assert.equal(JSON.parse(pend).motivo, "nao_configurado");
    assert.ok(!pend.includes("maria"));
  });

  it("comprador sem e-mail válido grava a pendência e responde 200", async () => {
    const kv = makeTrackedKv();
    const res = await worker.fetch(webhook(payload({ email: "sem-arroba" })), envWith(kv));
    assert.equal(res.status, 200);
    assert.equal(chamadas.length, 0);
    assert.equal(JSON.parse(kv._map.get(`${BOAS_VINDAS_PENDENTE_PREFIX}HP1`)!).motivo, "sem_email");
  });

  // Códigos de https://developers.brevo.com/docs/how-it-works
  it("4xx permanente da Brevo responde 200, grava a pendência e não grava a marca", async () => {
    for (const status of [400, 401, 403, 404, 405, 406]) {
      const kv = makeTrackedKv();
      respostaBrevo = () => new Response(JSON.stringify({ code: "invalid_parameter", message: "x" }), { status });
      const res = await worker.fetch(webhook(payload()), envWith(kv));
      assert.equal(res.status, 200, `status ${status}`);
      assert.equal(JSON.parse(kv._map.get(`${BOAS_VINDAS_PENDENTE_PREFIX}HP1`)!).motivo, `brevo_${status}`);
      assert.deepEqual(marcas(kv), []);
      assert.ok(!kv._map.has(`${BOAS_VINDAS_RESERVA_PREFIX}HP1`));
    }
  });

  it("permanente com corpo vazio ou não JSON segue pelo status", async () => {
    for (const corpo of ["", "<html>", "{}"]) {
      const kv = makeTrackedKv();
      respostaBrevo = () => new Response(corpo, { status: 401 });
      assert.equal((await worker.fetch(webhook(payload()), envWith(kv))).status, 200);
      assert.ok(kv._map.has(`${BOAS_VINDAS_PENDENTE_PREFIX}HP1`), `corpo ${JSON.stringify(corpo)}`);
    }
  });

  it("402, 408 e 429 da Brevo são transitórios: 502, sem pendência, reserva solta", async () => {
    for (const status of [402, 408, 429]) {
      const kv = makeTrackedKv();
      respostaBrevo = () => new Response("{}", { status });
      assert.equal((await worker.fetch(webhook(payload()), envWith(kv))).status, 502, `status ${status}`);
      assert.ok(!kv._map.has(`${BOAS_VINDAS_PENDENTE_PREFIX}HP1`));
      assert.ok(!kv._map.has(`${BOAS_VINDAS_RESERVA_PREFIX}HP1`));
    }
  });

  it("4xx fora da lista da doc (ex.: 409) é transitório", async () => {
    const kv = makeTrackedKv();
    respostaBrevo = () => new Response("{}", { status: 409 });
    assert.equal((await worker.fetch(webhook(payload()), envWith(kv))).status, 502);
    assert.ok(!kv._map.has(`${BOAS_VINDAS_PENDENTE_PREFIX}HP1`));
  });

  it("400 com code de crédito/conta (not_enough_credits etc.) é transitório", async () => {
    for (const code of ["not_enough_credits", "account_under_validation", "duplicate_request"]) {
      const kv = makeTrackedKv();
      respostaBrevo = () => new Response(JSON.stringify({ code, message: "x" }), { status: 400 });
      assert.equal((await worker.fetch(webhook(payload()), envWith(kv))).status, 502, code);
      assert.ok(!kv._map.has(`${BOAS_VINDAS_PENDENTE_PREFIX}HP1`));
      assert.ok(!kv._map.has(`${BOAS_VINDAS_RESERVA_PREFIX}HP1`));
    }
  });
});

