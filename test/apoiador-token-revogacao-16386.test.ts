/**
 * #16386 — revogação por pessoa (época), validade das entradas reversas e
 * segredo próprio dos tokens de apoiador.
 */
import { afterEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { computeApoiadorConteudoToken, computeApoiadorToken } from "../scripts/lib/shared/apoiador-token.ts";
import { computeApoioGateToken } from "../scripts/lib/shared/apoio-gate-token.ts";
import { computePrefToken } from "../scripts/lib/shared/apoio-preferencias.ts";
import { computePollToken } from "../scripts/lib/shared/poll-token.ts";
import {
  APOIADOR_EPOCA_KV_PREFIX,
  APOIADOR_KV_TTL_SEGUNDOS,
  apoiadorEpocaKvKey,
  assertSegredoCoerente,
  carregarEpocasDoEnvio,
  makeEpocaReader,
  parseEpoca,
  registrarRenovacao,
  renovacaoKvKey,
  renovacoesVencendo,
  resolveApoiadorSecrets,
  SEGREDO_MARCA_KV_KEY,
  type CredenciaisKv,
} from "../scripts/lib/apoiador-credenciais.ts";
import { chavesDeToken } from "../scripts/lib/apoiador-chaves.ts";
import { main as revogarMain, revogar, erroSemDadoPessoal, type NamespaceKv } from "../scripts/apoiador-revogar.ts";
import { defaultApoiadorKvDeps, writeApoiadorTokens } from "../scripts/apoiador-tokens.ts";
import { writeGateTokens } from "../scripts/apoio-gate-tokens.ts";
import { writePrefTokens } from "../scripts/apoio-preferencias-tokens.ts";
import { ausenciaNaoMedida, toTokensRenewalFinding } from "../scripts/apoios-diff-alarm.ts";
import { alarmIssueStateKey, planAlarmReconciliation, type AlarmIssuesState } from "../scripts/lib/alarm-issues.ts";
import { run as runBrevo } from "../scripts/inject-poll-token-brevo.ts";
import { kvNamespaceId, runKvTokens, type RemoteCtx } from "../scripts/lib/lgpd-remote.ts";
import { apoiadorTokenKvKey } from "../scripts/lib/shared/apoiador-token.ts";
import { pollTokenKvKey } from "../scripts/lib/shared/poll-token.ts";

const SECRET = "segredo-de-teste-16386";
const NOVO = "segredo-proprio-de-apoiador-com-32-chars";
const EMAIL = "pessoa@example.com";

function memKv(init: Record<string, string> = {}) {
  const data = new Map(Object.entries(init));
  const kv: CredenciaisKv & NamespaceKv = {
    get: async (k) => data.get(k) ?? null,
    put: async (k, v) => void data.set(k, v),
    list: async (p) => [...data.keys()].filter((k) => k.startsWith(p)),
    delete: async (k) => void data.delete(k),
  };
  return { data, kv };
}

afterEach(() => mock.restoreAll());

describe("compatibilidade dos links já enviados", () => {
  // Valores gerados pelo código de origin/master em 0d88cc68d (antes do #16386),
  // com este segredo e o e-mail "  Pessoa@Example.com ". Mudar um deles invalida
  // links enviados.
  const VETOR = {
    apoiador: "a806c17ce68d018ac4edd03e74f42a2f",
    conteudo: "2529b6cec1b8d1b8504ae6169ea33208",
    gate: "3a811c332595aea9d060806e95098d28",
    pref: "d8165bb415b54cc4fb570350",
    voto: "9f89b530171e360bf0aa334a",
  };
  const fns = {
    apoiador: computeApoiadorToken,
    conteudo: computeApoiadorConteudoToken,
    gate: computeApoioGateToken,
    pref: computePrefToken,
    voto: computePollToken,
  } as const;
  const RAW = "  Pessoa@Example.com ";

  for (const [nome, fn] of Object.entries(fns)) {
    it(`${nome}: época zero é o token de hoje; época nova muda e não repete`, async () => {
      const esperado = VETOR[nome as keyof typeof VETOR];
      assert.equal(await fn(SECRET, RAW), esperado);
      assert.equal(await fn(SECRET, RAW, 0), esperado);
      const um = await fn(SECRET, RAW, 1);
      const dois = await fn(SECRET, RAW, 2);
      assert.equal(new Set([esperado, um, dois]).size, 3);
      assert.equal(um.length, esperado.length);
    });
  }

  it("sem APOIADOR_TOKEN_SECRET o segredo é o POLL_SECRET, sem alteração", () => {
    const env = { POLL_SECRET: ` ${SECRET} `, APOIADOR_TOKEN_SECRET: "" };
    assert.deepEqual(resolveApoiadorSecrets(env), { atual: ` ${SECRET} `, todos: [` ${SECRET} `], proprio: false });
  });
});

describe("segredo próprio", () => {
  const env = { POLL_SECRET: SECRET, APOIADOR_TOKEN_SECRET: NOVO };

  it("assina com o novo e mantém o antigo na lista de revogação", () => {
    assert.deepEqual(resolveApoiadorSecrets(env), { atual: NOVO, todos: [NOVO, SECRET], proprio: true });
  });

  it("segredo curto é recusado", () => {
    assert.throws(() => resolveApoiadorSecrets({ POLL_SECRET: SECRET, APOIADOR_TOKEN_SECRET: "curto" }), /menos de 32/);
  });

  it("depois do 1º uso, máquina sem o segredo (ou com outro) é recusada", async () => {
    const { kv, data } = memKv();
    await assertSegredoCoerente(resolveApoiadorSecrets({ POLL_SECRET: SECRET }), { kv, registrar: true });
    assert.equal(data.size, 0, "sem segredo próprio nada é registrado");
    await assertSegredoCoerente(resolveApoiadorSecrets(env), { kv, registrar: true });
    assert.ok(data.has(SEGREDO_MARCA_KV_KEY));
    assert.ok(!data.get(SEGREDO_MARCA_KV_KEY)!.includes(NOVO));
    await assertSegredoCoerente(resolveApoiadorSecrets(env), { kv });
    await assert.rejects(assertSegredoCoerente(resolveApoiadorSecrets({ POLL_SECRET: SECRET }), { kv }), /não tem/);
    await assert.rejects(
      assertSegredoCoerente(resolveApoiadorSecrets({ POLL_SECRET: SECRET, APOIADOR_TOKEN_SECRET: `${NOVO}x` }), { kv }),
      /não tem igual/,
    );
  });
});

describe("época", () => {
  it("ausente é 0; ilegível lança em vez de virar 0", () => {
    assert.equal(parseEpoca(null), 0);
    assert.equal(parseEpoca("3"), 3);
    for (const ruim of ["", "0", "-1", "abc", "1.5"]) assert.throws(() => parseEpoca(ruim), /ilegível/);
  });

  it("o leitor busca a chave direta, mesmo com a listagem defasada", async () => {
    const { kv } = memKv({ [await apoiadorEpocaKvKey(EMAIL)]: "2" });
    kv.list = async () => [];
    const epocaDe = makeEpocaReader(kv);
    assert.equal(await epocaDe(EMAIL), 2);
    assert.equal(await epocaDe("outra@example.com"), 0);
  });

  it("falha na leitura faz o gerador não gravar nada (nunca época 0 às cegas)", async () => {
    const { kv } = memKv();
    kv.get = async () => {
      throw new Error("KV fora");
    };
    let escritas = 0;
    const put = async () => void escritas++;
    const r = await writeApoiadorTokens(
      [{ id: 1, email: EMAIL, currentToken: "", currentConteudoToken: "" }],
      SECRET,
      { epocaDe: makeEpocaReader(kv), putReverse: put, putConteudo: put, patchKit: put },
      () => {},
    );
    assert.deepEqual([r.failed, escritas], [1, 0]);
  });

  it("os três geradores derivam com a época da pessoa", async () => {
    const epocaDe = async () => 1;
    const vistos: string[] = [];
    const putReverse = async (t: string) => void vistos.push(t);
    const noop = async () => {};
    const gate = { id: 1, email: EMAIL, currentToken: "" };
    await writeGateTokens([gate], SECRET, { epocaDe, putReverse, patchKit: noop }, () => {});
    await writePrefTokens([gate], SECRET, { epocaDe, putReverse, patchKit: noop }, () => {});
    await writeApoiadorTokens(
      [{ ...gate, currentConteudoToken: "" }],
      SECRET,
      { epocaDe, putReverse, putConteudo: putReverse, patchKit: noop },
      () => {},
    );
    assert.deepEqual(vistos, [
      await computeApoioGateToken(SECRET, EMAIL, 1),
      await computePrefToken(SECRET, EMAIL, 1),
      await computeApoiadorToken(SECRET, EMAIL, 1),
      await computeApoiadorConteudoToken(SECRET, EMAIL, 1),
    ]);
  });
});

describe("validade das entradas reversas", () => {
  it("o gerador grava as entradas do apoiador com expiration_ttl", async () => {
    const saved = { ...process.env };
    process.env.CLOUDFLARE_ACCOUNT_ID = "conta";
    process.env.CLOUDFLARE_WORKERS_TOKEN = "token";
    const urls: string[] = [];
    mock.method(globalThis, "fetch", async (url: string | URL) => {
      urls.push(String(url));
      return new Response("{}", { status: 200 });
    });
    try {
      const deps = defaultApoiadorKvDeps();
      const t = await computeApoiadorToken(SECRET, EMAIL);
      await deps.putReverse(t, EMAIL);
      await deps.putConteudo(t, EMAIL);
    } finally {
      process.env = saved;
    }
    assert.equal(urls.length, 5);
    for (const u of urls) assert.equal(new URL(u).searchParams.get("expiration_ttl"), String(APOIADOR_KV_TTL_SEGUNDOS));
  });

  it("falha parcial não avança a data de renovação, mas grava a primeira", async () => {
    const { kv, data } = memKv();
    await registrarRenovacao("gate", 1, kv, new Date("2027-01-01T00:00:00Z"));
    await registrarRenovacao("gate", 1, kv, new Date("2027-02-01T00:00:00Z"));
    assert.equal(data.get(renovacaoKvKey("gate")), "2027-01-01T00:00:00.000Z");
    await registrarRenovacao("gate", 0, kv, new Date("2027-03-01T00:00:00Z"));
    assert.equal(data.get(renovacaoKvKey("gate")), "2027-03-01T00:00:00.000Z");
  });

  it("avisa só quando faltam menos de 180 dias", async () => {
    const { kv } = memKv({ [renovacaoKvKey("apoiador")]: "2027-01-01T00:00:00.000Z" });
    assert.deepEqual(await renovacoesVencendo(memKv().kv, new Date("2030-01-01")), []);
    assert.deepEqual(await renovacoesVencendo(kv, new Date("2028-06-01")), []);
    const [v] = await renovacoesVencendo(kv, new Date("2028-08-01"));
    assert.equal(v.gerador, "apoiador");
    assert.ok(v.diasRestantes > 0 && v.diasRestantes < 180);
    assert.equal(toTokensRenewalFinding([v]).priority, "P2");
    assert.equal(toTokensRenewalFinding([{ ...v, diasRestantes: 5 }]).priority, "P1");
  });
});

describe("revogação de uma pessoa", () => {
  async function cenario() {
    const poll = memKv();
    const allowlist = memKv();
    const outra = "outra@example.com";
    for (const email of [EMAIL, outra]) {
      const k = await chavesDeToken({ todos: [SECRET] }, email, 0);
      for (const key of k.poll) poll.data.set(key, email);
      for (const key of k.allowlist) allowlist.data.set(key, email);
    }
    poll.data.set("apoiopref:x", "{}");
    const out: string[] = [];
    const deps = {
      secrets: resolveApoiadorSecrets({ POLL_SECRET: SECRET }),
      kv: poll.kv,
      poll: poll.kv,
      allowlist: allowlist.kv,
      log: (l: string) => void out.push(l),
    };
    return { poll, allowlist, deps, out };
  }

  const semDado = (out: string[]) => assert.doesNotMatch(out.join("\n"), /@|[0-9a-f]{24}/);

  it("dry-run (default) não grava nem apaga, e não imprime e-mail nem token", async () => {
    const { poll, allowlist, deps, out } = await cenario();
    const antes = [poll.data.size, allowlist.data.size];
    assert.equal(await revogarMain([], { input: ` ${EMAIL}\n`, revogar: deps }), 0);
    assert.deepEqual([poll.data.size, allowlist.data.size], antes);
    assert.match(out.join("\n"), /época atual 0 → 1.*dry-run/s);
    semDado(out);
  });

  it("--push sobe a época e apaga só as entradas da pessoa; a escolha de e-mails fica", async () => {
    const { poll, allowlist, deps, out } = await cenario();
    assert.equal(await revogar(EMAIL, true, deps), 0);
    assert.equal(poll.data.get(await apoiadorEpocaKvKey(EMAIL)), "1");
    assert.equal([...allowlist.data.values()].filter((v) => v === EMAIL).length, 0);
    assert.equal([...poll.data.values()].filter((v) => v === EMAIL).length, 0);
    assert.ok([...poll.data.values()].includes("outra@example.com"));
    assert.ok(poll.data.has("apoiopref:x"));
    semDado(out);
    // O token novo é outro, e o anterior não tem mais entrada reversa (recusado).
    const velho = `apoiadortoken:${await computeApoiadorToken(SECRET, EMAIL)}`;
    assert.equal(await allowlist.kv.get(velho), null);
    assert.notEqual(`apoiadortoken:${await computeApoiadorToken(SECRET, EMAIL, await makeEpocaReader(poll.kv)(EMAIL))}`, velho);
    assert.equal((await poll.kv.list(APOIADOR_EPOCA_KV_PREFIX)).length, 1);
  });

  it("falha ao apagar sai 1 sem imprimir a chave", async () => {
    const { deps, out } = await cenario();
    deps.allowlist = {
      ...deps.allowlist,
      delete: async (k) => {
        throw new Error(`Cloudflare KV delete de '${k}' falhou (500): x`);
      },
    };
    assert.equal(await revogar(EMAIL, true, deps), 1);
    assert.match(out.join("\n"), /HTTP 500/);
    semDado(out);
    assert.doesNotMatch(erroSemDadoPessoal(new Error(`read de 'apoiadortoken:${"a".repeat(32)}' ${EMAIL}`)), /@|a{24}/);
  });

  it("só termina depois de a listagem mostrar a época nova", async () => {
    const { poll, deps, out } = await cenario();
    let listagens = 0;
    let esperas = 0;
    deps.kv = { ...poll.kv, list: async (p) => (++listagens < 4 ? [] : poll.kv.list(p)) };
    assert.equal(await revogar(EMAIL, true, { ...deps, esperar: async () => void esperas++ }), 0);
    assert.deepEqual([listagens, esperas], [4, 3]);
    assert.match(out.join("\n"), /já aparece no KV/);
  });

  it("listagem que não mostra a época no prazo sai 1 e manda não rodar geradores", async () => {
    const { poll, deps, out } = await cenario();
    let esperas = 0;
    let relogio = 0;
    // Cada listagem leva 25 s: o prazo de 3 min conta o tempo das chamadas.
    deps.kv = { ...poll.kv, list: async () => ((relogio += 25_000), []) };
    const esperar = async (ms: number) => void (esperas++, (relogio += ms));
    assert.equal(await revogar(EMAIL, true, { ...deps, esperar, agora: () => relogio }), 1);
    assert.equal(esperas, 6);
    assert.match(out.join("\n"), /NÃO rodar os geradores/);
    semDado(out);
  });

  it("#16791: repetir com a época já listada e ainda ilegível não diz que nada foi feito", async () => {
    const { poll, deps, out } = await cenario();
    const email = "ninguem@example.com";
    const key = await apoiadorEpocaKvKey(email);
    deps.kv = { ...poll.kv, list: async () => [key] };
    assert.equal(await revogar(email, true, deps), 1);
    assert.match(out.join("\n"), /há uma revogação gravada/);
    assert.doesNotMatch(out.join("\n"), /nada foi/);
    assert.equal(await poll.kv.get(key), null);
  });

  it("chamada pendurada ao KV não estica a espera além do prazo", async () => {
    const { poll, deps, out } = await cenario();
    let leituras = 0;
    let esperas = 0;
    deps.kv = { ...poll.kv, list: () => new Promise<string[]>(() => {}) };
    // 1ª leitura do relógio marca o início; depois, 20 ms do fim; após a espera, o fim.
    const agora = () => (esperas > 0 ? 3 * 60_000 : leituras++ === 0 ? 0 : 3 * 60_000 - 20);
    const esperar = async () => void esperas++;
    assert.equal(await revogar(EMAIL, true, { ...deps, agora, esperar }), 1);
    assert.equal(esperas, 1);
    assert.match(out.join("\n"), /NÃO rodar os geradores/);
  });

  it("endereço sem link nenhum não grava época e lembra da repetição após revogar", async () => {
    const { poll, deps, out } = await cenario();
    assert.equal(await revogar("ninguem@example.com", true, deps), 2);
    assert.match(out.join("\n"), /acabou de revogar.*aguardar/);
    assert.equal((await poll.kv.list(APOIADOR_EPOCA_KV_PREFIX)).length, 0);
  });

  it("e-mail por argumento é recusado sem ser ecoado", async () => {
    const { deps, out } = await cenario();
    assert.equal(await revogarMain([EMAIL], { input: EMAIL, revogar: deps }), 2);
    semDado(out);
  });
});

describe("exclusão (LGPD) de quem foi revogado", () => {
  /** KV REST em memória. Formatos: os mesmos endpoints citados em
   *  test/lgpd-forget-16384.test.ts (developers.cloudflare.com/api/resources/kv/). */
  function instalarKv(data: Map<string, string>, falharDelete = false) {
    mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const [, ns, resto] = /namespaces\/([^/]+)\/(.*)$/.exec(url.pathname)!;
      const method = init?.method ?? "GET";
      if (resto === "keys") {
        const prefix = `${ns}|${url.searchParams.get("prefix") ?? ""}`;
        const result = [...data.keys()].filter((k) => k.startsWith(prefix)).map((k) => ({ name: k.slice(ns.length + 1) }));
        return Response.json({ success: true, result, result_info: { cursor: "" } });
      }
      const key = `${ns}|${decodeURIComponent(resto.slice("values/".length))}`;
      if (method === "DELETE") {
        if (falharDelete) return new Response("erro", { status: 500 });
        data.delete(key);
        return Response.json({ success: true });
      }
      if (method === "PUT") {
        data.set(key, String(init?.body));
        return Response.json({ success: true });
      }
      return data.has(key) ? new Response(data.get(key)) : new Response("não achada", { status: 404 });
    });
  }

  const ENV = { POLL_SECRET: SECRET, CLOUDFLARE_ACCOUNT_ID: "conta", CLOUDFLARE_API_TOKEN: "token" };
  const ctx = (env: NodeJS.ProcessEnv): RemoteCtx => ({
    subject: { emails: new Set([EMAIL]), kitIds: new Set(), keys: new Set([EMAIL]), kitCancelledNow: new Set(), token: () => "lgpd:x" },
    execute: true,
    env,
  });
  const POLL = kvNamespaceId("poll", "POLL");

  async function revogadoComSegredoProprio() {
    const data = new Map<string, string>();
    data.set(`${POLL}|${await apoiadorEpocaKvKey(EMAIL)}`, "1");
    data.set(`${POLL}|${apoiadorTokenKvKey(await computeApoiadorToken(NOVO, EMAIL, 1))}`, EMAIL);
    const marca = memKv();
    await assertSegredoCoerente(resolveApoiadorSecrets({ APOIADOR_TOKEN_SECRET: NOVO }), { kv: marca.kv, registrar: true });
    data.set(`${POLL}|${SEGREDO_MARCA_KV_KEY}`, marca.data.get(SEGREDO_MARCA_KV_KEY)!);
    return data;
  }

  it("máquina sem o segredo não apaga nada; a repetição na certa apaga tudo e avisa", async () => {
    const data = await revogadoComSegredoProprio();
    const antes = [...data];
    instalarKv(data);
    const sem = await runKvTokens(ctx(ENV));
    assert.equal(sem.status, "nao_verificado");
    assert.deepEqual([...data], antes);
    const com = await runKvTokens(ctx({ ...ENV, APOIADOR_TOKEN_SECRET: NOVO }));
    assert.equal(com.status, "ok");
    assert.match(com.detail, /havia revogação registrada/);
    assert.deepEqual([...data.keys()], [`${POLL}|${SEGREDO_MARCA_KV_KEY}`]);
  });

  it("falha ao apagar uma entrada derivada preserva o registro de época", async () => {
    const data = await revogadoComSegredoProprio();
    instalarKv(data, true);
    await assert.rejects(runKvTokens(ctx({ ...ENV, APOIADOR_TOKEN_SECRET: NOVO })));
    assert.ok(data.has(`${POLL}|${await apoiadorEpocaKvKey(EMAIL)}`));
  });
});

