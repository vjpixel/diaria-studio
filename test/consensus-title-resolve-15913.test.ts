import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractPageTitle, fetchPageTitle, resolveConsensusTitles, type FetchLike } from "../scripts/lib/consensus-title-resolve.ts";
import { buildNewsletterConsensus } from "../scripts/lib/newsletter-consensus.ts";
import { joinKey } from "../scripts/audit-newsletter-intake.ts";
import { run } from "../scripts/resolve-consensus-titles.ts";

const page = (html: string, status = 200): ReturnType<FetchLike> => Promise.resolve({ok: status < 400, status, text: async () => html});
const fake = (map: Record<string, string | number | Error>): FetchLike => async (url) => {
  const v = map[url];
  if (v instanceof Error) throw v;
  if (typeof v === "number") return page("", v);
  if (v === undefined) return page("", 404);
  return page(v);
};

describe("resolução de título do consenso antes do scorer (#15913)", () => {
  it("resolve título pendente da auditoria sem title_unresolved (#16019)", async () => {
    const article = {url: "https://x.com/y", title: "título pendente (x.com/y)"};
    const fetched: string[] = [];
    const out = await resolveConsensusTitles([article], {fetchImpl: async (url) => {
      fetched.push(url);
      return page("<title>Um título real da matéria</title>");
    }});
    assert.deepEqual(fetched, [article.url]);
    assert.deepEqual(out.resolved, [{url: article.url, title: "Um título real da matéria"}]);
    assert.equal(out.articles[0].title, "Um título real da matéria");
    assert.deepEqual(out.failures, []);
    assert.equal(article.title, "título pendente (x.com/y)");
  });

  it("prefere og:title e cai para <title>, decodificando entidades", () => {
    assert.equal(extractPageTitle('<head><title>Site | Foo</title><meta property="og:title" content="Meet Skydive &amp; friends"></head>'), "Meet Skydive & friends");
    assert.equal(extractPageTitle("<title>\n Gemini  Decision 2 </title>"), "Gemini Decision 2");
    assert.equal(extractPageTitle("<html></html>"), null);
  });

  it("falha por item sem fabricar título: 403, desafio, agregador, protocolo, timeout", async () => {
    const f = fake({
      "https://a.test/403": 403,
      "https://a.test/challenge": "<title>Just a moment...</title>",
      "https://a.test/notitle": "<p>oi</p>",
      "https://a.test/boom": Object.assign(new Error("t"), {name: "TimeoutError"}),
    });
    assert.deepEqual(await fetchPageTitle("https://a.test/403", f), {reason: "acesso_negado_http_403"});
    assert.deepEqual(await fetchPageTitle("https://a.test/challenge", f), {reason: "titulo_generico_ou_desafio"});
    assert.deepEqual(await fetchPageTitle("https://a.test/notitle", f), {reason: "sem_titulo_na_pagina"});
    assert.deepEqual(await fetchPageTitle("https://a.test/boom", f), {reason: "timeout"});
    assert.deepEqual(await fetchPageTitle("ftp://a.test/x", f), {reason: "protocolo_nao_http"});
    assert.deepEqual(await fetchPageTitle("https://tldr.tech/ai/2026-12-17", f), {reason: "agregador_nao_lido"});
  });

  it("resolve só os placeholders, mantém os reais e registra as falhas", async () => {
    const f = fake({"https://openai.com/index/meet-skydive": "<title>Meet Skydive</title>", "https://npr.test/x": 403});
    const out = await resolveConsensusTitles([
      {url: "https://openai.com/index/meet-skydive", title_unresolved: true, flag: "newsletter_extracted"},
      {url: "https://npr.test/x", title_unresolved: true},
      {url: "https://ok.test/y", title: "Um título real e descritivo da matéria"},
    ], {fetchImpl: f});
    assert.equal(out.articles[0].title, "Meet Skydive");
    assert.equal("title_unresolved" in out.articles[0], false);
    assert.equal(out.articles[1].title, undefined);
    assert.equal(out.articles[1].title_unresolved, true);
    assert.equal(out.articles[2].title, "Um título real e descritivo da matéria");
    assert.deepEqual(out.failures, [{url: "https://npr.test/x", reason: "acesso_negado_http_403"}]);
  });

  it("CLI: regrava o unscored, grava sidecar e acrescenta falhas sem duplicar", async () => {
    const dir = mkdtempSync(join(tmpdir(), "resolve-15913-"));
    const articles = [{url: "https://a.test/1", title_unresolved: true}, {url: "https://a.test/2", title_unresolved: true}];
    writeFileSync(join(dir, "newsletter-consensus-unscored.json"), JSON.stringify({articles, categorized: {radar: articles}}));
    writeFileSync(join(dir, "newsletter-fetch-failures.json"), JSON.stringify([{url: "https://a.test/2", reason: "paywall"}]));
    const r = await run(dir, fake({"https://a.test/1": "<title>Lyria 4 chega ao Gemini</title>", "https://a.test/2": 403}));
    assert.equal(r.resolved, 1); assert.equal(r.failed, 1);
    const doc = JSON.parse(readFileSync(join(dir, "newsletter-consensus-unscored.json"), "utf8"));
    assert.equal(doc.articles[0].title, "Lyria 4 chega ao Gemini");
    assert.equal(doc.categorized.radar[0].title, "Lyria 4 chega ao Gemini");
    assert.deepEqual(JSON.parse(readFileSync(join(dir, "newsletter-resolved-titles.json"), "utf8")), [{url: "https://a.test/1", title: "Lyria 4 chega ao Gemini"}]);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, "newsletter-fetch-failures.json"), "utf8")), [{url: "https://a.test/2", reason: "paywall"}]);
  });

  it("re-auditoria: título resolvido não é apagado por metadado posterior com placeholder", () => {
    const links = [
      {url: "https://a.test/x", title: "(newsletter:A)", newsletter: "A <a@x.test>", score: null, destino: "fora da edição", in_pool: false},
      {url: "https://a.test/x", title: "(newsletter:B)", newsletter: "B <b@x.test>", score: null, destino: "fora da edição", in_pool: false},
    ];
    const metadata = [{url: "https://a.test/x", title: "OpenAI announces Skydive agent for ChatGPT"}, {url: "https://a.test/x", title: "(inbox)"}];
    const out = buildNewsletterConsensus(links, metadata, [], [], joinKey);
    assert.equal(out.length, 1);
    assert.equal(out[0].title, "OpenAI announces Skydive agent for ChatGPT");
    assert.notEqual(out[0].title_pending, true);
  });
});
