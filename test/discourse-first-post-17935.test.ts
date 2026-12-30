/**
 * #17935: tópico Discourse servido a browser traz o post dentro de `<noscript>`,
 * que o `htmlToText` remove; a captura do D2 da 261230 guardou 409 bytes.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { discourseFirstPost } from "../scripts/lib/discourse-post.ts";
import { fetchSourceText, htmlToText } from "../scripts/fetch-source-text.ts";

const PAGE = readFileSync(new URL("./fixtures/discourse-topic-17935.html", import.meta.url), "utf8");
const respond = (html: string) =>
  (async () => new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } })) as unknown as typeof fetch;

async function textOf(html: string): Promise<string> {
  const r = await fetchSourceText("https://x.test/t/topico/1", respond(html));
  assert.ok(r.ok);
  return r.text;
}

describe("#17935: post original de tópico Discourse", () => {
  it("entrega título e post 1, sem respostas, navegação nem restos de <link>", async () => {
    const text = await textOf(PAGE);
    assert.ok(text.startsWith("New to Discourse? Start here!"));
    assert.match(text, /share ideas about Discourse/);
    assert.match(text, /general support/); // div aninhado não encerra o recorte
    assert.match(text, /Enjoy your stay!$/);
    assert.doesNotMatch(text, /resposta que não deve entrar|Start my own Community|Powered by|12 Likes|rel="stylesheet"/);
  });

  it("sem a meta generator do Discourse, a extração genérica não muda", async () => {
    const other = PAGE.replace('content="Discourse ', 'content="Outro ');
    assert.equal(discourseFirstPost(other), null);
    assert.equal(await textOf(other), htmlToText(other));
  });

  it("sem o corpo do post 1, não pega a resposta e cai na extração genérica", () => {
    assert.equal(discourseFirstPost(PAGE.replace(`<div class='post' itemprop="text">`, "<div>")), null);
    assert.equal(discourseFirstPost(PAGE.replace("id='post_1'", "id='post_21'")), null);
  });

  it("post só de <img> ou só de <aside> devolve null", () => {
    const page = (post: string) =>
      `<meta name="generator" content="Discourse 3.0"><title>Topico</title><div id="post_1"><div itemprop="text">${post}</div></div>`;
    assert.equal(discourseFirstPost(page(`<p><img src="a.png" alt="foto">&nbsp;</p>`)), null);
    assert.equal(discourseFirstPost(page(`<aside class="onebox"><a href="https://x.test">Link embutido</a></aside>`)), null);
    assert.ok(discourseFirstPost(page(`<p>texto <img src="a.png"></p>`)));
  });

  it("div sem fechamento devolve null", () => {
    assert.equal(discourseFirstPost(PAGE.slice(0, PAGE.indexOf("<p>Enjoy"))), null);
  });
});
