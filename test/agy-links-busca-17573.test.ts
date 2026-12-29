import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { callAgyAgent, type AgyExec } from "../scripts/lib/agy-agent-call.ts";
import { resolveGroundingLinks, type HeadFn } from "../scripts/lib/grounding-links.ts";

const G = "https://vertexaisearch.cloud.google.com/grounding-api-redirect/";
const to = (location: string | null, status = 302): HeadFn => async () => ({ status, location });

test("a resposta e o arquivo do pesquisador saem com o endereço real", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-links-"));
  mkdirSync(join(root, "data"));
  const body = JSON.stringify({ articles: [{ url: `${G}AbC-_9=` }] });
  const exec: AgyExec = async () => ({
    status: 0, stderr: "",
    stdout: JSON.stringify({ event: "result", result: { status: "SUCCESS", structured_output: { files: [{ path: "data/o.json", content: body }], reply: body } } }) + "\n",
  });
  const r = await callAgyAgent({ root, agent: "source-researcher", agentMd: "CORPO", input: "x", outs: ["data/o.json"] }, exec, to("https://canaltech.com.br/ia/?a=1&b=2"));
  for (const t of [r.reply, readFileSync(join(root, "data/o.json"), "utf8")]) {
    assert.equal(JSON.parse(t).articles[0].url, "https://canaltech.com.br/ia/?a=1&b=2");
  }
  assert.deepEqual(r.warnings, []);
});

test("link repetido é consultado uma vez e o JSON continua válido", async () => {
  let calls = 0;
  const head: HeadFn = async () => { calls++; return { status: 302, location: 'https://x.com/a"b?q=\\c' }; };
  const { texts } = await resolveGroundingLinks([JSON.stringify([`${G}a`, `${G}a`])], head);
  assert.equal(calls, 1);
  assert.equal(JSON.parse(texts[0]).length, 2);
});

test("o que não resolve fica como veio e é avisado", async () => {
  for (const head of [to(null, 404), to("javascript:alert(1)"), to(`${G}outro`), async () => { throw new Error("rede"); }] as HeadFn[]) {
    const r = await resolveGroundingLinks([`veja ${G}abc`], head);
    assert.deepEqual(r, { texts: [`veja ${G}abc`], unresolved: [`${G}abc`] });
  }
});

test("falha passageira é repetida; texto sem link não consulta nada", async () => {
  let n = 0;
  const r = await resolveGroundingLinks([`${G}abc`], async () => (n++ ? { status: 302, location: "https://a.com/" } : { status: 503, location: null }));
  assert.equal(r.texts[0], "https://a.com/");
  assert.deepEqual(await resolveGroundingLinks(["https://a.com"], async () => assert.fail("não deveria consultar")), { texts: ["https://a.com"], unresolved: [] });
});
