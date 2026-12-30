/**
 * test/quiz-nivel-ia.test.ts
 *
 * Quiz "Qual seu nível no uso de chatbots de IA?" (`/quiz/nivel-ia`): o POST grava só os
 * campos da allowlist, com a data e a hora do servidor; corpo inválido ou
 * nível que não bate com os acertos é recusado; a leitura autenticada separa
 * os testes do editor (`dono: true`) dos demais.
 */
import { describe, it, test } from "node:test";
import assert from "node:assert/strict";
import {
  buildQuizNivelRecord,
  parseQuizNivelRecord,
  nivelPorAcertos,
  brtHora,
  QUIZ_NIVEL_KV_PREFIX,
  QUIZ_NIVEL_RESULTADO_PATH,
  QUIZ_NIVEL_RESULTADOS_PATH,
  QUIZ_NIVEL_CONTAGEM_PATH,
  contarRespostasQuizNivel,
  QUIZ_NIVEL_ALLOWED_ORIGIN,
  QUIZ_NIVEL_RATE_LIMIT,
  QUIZ_NIVEL_BODY_MAX_BYTES,
  checkQuizNivelRequest,
  quizNivelRateLimitKey,
  QUIZ_NIVEL_COMENTARIO_PATH,
  QUIZ_NIVEL_COMENTARIO_KV_PREFIX,
  QUIZ_NIVEL_COMENTARIO_MAX_CHARS,
  QUIZ_NIVEL_COMENTARIO_BODY_MAX_BYTES,
  QUIZ_NIVEL_COMENTARIO_RATE_LIMIT,
  QUIZ_NIVEL_TTL_SECONDS,
  buildQuizNivelComentario,
} from "../scripts/lib/shared/quiz-nivel.ts";
import { readFileSync } from "node:fs";
import worker from "../workers/site/src/index.ts";
import type { Env } from "../workers/site/src/index.ts";
import { makeTrackedKv, type TrackedKv } from "./_helpers/make-tracked-kv.ts";

const TOKEN = "token-do-quiz";
// 04/12/2026 23h30 em Brasília = 05/12 02h30 UTC.
const NOW = Date.UTC(2026, 11, 5, 2, 30);

const corpo = (over: Record<string, unknown> = {}) => ({
  nivel: 2,
  acertos: 5,
  total: 8,
  rodada: 1,
  sessao: "a1b2c3d4e5f60718",
  dono: false,
  ...over,
});

function envWith(kv: TrackedKv | undefined, overrides: Partial<Env> = {}): Env {
  return {
    ASSETS: { fetch: async () => new Response("asset", { status: 404 }) } as unknown as Env["ASSETS"],
    POLL: { get: async () => null } as unknown as Env["POLL"],
    CURSOS_SUBSCRIBERS: kv as unknown as KVNamespace,
    QUIZ_RESULTADOS_TOKEN: TOKEN,
    ...overrides,
  };
}

const post = (body: unknown, headers: Record<string, string> = {}) =>
  new Request(`https://diar.ia.br${QUIZ_NIVEL_RESULTADO_PATH}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: QUIZ_NIVEL_ALLOWED_ORIGIN, ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

const get = (query: string, token: string | null = TOKEN) =>
  new Request(`https://diar.ia.br${QUIZ_NIVEL_RESULTADOS_PATH}${query}`, {
    headers: token === null ? {} : { Authorization: `Bearer ${token}` },
  });

