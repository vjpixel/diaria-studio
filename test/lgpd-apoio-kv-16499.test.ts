/**
 * lgpd-apoio-kv-16499.test.ts (#16499) — allowlists e tokens de apoio em KV
 * consultam o registro de exclusões. Fixtures em pasta temporária, `fetch`
 * falso no lugar do Kit, da Brevo e do KV.
 *
 * Formas do `fetch` falso, conferidas na documentação em 28/12/2026
 * (só os campos que o código lê):
 * - KV, DELETE: resposta gravada da API em 28/12/2026 (chave aleatória ausente: 200;
 *   namespace inexistente: 404, código 10013)
 * - Brevo, contatos da lista: https://developers.brevo.com/reference/getcontactsfromlist
 * - Brevo, atributos: https://developers.brevo.com/reference/getattributes-1
 * - Brevo, atualizar contato (204): https://developers.brevo.com/reference/updatecontact
 * - Kit, tags: https://developers.kit.com/api-reference/tags/list-tags
 * - Kit, inscritos da tag: https://developers.kit.com/api-reference/tags/list-subscribers-for-a-tag
 * - Kit, inscritos: https://developers.kit.com/api-reference/subscribers/list-subscribers
 * - Kit, atualizar inscrito: https://developers.kit.com/api-reference/subscribers/update-a-subscriber
 * - Kit, custom fields: https://developers.kit.com/api-reference/custom-fields/list-custom-fields
 */
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendForgetRequest, forgetSignalPath } from "../scripts/lib/lgpd-forget-ledger.ts";
import { makeRemoverChaves } from "../scripts/lib/apoiador-esquecidos.ts";
import { apoiadorEpocaKvKey, SEGREDO_MARCA_KV_KEY } from "../scripts/lib/apoiador-credenciais.ts";
import { chavesDeToken } from "../scripts/lib/apoiador-chaves.ts";
import { writeApoiadorTokens, main as apoiadorMain } from "../scripts/apoiador-tokens.ts";
import { writeGateTokens, main as gateMain } from "../scripts/apoio-gate-tokens.ts";
import { writePrefTokens } from "../scripts/apoio-preferencias-tokens.ts";
import { addNewVoters, run as abrirVotacao } from "../scripts/voto-tema-open.ts";
import { runTestSend } from "../scripts/publish-voto-tema-kit.ts";
import { run as injectBrevo } from "../scripts/inject-poll-token-brevo.ts";
import { runAllowlist, type AllowlistRunDeps } from "../scripts/build-apoiador-allowlist.ts";
import { buildSyncPlan, syncKvKeys } from "../scripts/sync-artigos-apoio-kv.ts";
import { buildKvBulkEntries } from "../scripts/sync-cursos-subscribers-kv.ts";
import { main as nucleoMain } from "../scripts/apoiador-nucleo-desde.ts";
import { apoioDesdeKvKey } from "../scripts/lib/shared/apoiador-meses.ts";
import { apoioLevelKvKey } from "../scripts/lib/shared/apoio-level-verify.ts";
import { subscriberKvKey } from "../scripts/lib/shared/subscriber-verify.ts";
import { eleitorHash, type BallotTema } from "../scripts/lib/shared/voto-tema-core.ts";

const SECRET = "segredo_de_teste_16499";
const FORA = "saiu@example.com";
const FICA = "fica@example.com";
const dir = mkdtempSync(join(tmpdir(), "lgpd-kv-16499-"));
const LEDGER = join(dir, "lgpd", "forget-ledger.jsonl");
const noop = async () => {};

const savedEnv = { ...process.env };
const savedFetch = globalThis.fetch;
const savedArgv = process.argv;
const savedConsole = { error: console.error, log: console.log, stderr: process.stderr.write };
let logs: string[] = [];
let kv: Array<{ method: string; key: string; value?: string }> = [];
let brevoPuts: string[] = [];
let deleteStatus = 200;
const deleteStatusDaChave = new Map<string, number>();
let marcaKv = "";
let subscribers: Array<Record<string, unknown>> = [];

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
// Respostas do DELETE do KV: resposta gravada da API em 28/12/2026.
const DELETE_AUSENTE = { result: null, errors: [], messages: [], success: true };
const DELETE_SEM_NAMESPACE = {
  result: null,
  errors: [{ code: 10013, message: "get namespace: 'namespace not found'" }],
  messages: [],
  success: false,
};
const page = { has_previous_page: false, has_next_page: false, start_cursor: null, end_cursor: null, per_page: 500 };

