/** #16654: a verify de DM acusa palavra-chave sem resposta (caso #15001: QUIZ respondia, AULA não). */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { checkKeywords, exitCodeFor, matchesExpected, missingFlows, CHANNELS, type KeywordResult } from "../scripts/verify-nextags-keywords.ts";
import { listFlows } from "../scripts/lib/nextags.ts";
import { nextagsKeywordLink } from "../scripts/lib/shared/latest-edition-redirect.ts";

const all = (): KeywordResult[] =>
  (["quiz", "aula"] as const).flatMap((keyword) =>
    Object.entries(CHANNELS).map(([channel, source]) => ({ keyword, channel, reply_url: nextagsKeywordLink(keyword, source) })),
  );

describe("verify-nextags-keywords (#16654)", () => {
  it("acusa a palavra sem resposta (#15001)", () => {
    const results = all().map((r) => (r.keyword === "aula" && r.channel === "instagram-comentario" ? { ...r, reply_url: null } : r));
    const cells = checkKeywords(results);
    const bad = cells.filter((c) => c.status !== "ok");
    assert.deepEqual(bad.map((c) => [c.keyword, c.channel, c.status]), [["aula", "instagram-comentario", "sem_resposta"]]);
    assert.equal(exitCodeFor(cells, null, false), 2);
  });

  it("acusa link com UTM da rede errada", () => {
    const results = [...all(), { keyword: "QUIZ", channel: "tiktok-dm", reply_url: nextagsKeywordLink("quiz", "instagram") }];
    const cell = checkKeywords(results).find((c) => c.keyword === "quiz" && c.channel === "tiktok-dm")!;
    assert.equal(cell.status, "link_errado");
  });

  it("todas certas sai 0; célula não testada sai 3", () => {
    assert.equal(exitCodeFor(checkKeywords(all()), [], false), 0);
    const partial = checkKeywords(all().slice(1));
    assert.equal(partial[0].status, "nao_testado");
    assert.equal(exitCodeFor(partial, null, false), 3);
    assert.equal(checkKeywords([{ keyword: "quiz", channel: "instagram-dm" }])[1].status, "nao_testado");
    assert.equal(exitCodeFor(null, [], false), 3);
  });

  it("entrada com palavra ou canal desconhecido é erro, não silêncio", () => {
    assert.throws(() => checkKeywords([{ keyword: "aulas", channel: "instagram-dm", reply_url: null }]), /desconhecida/);
  });

  it("ignora parâmetro extra e não aceita outro caminho", () => {
    const expected = nextagsKeywordLink("aula", "tiktok");
    assert.ok(matchesExpected(`${expected}&_t=abc`, expected));
    assert.ok(!matchesExpected(expected.replace("delegueclaude", "outra"), expected));
    assert.ok(!matchesExpected("não é url", expected));
  });

  it("GET /accounts/flows: fluxo ausente é acusado; resposta fora do formato lança", async () => {
    // Formato do Swagger 1.1 e de resposta real de 24/12/2026: [{ id, name }].
    const fetchImpl = (async () => new Response(JSON.stringify([{ id: 1, name: "QUIZ por canal" }]))) as typeof fetch;
    assert.deepEqual(missingFlows(await listFlows({ apiKey: "k", fetchImpl })), ["AULA por canal"]);
    const bad = (async () => new Response(JSON.stringify({ data: [] }))) as typeof fetch;
    await assert.rejects(listFlows({ apiKey: "k", fetchImpl: bad }), /lista de fluxos/);
  });
});