describe("quiz nível: buildQuizNivelRecord", () => {
  it("monta o registro com dia e hora de Brasília", () => {
    const r = buildQuizNivelRecord(corpo(), NOW);
    assert.ok(r.ok);
    if (!r.ok) return;
    assert.deepEqual(r.record, {
      v: 1,
      criado_em: "2026-12-05T02:30:00.000Z",
      dia: "2026-12-04",
      hora: "23:30",
      nivel: 2,
      acertos: 5,
      total: 8,
      rodada: 1,
      sessao: "a1b2c3d4e5f60718",
      dono: false,
    });
  });

  it("campo a mais no corpo não entra no registro", () => {
    const r = buildQuizNivelRecord(corpo({ email: "fulana@example.com" }), NOW);
    assert.ok(r.ok);
    if (r.ok) assert.ok(!JSON.stringify(r.record).includes("fulana"));
  });

  it("recusa nível que não bate com os acertos e corpos malformados", () => {
    for (const over of [
      { nivel: 3 },
      { acertos: 9 },
      { total: 0 },
      { rodada: 0 },
      { sessao: "curta" },
      { sessao: "<script>" },
      { dono: "sim" },
      { acertos: 2.5 },
    ]) {
      assert.equal(buildQuizNivelRecord(corpo(over), NOW).ok, false, JSON.stringify(over));
    }
    assert.equal(buildQuizNivelRecord([1, 2], NOW).ok, false);
    assert.equal(buildQuizNivelRecord(null, NOW).ok, false);
  });

  it("grava autoavaliação e respostas da rodada (opcionais)", () => {
    const respostas = [[38, 2, 1], [7, 0, 0]];
    const r = buildQuizNivelRecord(corpo({ auto: 3, respostas }), NOW);
    assert.ok(r.ok);
    if (!r.ok) return;
    assert.equal(r.record.auto, 3);
    assert.deepEqual(r.record.respostas, respostas);
    // A leitura do KV mantém os campos novos.
    assert.deepEqual(parseQuizNivelRecord(JSON.parse(JSON.stringify(r.record))), r.record);
    const sem = buildQuizNivelRecord(corpo(), NOW);
    assert.ok(sem.ok && !("auto" in sem.record) && !("respostas" in sem.record));
    for (const over of [
      { auto: 0 },
      { auto: "3" },
      { respostas: [] },
      { respostas: [[38, 4, 1]] },
      { respostas: [[38, 2, 2]] },
      { respostas: [[38, 2, 1], [38, 1, 0]] },
      { respostas: [[38, 2]] },
      { respostas: Array.from({ length: 9 }, (_, k) => [k + 1, 0, 1]) },
    ]) {
      assert.equal(buildQuizNivelRecord(corpo(over), NOW).ok, false, JSON.stringify(over));
    }
  });

  it("grava a origem da visita (opcional, 07/12/2026)", () => {
    const origem = { src: "diaria", meio: "email", campanha: "delegue-claude", conteudo: "caixa-quiz-nivel" };
    const r = buildQuizNivelRecord(corpo({ origem }), NOW);
    assert.ok(r.ok);
    if (!r.ok) return;
    assert.deepEqual(r.record.origem, origem);
    assert.deepEqual(parseQuizNivelRecord(JSON.parse(JSON.stringify(r.record))), r.record);
    const ref = buildQuizNivelRecord(corpo({ origem: { ref: "www.linkedin.com" } }), NOW);
    assert.ok(ref.ok && ref.record.origem?.ref === "www.linkedin.com");
    // Campo fora da allowlist não entra.
    const extra = buildQuizNivelRecord(corpo({ origem: { src: "meta", email: "x" } }), NOW);
    assert.ok(extra.ok && !("email" in (extra.record.origem ?? {})));
    for (const over of [
      { origem: "diaria" },
      { origem: {} },
      { origem: { src: "" } },
      { origem: { src: "a b" } },
      { origem: { src: "x".repeat(61) } },
      { origem: { conteudo: "<script>" } },
      { origem: { ref: 3 } },
    ]) {
      assert.equal(buildQuizNivelRecord(corpo(over), NOW).ok, false, JSON.stringify(over));
    }
  });

  it("grava o id da visita (opcional, 07/12/2026)", () => {
    const vid = "3f2b8c1e-9a4d-4e7b-b1c2-0d9e8f7a6b5c";
    const r = buildQuizNivelRecord(corpo({ vid }), NOW);
    assert.ok(r.ok);
    if (!r.ok) return;
    assert.equal(r.record.vid, vid);
    assert.deepEqual(parseQuizNivelRecord(JSON.parse(JSON.stringify(r.record))), r.record);
    for (const over of [{ vid: "curto" }, { vid: 3 }, { vid: "x".repeat(20) }, { vid: "a".repeat(65) }]) {
      assert.equal(buildQuizNivelRecord(corpo(over), NOW).ok, false, JSON.stringify(over));
    }
    // Lido do KV com forma errada: o campo cai, o registro fica.
    const lido = parseQuizNivelRecord({ ...JSON.parse(JSON.stringify(r.record)), vid: "<x>" });
    assert.ok(lido && !("vid" in lido));
  });

  it("nível pela proporção, como na página", () => {
    assert.equal(nivelPorAcertos(3, 8), 1);
    assert.equal(nivelPorAcertos(4, 8), 1);
    assert.equal(nivelPorAcertos(5, 8), 2);
    assert.equal(nivelPorAcertos(6, 8), 2);
    assert.equal(nivelPorAcertos(7, 8), 3);
    assert.equal(nivelPorAcertos(12, 16), 2);
    assert.equal(brtHora(Date.UTC(2026, 11, 7, 3, 5)), "00:05");
  });
});