async function fakeFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input instanceof Request ? input.url : input));
  const method = init?.method ?? "GET";
  const kvValue = /\/values\/(.+)$/.exec(url.pathname);
  if (kvValue) {
    const key = decodeURIComponent(kvValue[1]);
    kv.push({ method, key, value: typeof init?.body === "string" ? init.body : undefined });
    if (method === "DELETE") {
      const status = deleteStatusDaChave.get(key) ?? deleteStatus;
      if (status === 200) return json(DELETE_AUSENTE);
      return json(status === 404 ? DELETE_SEM_NAMESPACE : { success: false, errors: [], messages: [] }, status);
    }
    if (method === "GET" && key === SEGREDO_MARCA_KV_KEY && marcaKv) return new Response(marcaKv);
    return method === "GET" ? json({ errors: [] }, 404) : json({ success: true, errors: [], messages: [] });
  }
  if (url.pathname.endsWith("/keys")) return json({ success: true, result: [], result_info: {} });
  if (url.hostname === "api.kit.com") {
    if (url.pathname === "/v4/tags") return json({ tags: [{ id: 9, name: "apoio-voto-tema" }], pagination: page });
    if (url.pathname.startsWith("/v4/tags/")) return json({ subscribers, pagination: page });
    if (url.pathname === "/v4/subscribers") return json({ subscribers, pagination: page });
    if (url.pathname.startsWith("/v4/subscribers/")) return json({ subscriber: {} });
    if (url.pathname === "/v4/custom_fields") {
      const keys = ["apoio_token", "apoiador_token", "apoiador_conteudo_token"];
      return json({ custom_fields: keys.map((key, id) => ({ id, key })), pagination: page });
    }
  }
  if (url.hostname === "api.brevo.com") {
    if (method === "PUT") {
      brevoPuts.push(decodeURIComponent(url.pathname));
      return new Response(null, { status: 204 });
    }
    if (url.pathname.endsWith("/attributes")) return json({ attributes: [{ name: "POLL_TOKEN", category: "normal", type: "text" }] });
    const contacts = [FORA, FICA].map((email) => ({ email, attributes: {} }));
    return json({ contacts: url.searchParams.get("offset") === "0" ? contacts : [], count: 2 });
  }
  throw new Error(`fetch inesperado: ${method} ${url.hostname}${url.pathname}`);
}

before(() => {
  process.env.LGPD_FORGET_LEDGER_PATH = LEDGER;
  appendForgetRequest(LEDGER, FORA, SECRET, "2026-12-28", "teste");
});
after(() => {
  process.env = savedEnv;
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  Object.assign(process.env, {
    LGPD_FORGET_LEDGER_PATH: LEDGER,
    POLL_SECRET: SECRET,
    CLOUDFLARE_ACCOUNT_ID: "conta",
    CLOUDFLARE_WORKERS_TOKEN: "token",
    KIT_API_KEY: "kit_fake",
  });
  delete process.env.LGPD_FORGET_KEY;
  logs = [];
  kv = [];
  brevoPuts = [];
  deleteStatus = 200;
  deleteStatusDaChave.clear();
  marcaKv = "";
  delete process.env.APOIADOR_TOKEN_SECRET;
  subscribers = [FORA, FICA].map((email_address, i) => ({
    id: i + 1,
    email_address,
    state: "active",
    fields: { apoio_nivel: "patrono" },
  }));
  globalThis.fetch = fakeFetch as typeof fetch;
  console.error = console.log = (...a: unknown[]) => void logs.push(a.join(" "));
  process.stderr.write = ((s: string) => (logs.push(String(s)), true)) as typeof process.stderr.write;
});
afterEach(() => {
  globalThis.fetch = savedFetch;
  process.argv = savedArgv;
  console.error = savedConsole.error;
  console.log = savedConsole.log;
  process.stderr.write = savedConsole.stderr;
});

