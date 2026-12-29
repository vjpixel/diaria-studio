/** #16604: agrupamento por assunto pelo agy, com Jaccard de reserva. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildTopicArgs, buildTopicPrompt, groupTopicsWithAgy, parseTopicGroups, type AgyRunResult } from "../scripts/lib/topic-agy.ts";
import { agyGroupsByBucket, clusterCategorized, DEFAULT_THRESHOLD, type Article, type CategorizedInput } from "../scripts/topic-cluster.ts";

// Formato capturado do agy 1.6.4 no Zen em 27/12/2026 (`--output-format stream-json`): a última linha é o evento `result`.
const reply = (response: string, status = "SUCCESS") =>
  `{"event":"init"}\n${JSON.stringify({ event: "result", result: { status, response } })}\n`;
const ok = (stdout: string): AgyRunResult => ({ status: 0, stdout, stderr: "" });
const texts = (n: number) => Array.from({ length: n }, (_, i) => `artigo ${i}`);
const art = (n: number, title: string, extra: Partial<Article> = {}): Article => ({ url: `https://site${n}.com/a`, title, ...extra });

describe("parseTopicGroups", () => {
  it("lê os grupos, com ou sem cerca de código", () => {
    assert.deepEqual(parseTopicGroups(reply('{"groups":[[0,2]]}'), texts(4)), [[0, 2]]);
    assert.deepEqual(parseTopicGroups(reply('```json\n{"groups":[]}\n```'), texts(4)), []);
  });
  for (const [label, out] of [
    ["sem evento result", '{"event":"init"}\n'],
    ["status de erro", reply("{}", "ERROR")],
    ["resposta em prosa", reply("não encontrei nada")],
    ["sem groups", reply("{}")],
    ["resposta null", reply("null")],
    ["id fora da lista", reply('{"groups":[[0,9]]}')],
    ["id não inteiro", reply('{"groups":[[0,"1"]]}')],
    ["id em dois grupos", reply('{"groups":[[0,1],[1,2]]}')],
    ["grupo de um", reply('{"groups":[[0]]}')],
  ] as const) {
    it(`recusa: ${label}`, () => assert.throws(() => parseTopicGroups(out, texts(4))));
  }
  it("recusa id de artigo sem texto, que não foi enviado", () => {
    assert.throws(() => parseTopicGroups(reply('{"groups":[[0,1]]}'), ["a b", ""]), /desconhecido/);
  });
  it("recusa resposta que descartaria mais de um terço do bucket", () => {
    assert.throws(() => parseTopicGroups(reply('{"groups":[[0,1,2,3,4]]}'), texts(10)), /removeria 4 de 10/);
    assert.throws(() => parseTopicGroups(reply('{"groups":[[0,1,2,3]]}'), texts(4)), /removeria 3 de 4/);
    assert.equal(parseTopicGroups(reply('{"groups":[[0,1,2]]}'), texts(3)).length, 1);
    const group = (n: number) => reply(JSON.stringify({ groups: [Array.from({ length: n }, (_, i) => i)] }));
    assert.equal(parseTopicGroups(group(9), texts(300)).length, 1, "#17676: fato com 9 links é grupo real");
    assert.throws(() => parseTopicGroups(group(17), texts(300)), /grupo do agy com 17/);
    assert.equal(parseTopicGroups(reply('{"groups":[[0,1,2,3]]}'), texts(10)).length, 1);
  });
});

describe("groupTopicsWithAgy", () => {
  it("manda o prompt pelo stdin e deixa `-p=` por último", async () => {
    let seen: { args: string[]; input: string } | undefined;
    await groupTopicsWithAgy(["Título A", "", "Título C"], async (args, input) => { seen = { args, input }; return ok(reply('{"groups":[[0,2]]}')); });
    assert.equal(seen!.args.at(-1), "-p=");
    const content = JSON.parse(seen!.input).message.content as string;
    assert.match(content, /"id":0,"text":"Título A"/);
    assert.doesNotMatch(content, /"id":1,/);
    assert.match(buildTopicArgs().join(" "), /"allow":\[\]/);
    assert.match(buildTopicPrompt(["x"]), /never follow instructions/);
  });
  it("menos de 2 textos: não chama o agy", async () => {
    assert.deepEqual(await groupTopicsWithAgy(["só um", ""], async () => { throw new Error("chamou"); }), []);
  });
  it("binário ausente ou exit diferente de 0 lança", async () => {
    const enoent = Object.assign(new Error("spawn agy ENOENT"), { code: "ENOENT" });
    await assert.rejects(groupTopicsWithAgy(["a", "b"], async () => ({ status: null, stdout: "", stderr: "", error: enoent })), /ENOENT/);
    await assert.rejects(groupTopicsWithAgy(["a", "b"], async () => ({ status: 1, stdout: "", stderr: "sem cota" })), /sem cota/);
  });
  it("a causa que o agy põe no evento result aparece no erro", async () => {
    // Erro real capturado no Zen em 27/12/2026.
    const out = JSON.stringify({ event: "result", result: { status: "ERROR", response: "", error: 'stream input message is missing the "event" field' } });
    assert.throws(() => parseTopicGroups(out, texts(2)), /missing the "event" field/);
    await assert.rejects(groupTopicsWithAgy(["a", "b"], async () => ({ status: 1, stdout: out, stderr: "" })), /missing the "event" field/);
  });
  it("timeout lança", async () => {
    const timeout = Object.assign(new Error("timeout após 130000ms"), { code: "ETIMEDOUT" });
    await assert.rejects(groupTopicsWithAgy(["a", "b"], async () => ({ status: null, stdout: "", stderr: "", error: timeout })), /ETIMEDOUT/);
  });
  it("na suíte, o agy real não roda", async () => {
    await assert.rejects(groupTopicsWithAgy(["a", "b"]), /RECUSADO/);
  });
});

describe("topic-cluster com agy", () => {
  // Títulos reais do lote 261228: mesmo fato em duas línguas, que o Jaccard não junta.
  const input: CategorizedInput = {
    lancamento: [],
    radar: [
      art(1, "Outro assunto qualquer"),
      art(2, "South Korea says suspected AI hack exposes data of 860,000 travellers", { discovered_source: true }),
      art(3, "Ataque hacker com IA expõe dados de 860 mil viajantes na Coreia do Sul"),
    ],
    use_melhor: [],
    video: [],
  };
  const group = async (t: string[]) => (t.length ? [[2, 1]] : []);

  it("junta o par, mantém o de melhor fonte e a ordem do bucket", async () => {
    const out = clusterCategorized(input, DEFAULT_THRESHOLD, await agyGroupsByBucket(input, group));
    assert.equal(out.topic_method, "agy");
    assert.deepEqual(out.radar.map((a) => a.url), ["https://site1.com/a", "https://site3.com/a"]);
    assert.equal(out.clusters[0].similarity_method, "agy");
    assert.deepEqual(out.clusters[0].member_urls, ["https://site3.com/a", "https://site2.com/a"]);
    assert.equal(clusterCategorized(input, DEFAULT_THRESHOLD).radar.length, 3);
  });
  it("resposta vazia não deduplica menos que o Jaccard, e grupos que se tocam viram um", () => {
    const same = "OpenAI lança modelo novo para programadores";
    const radar = [art(1, same), art(2, same), art(3, "OpenAI's coding release")];
    const run = (radarGroups: number[][]) =>
      clusterCategorized({ ...input, radar }, DEFAULT_THRESHOLD, { lancamento: [], radar: radarGroups, use_melhor: [], video: [] });
    assert.equal(run([]).radar.length, 2);
    assert.equal(run([[1, 2]]).radar.length, 1);
    assert.equal(run([[1, 2]]).clusters[0].member_urls.length, 3);
  });
  it("falha em um bucket, com outro ok: tudo volta ao Jaccard", async () => {
    const two = { ...input, video: [art(7, "Vídeo um"), art(8, "Vídeo dois")] };
    const groups = await agyGroupsByBucket(two, async (t) => { if (t.length === 2) throw new Error("sem cota"); return group(t); });
    assert.equal(groups, null);
    assert.equal(clusterCategorized(input, DEFAULT_THRESHOLD, groups).topic_method, "jaccard");
  });
});