describe("quiz nível: rotas do Worker", () => {
  it("POST grava no KV com o prefixo e responde 204", async () => {
    const kv = makeTrackedKv();
    const res = await worker.fetch(post(corpo()), envWith(kv));
    assert.equal(res.status, 204);
    const keys = [...kv._map.keys()];
    assert.equal(keys.length, 1);
    assert.ok(keys[0].startsWith(QUIZ_NIVEL_KV_PREFIX));
  });

  it("POST inválido responde 400 e não grava", async () => {
    const kv = makeTrackedKv();
    for (const body of ["não é json", corpo({ nivel: 1, acertos: 8 }), "x".repeat(2000)]) {
      const res = await worker.fetch(post(body), envWith(kv));
      assert.equal(res.status, 400);
    }
    assert.equal(kv._map.size, 0);
  });

  it("leitura exige o token e separa os testes do editor", async () => {
    const kv = makeTrackedKv({}, { listPageSize: 1 });
    const env = envWith(kv);
    await worker.fetch(post(corpo()), env);
    // Sessão própria: desde o #14826 a chave é sessão+rodada, e o teste do
    // editor vem de outro navegador.
    await worker.fetch(post(corpo({ dono: true, nivel: 3, acertos: 8, sessao: "d0n0d0n0d0n0" })), env);
    await worker.fetch(post(corpo({ rodada: 2, acertos: 10, total: 16, nivel: 2 })), env);

    assert.equal((await worker.fetch(get("", null), env)).status, 401);
    assert.equal((await worker.fetch(get("", "errado"), env)).status, 401);
    assert.equal((await worker.fetch(get(""), envWith(kv, { QUIZ_RESULTADOS_TOKEN: undefined }))).status, 503);

    const hoje = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const res = await worker.fetch(get(`?de=${hoje}&ate=${hoje}`), env);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { total: number; total_testes_do_dono: number; registros: { dono: boolean }[] };
    assert.equal(body.total, 2);
    assert.equal(body.total_testes_do_dono, 1);
    assert.ok(body.registros.every((r) => !r.dono));
  });
});