describe("injetor do envio diário (Brevo)", () => {
  /** Listagem de contatos: https://developers.brevo.com/reference/get-contacts-from-list */
  function instalarBrevo(contacts: Array<{ email: string; attributes: Record<string, string> }>) {
    mock.method(globalThis, "fetch", async (_url: string | URL, init?: RequestInit) => {
      if ((init?.method ?? "GET") === "PUT") return new Response(null, { status: 204 });
      return Response.json(String(_url).includes("/attributes") ? { attributes: [{ name: "POLL_TOKEN" }] } : { contacts, count: contacts.length });
    });
  }

  async function rodar(epocasKv: Pick<CredenciaisKv, "get" | "list">, atual: string) {
    instalarBrevo([{ email: EMAIL, attributes: { POLL_TOKEN: atual } }]);
    const gravados = new Map<string, string>();
    mock.method(console, "error", () => {});
    const r = await runBrevo({
      dryRun: false,
      force: true,
      apiOpts: { apiKey: "chave", listId: 1 },
      secret: SECRET,
      kvConfig: { kvNamespaceId: "ns" },
      putKv: async (k, v) => void gravados.set(k, v),
      epocasKv,
    });
    return { r, gravados };
  }

  it("quem foi revogado recebe o token da época nova, nunca o da 0", async () => {
    const { kv } = memKv({ [await apoiadorEpocaKvKey(EMAIL)]: "1" });
    const { gravados } = await rodar(kv, await computePollToken(SECRET, EMAIL));
    assert.deepEqual([...gravados.keys()], [pollTokenKvKey(await computePollToken(SECRET, EMAIL, 1))]);
  });

  it("falha na leitura das épocas não para o envio nem regrava o token gravado", async () => {
    const falha = async () => {
      throw new Error("KV fora");
    };
    const { r, gravados } = await rodar({ list: falha, get: falha }, "token-gravado");
    assert.deepEqual([r.failed, r.patched, gravados.size], [0, 0, 0]);
  });

  it("leitura pendurada estoura o limite em vez de atrasar", async () => {
    const epocaDe = await carregarEpocasDoEnvio(
      { list: () => new Promise<string[]>(() => {}), get: async () => null },
      { limiteMs: 20, warn: () => {} },
    );
    assert.equal(await epocaDe(EMAIL), null);
  });
});

describe("alarme de validade", () => {
  it("erro de leitura não comenta nem fecha a issue aberta desse check", () => {
    const state = {
      [alarmIssueStateKey("apoio-tokens-vencendo", "x")]: { issueNumber: 1, missingStreak: 1, family: "estado" as const },
    } as unknown as AlarmIssuesState;
    assert.equal(planAlarmReconciliation([], state, 2, [], ausenciaNaoMedida(false))[0].kind, "close");
    assert.deepEqual(planAlarmReconciliation([], state, 2, [], ausenciaNaoMedida(true)), []);
  });
});