const puts = () => kv.filter((c) => c.method === "PUT");
const deleted = () => kv.filter((c) => c.method === "DELETE").map((c) => c.key);
const semEndereco = () => assert.ok(!logs.join("\n").includes(FORA), "o log não pode citar quem pediu exclusão");
const member = (email: string, id: number) => ({ id, email, currentToken: "", currentConteudoToken: "" });
const ambos = [member(FORA, 1), member(FICA, 2)];

/** Registro sumido: o sinal existe e o arquivo não (#17524). */
async function comRegistroSumido(fn: () => Promise<unknown>): Promise<void> {
  const sumido = join(dir, "sumido", "forget-ledger.jsonl");
  mkdirSync(join(dir, "sumido"), { recursive: true });
  writeFileSync(forgetSignalPath(sumido), "{}\n");
  process.env.LGPD_FORGET_LEDGER_PATH = sumido;
  await assert.rejects(fn(), /registro de exclusões/);
}

describe("geradores de token (#16499)", () => {
  type Writer = (removeForgotten: (e: string) => Promise<void>, gravados: string[]) => Promise<unknown>;
  const writers: Array<[string, Writer]> = [
    [
      "apoiador",
      (removeForgotten, g) =>
        writeApoiadorTokens(ambos, SECRET, {
          removeForgotten,
          putReverse: async (_t, e) => void g.push(e),
          putConteudo: async (_t, e) => void g.push(e),
          patchKit: async (id) => void g.push(id === 1 ? FORA : FICA),
        }, (m) => logs.push(m)),
    ],
    [
      "gate",
      (removeForgotten, g) =>
        writeGateTokens(ambos, SECRET, {
          removeForgotten,
          putReverse: async (_t, e) => void g.push(e),
          patchKit: async (id) => void g.push(id === 1 ? FORA : FICA),
        }, (m) => logs.push(m)),
    ],
    [
      "preferências",
      (removeForgotten, g) =>
        writePrefTokens(ambos, SECRET, {
          removeForgotten,
          putReverse: async (_t, e) => void g.push(e),
          patchKit: async (id) => void g.push(id === 1 ? FORA : FICA),
        }, (m) => logs.push(m)),
    ],
  ];
  for (const [nome, writer] of writers) {
    it(`${nome}: não grava quem pediu exclusão e apaga o que havia`, async () => {
      const gravados: string[] = [];
      const removidos: string[] = [];
      await writer(async (e) => void removidos.push(e), gravados);
      assert.deepEqual([...new Set(gravados)], [FICA]);
      assert.deepEqual(removidos, [FORA]);
      semEndereco();
    });
    it(`${nome}: registro sumido para antes de escrever`, async () => {
      const gravados: string[] = [];
      await comRegistroSumido(() => writer(noop, gravados));
      assert.deepEqual(gravados, []);
    });
  }

  it("remoção que falha conta como falha, sem endereço no log", async () => {
    const r = await writeGateTokens([member(FORA, 1)], SECRET, {
      removeForgotten: async (e) => {
        throw new Error(`erro em ${e}`);
      },
      putReverse: noop,
      patchKit: noop,
    }, (m) => logs.push(m));
    assert.equal(r.failed, 1);
    semEndereco();
  });

  it("remoção de produção apaga todas as chaves de token nos dois namespaces", async () => {
    await makeRemoverChaves()(FORA);
    const esperado = await chavesDeToken({ todos: [SECRET] }, FORA, 0);
    assert.deepEqual(deleted().sort(), [...esperado.poll, ...esperado.allowlist].sort());
  });

  it("erro do KV na remoção: só o status, sem token nem endereço na saída", async () => {
    deleteStatus = 500;
    process.argv = ["node", "apoio-gate-tokens", "--push"];
    const exitAntes = process.exit;
    let saida: number | undefined;
    process.exit = ((code?: number) => void (saida = code)) as typeof process.exit;
    try {
      await gateMain(dir);
    } finally {
      process.exit = exitAntes;
    }
    assert.equal(saida, 1);
    const texto = logs.join("\n");
    assert.match(texto, /KV delete falhou \(HTTP 500\)/);
    const chaves = await chavesDeToken({ todos: [SECRET] }, FORA, 0);
    for (const k of [...chaves.poll, ...chaves.allowlist]) assert.ok(!texto.includes(k.split(":")[1]));
    semEndereco();
  });

  it("DELETE de chave ausente (200) resolve", async () => {
    await makeRemoverChaves()(FORA);
    assert.ok(deleted().length > 0);
  });

  it("DELETE 404 (namespace inexistente) falha e conta", async () => {
    deleteStatus = 404;
    const r = await writeGateTokens([member(FORA, 1)], SECRET, {
      removeForgotten: makeRemoverChaves(),
      putReverse: noop,
      patchKit: noop,
    }, (m) => logs.push(m));
    assert.equal(r.failed, 1);
    assert.match(logs.join("\n"), /HTTP 404/);
    semEndereco();
  });

  it("uma chave que falha não impede apagar as demais", async () => {
    const chaves = await chavesDeToken({ todos: [SECRET] }, FORA, 0);
    const todas = [...chaves.poll, ...chaves.allowlist];
    deleteStatusDaChave.set(chaves.poll[0], 500);
    await assert.rejects(makeRemoverChaves()(FORA), new RegExp(`1 de ${todas.length} chave`));
    assert.deepEqual(deleted().sort(), todas.sort());
  });

  const injetar = (epocas: Array<[string, string | null]>) =>
    injectBrevo({
      dryRun: false,
      force: false,
      apiOpts: { apiKey: "brevo_fake", listId: 7 },
      secret: SECRET,
      kvConfig: { accountId: "conta", token: "token", kvNamespaceId: "ns" },
      putKv: async () => {},
      epocasKv: {
        list: async () => epocas.map(([k]) => k),
        get: async (key) => epocas.find(([k]) => k === key)?.[1] ?? null,
      },
    });

  it("Brevo: apaga também os tokens do segredo próprio do apoiador", async () => {
    const proprio = "segredo_proprio_do_apoiador_com_32_caracteres";
    process.env.APOIADOR_TOKEN_SECRET = proprio;
    await injetar([]);
    const chaves = await chavesDeToken({ todos: [proprio] }, FORA, 0);
    for (const k of chaves.poll) assert.ok(deleted().includes(k));
  });

  it("Brevo: segredo divergente só avisa, sem segurar o envio", async () => {
    marcaKv = "marca-de-outro-segredo";
    const r = await injetar([]);
    assert.equal(r.failed, 0);
    assert.equal(r.patched, 1);
    assert.equal(r.forgotten_removal_failed, 1);
    assert.ok(deleted().length > 0);
    assert.match(logs.join("\n"), /AVISO: remoção LGPD pode ficar incompleta/);
    semEndereco();
  });

  it("Brevo: época ilegível registra remoção incompleta sem segurar o envio", async () => {
    const r = await injetar([[await apoiadorEpocaKvKey(FORA), null]]);
    assert.equal(r.failed, 0);
    assert.ok(deleted().length > 0);
    assert.match(logs.join("\n"), /remoção incompleta/);
    semEndereco();
  });

  for (const [nome, main] of [["apoiador-tokens", apoiadorMain], ["apoio-gate-tokens", gateMain]] as const) {
    it(`${nome} --push: apaga do KV e não lista o endereço`, async () => {
      process.argv = ["node", nome, "--push"];
      await main(dir);
      assert.ok(deleted().length > 0);
      assert.ok(!puts().some((c) => c.value === FORA));
      assert.ok(puts().some((c) => c.value === FICA));
      semEndereco();
    });
  }

  it("Brevo: nem token no KV nem atributo para quem pediu exclusão", async () => {
    const gravados: string[] = [];
    const r = await injectBrevo({
      dryRun: false,
      force: false,
      apiOpts: { apiKey: "brevo_fake", listId: 7 },
      secret: SECRET,
      kvConfig: { accountId: "conta", token: "token", kvNamespaceId: "ns" },
      putKv: async (_k, value) => void gravados.push(value),
      epocasKv: { list: async () => [], get: async () => null },
    });
    assert.deepEqual(gravados, [FICA]);
    assert.deepEqual(brevoPuts, [`/v3/contacts/${FICA}`]);
    assert.equal(r.skipped_forgotten, 1);
    assert.ok(deleted().length > 0);
    semEndereco();
  });
});