// #14826: o POST era público sem checagem de origem, sem teto e acumulava uma
// chave nova por envio. Agora: Origin do apex, Content-Type JSON,
// Content-Length conferido antes de ler, rate limit por IP e chave por
// sessão+rodada (repetir sobrescreve).
describe("quiz nível: proteção do POST (#14826)", () => {
  it("checkQuizNivelRequest: origem, tipo e tamanho", () => {
    const h = (o: Record<string, string>) => new Headers(o);
    const okHeaders = { Origin: QUIZ_NIVEL_ALLOWED_ORIGIN, "Content-Type": "application/json; charset=utf-8" };
    assert.deepEqual(checkQuizNivelRequest(h(okHeaders)), { ok: true });
    assert.deepEqual(checkQuizNivelRequest(h({ "Content-Type": "application/json" })), {
      ok: false, status: 403, reason: "forbidden_origin",
    });
    assert.deepEqual(checkQuizNivelRequest(h({ ...okHeaders, Origin: "https://evil.example" })), {
      ok: false, status: 403, reason: "forbidden_origin",
    });
    assert.deepEqual(checkQuizNivelRequest(h({ ...okHeaders, "Content-Type": "text/plain" })), {
      ok: false, status: 415, reason: "unsupported_media_type",
    });
    assert.deepEqual(
      checkQuizNivelRequest(h({ ...okHeaders, "Content-Length": String(QUIZ_NIVEL_BODY_MAX_BYTES + 1) })),
      { ok: false, status: 400, reason: "invalid_body" },
    );
    assert.deepEqual(checkQuizNivelRequest(h({ ...okHeaders, "Content-Length": "120" })), { ok: true });
  });

  it("POST de outra origem, sem Origin ou como text/plain é recusado e não grava", async () => {
    const kv = makeTrackedKv();
    const env = envWith(kv);
    assert.equal((await worker.fetch(post(corpo(), { Origin: "https://evil.example" }), env)).status, 403);
    const semOrigin = new Request(`https://diar.ia.br${QUIZ_NIVEL_RESULTADO_PATH}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(corpo()),
    });
    assert.equal((await worker.fetch(semOrigin, env)).status, 403);
    assert.equal((await worker.fetch(post(corpo(), { "Content-Type": "text/plain" }), env)).status, 415);
    assert.equal(kv._map.size, 0);
  });

  it("o mesmo envio repetido sobrescreve a mesma chave (sessão + rodada)", async () => {
    const kv = makeTrackedKv();
    const env = envWith(kv);
    for (let i = 0; i < 5; i++) assert.equal((await worker.fetch(post(corpo()), env)).status, 204);
    await worker.fetch(post(corpo({ rodada: 2 })), env);
    const registros = [...kv._map.keys()].filter((k) => k.startsWith(QUIZ_NIVEL_KV_PREFIX));
    assert.equal(registros.length, 2);
    assert.ok(registros.every((k) => /:a1b2c3d4e5f60718-[12]$/.test(k)), registros.join(","));
  });

  it("rate limit por IP: acima do teto responde 429 e não grava registro novo", async () => {
    const kv = makeTrackedKv();
    const env = envWith(kv);
    const ip = { "CF-Connecting-IP": "203.0.113.7" };
    for (let i = 0; i < QUIZ_NIVEL_RATE_LIMIT; i++) {
      const sessao = `sessao${String(i).padStart(4, "0")}`;
      assert.equal((await worker.fetch(post(corpo({ sessao }), ip), env)).status, 204);
    }
    const antes = [...kv._map.keys()].filter((k) => k.startsWith(QUIZ_NIVEL_KV_PREFIX)).length;
    assert.equal(antes, QUIZ_NIVEL_RATE_LIMIT);
    const res = await worker.fetch(post(corpo({ sessao: "sessaoextra1" }), ip), env);
    assert.equal(res.status, 429);
    const depois = [...kv._map.keys()].filter((k) => k.startsWith(QUIZ_NIVEL_KV_PREFIX)).length;
    assert.equal(depois, antes);
    assert.ok(kv._map.has(quizNivelRateLimitKey("203.0.113.7")));
    // Outro IP segue livre.
    const outro = await worker.fetch(post(corpo({ sessao: "sessaoextra1" }), { "CF-Connecting-IP": "198.51.100.2" }), env);
    assert.equal(outro.status, 204);
  });

  it("a chave do contador fica fora do prefixo que a leitura lista", () => {
    assert.ok(!quizNivelRateLimitKey("1.2.3.4").startsWith(QUIZ_NIVEL_KV_PREFIX));
    assert.equal(quizNivelRateLimitKey(""), "");
  });
});

test("#26: contagem soma as respostas por pergunta, sem os testes do editor", async () => {
  const base = {
    v: 1, criado_em: "2026-12-05T12:00:00.000Z", dia: "2026-12-05", hora: "09:00",
    nivel: 1, acertos: 1, total: 2, rodada: 1, sessao: "abcdefgh", respostas: [[3, 0, 1], [7, 1, 0]],
  };
  const registros = [{ ...base, dono: false }, { ...base, sessao: "ijklmnop", dono: false }, { ...base, dono: true }];
  const kv = {
    list: async ({ prefix }: { prefix: string }) => ({
      keys: prefix.endsWith("2026-12-05:") ? registros.map((metadata, i) => ({ name: `${prefix}${i}`, metadata })) : [],
      list_complete: true,
    }),
    get: async () => null,
  };
  const dados = await contarRespostasQuizNivel(kv as never, Date.parse("2026-12-06T12:00:00Z"));
  assert.deepEqual(dados, { contagem: { "3": 2, "7": 2 }, acertos: { "3": 2, "7": 0 }, resultados: { "1/2/1": 2 } });
});

test("#34: resultados contam cada sessão uma vez, pela última rodada", async () => {
  const r = (sessao: string, rodada: number, acertos: number, total: number, dono = false) => ({
    v: 1, criado_em: `2026-12-05T12:0${rodada}:00.000Z`, dia: "2026-12-05", hora: "09:00",
    nivel: 1, acertos, total, rodada, sessao, dono,
  });
  const registros = [r("aaaaaaaa", 1, 6, 8), r("aaaaaaaa", 2, 13, 16), r("bbbbbbbb", 1, 6, 8), r("cccccccc", 1, 8, 8, true)];
  const kv = {
    list: async ({ prefix }: { prefix: string }) => ({
      keys: prefix.endsWith("2026-12-05:") ? registros.map((metadata, i) => ({ name: `${prefix}${i}`, metadata })) : [],
      list_complete: true,
    }),
    get: async () => null,
  };
  const dados = await contarRespostasQuizNivel(kv as never, Date.parse("2026-12-06T12:00:00Z"));
  assert.deepEqual(dados.resultados, { "13/16/2": 1, "6/8/1": 1 });
});

test("#26: a rota de contagem é pública, só agregada e com cache", async () => {
  const kv = { list: async () => ({ keys: [], list_complete: true }), get: async () => null };
  const res = await worker.fetch(new Request(`https://diar.ia.br${QUIZ_NIVEL_CONTAGEM_PATH}`), { CURSOS_SUBSCRIBERS: kv } as unknown as Env);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("Cache-Control") ?? "", /max-age=600/);
  assert.deepEqual(await res.json(), { ok: true, contagem: {}, acertos: {}, resultados: {} });
});

describe("quiz nível: comentário (#17995)", () => {
  const coment = (over: Record<string, unknown> = {}) => ({
    sessao: "a1b2c3d4e5f60718",
    nivel: 2,
    rodada: 1,
    dono: false,
    comentario: "Gostei das situações.",
    ...over,
  });
  const postComent = (body: unknown, headers: Record<string, string> = {}) =>
    new Request(`https://diar.ia.br${QUIZ_NIVEL_COMENTARIO_PATH}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: QUIZ_NIVEL_ALLOWED_ORIGIN, ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  const chaves = (kv: TrackedKv) => [...kv._map.keys()].filter((k) => k.startsWith(QUIZ_NIVEL_COMENTARIO_KV_PREFIX));
  const gravado = (kv: TrackedKv) => JSON.parse(kv._map.get(chaves(kv)[0])!) as Record<string, unknown>;
  const hoje = () => new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString().slice(0, 10);

  it("monta por allowlist, com hora do servidor, limpando controle e bordas", () => {
    const r = buildQuizNivelComentario(coment({ comentario: "  um\r\ndois\u0007  ", email: "x@example.com" }), NOW);
    assert.ok(r.ok);
    if (!r.ok) return;
    assert.equal(r.record.comentario, "um\ndois");
    assert.equal(r.record.dia, "2026-12-04");
    assert.ok(!("email" in r.record));
  });

  it("recusa vazio, grande demais e campos inválidos", () => {
    const motivo = (over: Record<string, unknown>) => {
      const r = buildQuizNivelComentario(coment(over), NOW);
      return r.ok ? "ok" : r.reason;
    };
    assert.equal(motivo({ comentario: " \n\t " }), "empty_comment");
    assert.equal(motivo({ comentario: "a".repeat(QUIZ_NIVEL_COMENTARIO_MAX_CHARS) }), "ok");
    assert.equal(motivo({ comentario: "a".repeat(QUIZ_NIVEL_COMENTARIO_MAX_CHARS + 1) }), "comment_too_long");
    for (const over of [{ sessao: "x" }, { nivel: 4 }, { rodada: 0 }, { dono: "sim" }, { comentario: 3 }, { vid: "curto" }]) {
      assert.equal(motivo(over), "invalid_body", JSON.stringify(over));
    }
  });

  it("grava com a retenção do resultado, sem o texto na metadata, e o reenvio substitui", async () => {
    const kv = makeTrackedKv();
    const puts: { key: string; opts: unknown }[] = [];
    const put = kv.put.bind(kv);
    kv.put = (async (key: string, value: string, opts?: unknown) => {
      puts.push({ key, opts });
      return put(key, value, opts as never);
    }) as typeof kv.put;
    const env = envWith(kv);
    assert.equal((await worker.fetch(postComent(coment()), env)).status, 204);
    assert.equal((await worker.fetch(postComent(coment({ comentario: "mudei", rodada: 2 })), env)).status, 204);
    assert.equal(chaves(kv).length, 1);
    assert.equal(gravado(kv).comentario, "mudei");
    const opts = puts.find((p) => p.key.startsWith(QUIZ_NIVEL_COMENTARIO_KV_PREFIX))!.opts as {
      expirationTtl: number;
      metadata: Record<string, unknown>;
    };
    assert.equal(opts.expirationTtl, QUIZ_NIVEL_TTL_SECONDS);
    assert.deepEqual(Object.keys(opts.metadata), ["dia"]);
  });

  it("aceita o texto no teto com 3 bytes por caractere", async () => {
    const kv = makeTrackedKv();
    const texto = "€".repeat(QUIZ_NIVEL_COMENTARIO_MAX_CHARS);
    assert.equal((await worker.fetch(postComent(coment({ comentario: texto })), envWith(kv))).status, 204);
  });

  it("recusa outra origem, outro tipo, corpo grande, vazio e longo, sem gravar", async () => {
    const kv = makeTrackedKv();
    const env = envWith(kv);
    const status = async (req: Request) => (await worker.fetch(req, env)).status;
    assert.equal(await status(postComent(coment(), { Origin: "https://evil.example" })), 403);
    assert.equal(await status(postComent(coment(), { "Content-Type": "text/plain" })), 415);
    assert.equal(await status(postComent("x".repeat(QUIZ_NIVEL_COMENTARIO_BODY_MAX_BYTES + 1))), 400);
    assert.equal(await status(postComent("não é json")), 400);
    assert.equal(await status(postComent(coment({ comentario: "  " }))), 400);
    assert.equal(await status(postComent(coment({ comentario: "a".repeat(1001) }))), 400);
    assert.equal(kv._map.size, 0);
  });

  it("o teto do resultado continua em 1024 bytes", async () => {
    const res = await worker.fetch(post({ ...corpo(), extra: "x".repeat(1500) }), envWith(makeTrackedKv()));
    assert.equal(res.status, 400);
  });

  it("limite por IP em contador próprio, sem consumir o do resultado", async () => {
    const kv = makeTrackedKv();
    const env = envWith(kv);
    const ip = { "CF-Connecting-IP": "203.0.113.9" };
    for (let i = 0; i < QUIZ_NIVEL_COMENTARIO_RATE_LIMIT; i++) {
      assert.equal((await worker.fetch(postComent(coment(), ip), env)).status, 204);
    }
    assert.equal((await worker.fetch(postComent(coment({ sessao: "outrasessao1" }), ip), env)).status, 429);
    assert.equal(chaves(kv).length, 1);
    assert.equal((await worker.fetch(post(corpo(), ip), env)).status, 204);
  });

  it("a leitura autenticada traz data, nível, sessão e texto, com os testes do editor à parte", async () => {
    const kv = makeTrackedKv({}, { listPageSize: 1 });
    const env = envWith(kv);
    await worker.fetch(post(corpo()), env);
    await worker.fetch(postComent(coment()), env);
    await worker.fetch(postComent(coment({ sessao: "d0n0d0n0d0n0", dono: true, comentario: "teste" })), env);

    assert.equal((await worker.fetch(get("", "errado"), env)).status, 401);
    type Item = { sessao: string; nivel: number; comentario: string; dia: string; hora: string };
    const body = (await (await worker.fetch(get(`?de=${hoje()}&ate=${hoje()}`), env)).json()) as {
      total: number;
      comentarios: Item[];
      comentarios_do_dono: Item[];
    };
    assert.equal(body.total, 1, "comentário não entra nos resultados");
    assert.deepEqual(body.comentarios.map((c) => [c.sessao, c.nivel, c.comentario]), [["a1b2c3d4e5f60718", 2, "Gostei das situações."]]);
    assert.ok(body.comentarios[0].dia && body.comentarios[0].hora);
    assert.deepEqual(body.comentarios_do_dono.map((c) => c.comentario), ["teste"]);

    const antes = (await (await worker.fetch(get("?de=2026-01-01&ate=2026-01-01"), env)).json()) as { comentarios: Item[] };
    assert.deepEqual(antes.comentarios, []);
  });

  it("falha só na leitura dos comentários não derruba os resultados nem passa por vazio", async () => {
    const kv = makeTrackedKv();
    const env = envWith(kv);
    await worker.fetch(post(corpo()), env);
    const list = kv.list.bind(kv);
    kv.list = (async (o: { prefix: string }) => {
      if (o.prefix === QUIZ_NIVEL_COMENTARIO_KV_PREFIX) throw new Error("boom");
      return list(o as never);
    }) as typeof kv.list;
    const res = await worker.fetch(get(`?de=${hoje()}&ate=${hoje()}`), env);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { total: number; comentarios: unknown; comentarios_erro: boolean };
    assert.equal(body.total, 1);
    assert.equal(body.comentarios, null);
    assert.equal(body.comentarios_erro, true);
  });

  it("a página tem o campo rotulado, com o mesmo teto, e não injeta o texto como HTML", () => {
    const html = readFileSync(new URL("../workers/site/public/quiz/nivel-ia/index.html", import.meta.url), "utf8");
    assert.match(html, /<label for="coment">O que você achou do quiz\?<\/label>/);
    assert.ok(html.includes(`maxlength="${QUIZ_NIVEL_COMENTARIO_MAX_CHARS}"`));
    assert.match(html, /role="status" aria-live="polite"/);
    assert.ok(html.includes(`"${QUIZ_NIVEL_COMENTARIO_PATH}"`));
    assert.ok(html.indexOf('class="coment"') > html.indexOf("${oferta}"), "vem depois do convite");
    const funcao = html.slice(html.indexOf("function ligarComentario"), html.indexOf("const restantes"));
    assert.ok(!funcao.includes("innerHTML"));
    assert.ok(funcao.includes("campo.readOnly = true") && funcao.includes("campo.readOnly = false"));
  });
});