describe("voto do tema (#16499)", () => {
  const prazo = "2099-12-31T09:00:00-03:00";

  it("inclusão incremental não prepara e retira o hash de quem pediu exclusão", async () => {
    const original = { titulo: "t", opcoes: [], prazo, eleitores: [await eleitorHash(FORA)] } as unknown as BallotTema;
    const preparados: string[] = [];
    let gravada: BallotTema | undefined;
    const removidos: string[] = [];
    await addNewVoters({
      read: async () => original,
      closed: async () => false,
      members: async () => ambos,
      prepare: async (m) => void preparados.push(m.email),
      write: async (b) => void (gravada = b),
      removeForgotten: async (e) => void removidos.push(e),
      now: () => new Date(),
    });
    assert.deepEqual(preparados, [FICA]);
    assert.deepEqual(gravada?.eleitores, [await eleitorHash(FICA)]);
    assert.deepEqual(removidos, [FORA]);
  });

  it("abertura: cédula e tokens sem quem pediu exclusão", async () => {
    const dataDir = join(dir, "data-voto");
    mkdirSync(join(dataDir, "artigo-especial", "votacao", "2611"), { recursive: true });
    writeFileSync(
      join(dataDir, "artigo-especial", "votacao", "2611", "ballot.json"),
      JSON.stringify({ titulo: "Tema", prazo, opcoes: [1, 2].map((n) => ({ n, titulo: `T${n}`, descricao: "d" })) }),
    );
    await abrirVotacao({ ciclo: "2611", dataDir, dryRun: false, force: true, log: (m) => logs.push(m) });
    const cedula = puts().find((c) => c.key.startsWith("tema:ballot:"));
    assert.ok(cedula?.value);
    assert.deepEqual((JSON.parse(cedula.value) as BallotTema).eleitores, [await eleitorHash(FICA)]);
    assert.ok(!puts().some((c) => c.value === FORA));
    assert.ok(deleted().length > 0);
    semEndereco();
  });

  it("abertura: todos fora por LGPD recusa a cédula", async () => {
    subscribers = subscribers.slice(0, 1);
    const dataDir = join(dir, "data-voto-vazio");
    mkdirSync(join(dataDir, "artigo-especial", "votacao", "2611"), { recursive: true });
    writeFileSync(
      join(dataDir, "artigo-especial", "votacao", "2611", "ballot.json"),
      JSON.stringify({ titulo: "Tema", prazo, opcoes: [1, 2].map((n) => ({ n, titulo: `T${n}`, descricao: "d" })) }),
    );
    await assert.rejects(
      abrirVotacao({ ciclo: "2611", dataDir, dryRun: false, force: true, log: (m) => logs.push(m) }),
      /cédula não gravada.*--push --incremental/,
    );
    assert.ok(!puts().some((c) => c.key.startsWith("tema:ballot:")));
    semEndereco();
  });

  it("segredo do apoiador divergente: o voto para antes de apagar ou gravar", async () => {
    marcaKv = "marca-de-outro-segredo";
    const dataDir = join(dir, "data-voto-segredo");
    mkdirSync(join(dataDir, "artigo-especial", "votacao", "2611"), { recursive: true });
    writeFileSync(
      join(dataDir, "artigo-especial", "votacao", "2611", "ballot.json"),
      JSON.stringify({ titulo: "Tema", prazo, opcoes: [1, 2].map((n) => ({ n, titulo: `T${n}`, descricao: "d" })) }),
    );
    for (const incremental of [false, true]) {
      await assert.rejects(
        abrirVotacao({ ciclo: "2611", dataDir, dryRun: false, force: false, incremental, log: (m) => logs.push(m) }),
        /APOIADOR_TOKEN_SECRET/,
      );
    }
    assert.deepEqual(puts(), []);
    assert.deepEqual(deleted(), []);
  });

  it("test-send do voto: pedido na tag recusa o teste, sem gravar nem criar broadcast", async () => {
    const gravados: string[] = [];
    let criados = 0;
    const filtro = [{ all: [{ type: "tag", ids: [9] }] }];
    const rodar = runTestSend(
      "2611",
      { titulo: "Tema", prazo, opcoes: [], eleitores: [] } as unknown as BallotTema,
      {
        findTagIdByName: async () => 9,
        fetchTagMembers: async () => [{ id: 1, email: FORA }, { id: 2, email: FICA }],
        computeToken: async (e) => `tok-${e}`,
        apoiador: { secret: SECRET, fieldKeys: async () => [], putReverse: noop, putConteudo: noop },
        putKv: async (_k, value) => void gravados.push(value),
        updateSubscriberFields: noop,
        createBroadcast: async () => ({ id: ++criados }),
        getBroadcast: async () => ({ subscriber_filter: filtro }),
        updateBroadcast: noop,
        now: () => new Date(),
      },
      (m) => logs.push(m),
    );
    await assert.rejects(rodar, /pediram exclusão de dados \(LGPD\); nada foi enviado/);
    assert.deepEqual(gravados, []);
    assert.equal(criados, 0);
    semEndereco();
  });
});

describe("allowlists e níveis (#16499)", () => {
  const apoiando = (emails: string[]) => ({ emails, status: { label: "apoiando", monthlyValue: 60 } });
  const deps = (contacts: unknown[], atual: string[], gravado: string[][], editors: string[] = []): AllowlistRunDeps => ({
    repoRoot: dir,
    loadEnv: () => {},
    loadData: async () => ({ contacts: contacts as never, error: null }),
    readEditors: () => editors,
    kvNamespaceId: () => "ns",
    readKv: async () => JSON.stringify(atual),
    writeKv: async (payload) => void gravado.push(JSON.parse(payload) as string[]),
  });

  it("tira o contato inteiro e o editor, e a saída não trava o blast radius", async () => {
    const gravado: string[][] = [];
    const contacts = [apoiando([FORA, "outro-da-mesma-pessoa@example.com"]), apoiando([FICA])];
    const atual = [FICA, FORA, "outro-da-mesma-pessoa@example.com"];
    const code = await runAllowlist(["--push", "--list"], deps(contacts, atual, gravado, [FORA]));
    assert.equal(code, 0);
    assert.deepEqual(gravado, [[FICA]]);
    assert.ok(!logs.some((l) => l.includes(FORA)));
  });

  it("único apoiador pediu exclusão: a lista vazia é gravada", async () => {
    const gravado: string[][] = [];
    assert.equal(await runAllowlist(["--push"], deps([apoiando([FORA])], [FORA], gravado)), 0);
    assert.deepEqual(gravado, [[]]);
    semEndereco();
  });

  it("registro sumido: nada é gravado", async () => {
    const gravado: string[][] = [];
    await comRegistroSumido(() => runAllowlist(["--push"], deps([apoiando([FICA])], [], gravado)));
    assert.deepEqual(gravado, []);
  });

  it("artigos: a chave sai mesmo com as remoções bloqueadas", async () => {
    const desired = [FORA, FICA].map((email) => ({ emails: [email], level: "patrono", unresolved: false }));
    const plan = await buildSyncPlan(desired as never, [FORA]);
    assert.deepEqual(plan.entries.map((e) => e.key), [await apoioLevelKvKey(FICA)]);
    assert.deepEqual(plan.editors, []);
    const fora = await apoioLevelKvKey(FORA);
    const apagadas: string[] = [];
    syncKvKeys(plan.entries, "ns", "conta", {
      put: () => {},
      listApoio: () => [fora, "apoio:antiga"],
      bulkDelete: (keys) => void apagadas.push(...keys),
    }, { forgottenKeys: plan.forgottenKeys, decide: () => ({ allowed: false }) });
    assert.deepEqual(apagadas, [fora]);
  });

  it("artigos: contato sem_dados que pediu exclusão não fica protegido", async () => {
    const plan = await buildSyncPlan([{ emails: [FORA], level: null, unresolved: true }] as never, []);
    assert.deepEqual(plan.protectedEmails, []);
    assert.ok(plan.forgottenKeys.has(await apoioLevelKvKey(FORA)));
  });

  it("artigos: endereço dividido com contato mantido fica; o pedido e o resto do contato saem", async () => {
    const dividido = "dividido@example.com";
    const sozinho = "so-da-pessoa@example.com";
    const desired = [
      { emails: [FORA, dividido, sozinho], level: "patrono", unresolved: false },
      { emails: [dividido, FICA], level: "apoiador", unresolved: false },
    ];
    const plan = await buildSyncPlan(desired as never, []);
    const chave = async (e: string) => apoioLevelKvKey(e);
    const kvArtigos = new Map<string, string>(
      await Promise.all([FORA, dividido, sozinho, FICA].map(async (e) => [await chave(e), "antigo"] as [string, string])),
    );
    syncKvKeys(plan.entries, "ns", "conta", {
      put: (entries) => entries.forEach((e) => kvArtigos.set(e.key, e.value)),
      listApoio: () => [...kvArtigos.keys()],
      bulkDelete: (keys) => keys.forEach((k) => kvArtigos.delete(k)),
    }, { forgottenKeys: plan.forgottenKeys, decide: () => ({ allowed: false }) });
    assert.deepEqual([...kvArtigos.keys()].sort(), [await chave(dividido), await chave(FICA)].sort());
    assert.equal(kvArtigos.get(await chave(dividido)), "apoiador");
  });

  it("cursos: não monta a chave de quem pediu exclusão; registro sumido lança", async () => {
    const entries = await buildKvBulkEntries([FORA, FICA]);
    assert.deepEqual(entries.map((e) => e.key), [await subscriberKvKey(FICA)]);
    semEndereco();
    await comRegistroSumido(() => buildKvBulkEntries([FICA]));
  });

  async function rodarNucleo(): Promise<void> {
    const root = join(dir, "nucleo");
    mkdirSync(join(root, "data", "apoia-se"), { recursive: true });
    cpSync("workers/apoiador/wrangler.toml", join(root, "workers", "apoiador", "wrangler.toml"));
    writeFileSync(
      join(root, "data", "apoia-se", "contacts.jsonl"),
      [FORA, FICA]
        .map((email, i) => JSON.stringify({ id: `c${i}`, name: "n", emails: [email], nucleoStartedOn: "2026-12-01" }))
        .join("\n") + "\n",
    );
    process.argv = ["node", "apoiador-nucleo-desde", "--push"];
    await nucleoMain(root);
  }

  it("início no Núcleo: não grava e apaga a chave antiga", async () => {
    await rodarNucleo();
    assert.deepEqual(puts().map((c) => c.key), [await apoioDesdeKvKey(FICA)]);
    assert.deepEqual(deleted(), [await apoioDesdeKvKey(FORA)]);
    semEndereco();
  });

  it("início no Núcleo: remoção que falha conta, grava os demais e sai 1", async () => {
    deleteStatus = 500;
    const antes = process.exitCode;
    try {
      await rodarNucleo();
      assert.equal(process.exitCode, 1);
    } finally {
      process.exitCode = antes;
    }
    assert.deepEqual(puts().map((c) => c.key), [await apoioDesdeKvKey(FICA)]);
    assert.match(logs.join("\n"), /HTTP 500/);
    assert.ok(!logs.join("\n").includes((await apoioDesdeKvKey(FORA)).split(":")[1]));
    semEndereco();
  });
});
