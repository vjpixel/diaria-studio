/**
 * #12556 — o n8n da Stack passa a devolver `{"ok": true, "url", "id"}`.
 * `id` no topo é lido, vai pro registro e aparece na linha do link; a resposta
 * antiga `{"ok": true}` segue aceita.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { sendStackPost, extractStackPostIdentity, extractStackPostUrl } from "../scripts/lib/stack-webhook.ts";
import { circleStackPostLinkLine } from "../scripts/lib/circle-stack-schedule.ts";

const send = (body: string) =>
  sendStackPost("https://n8n.example/webhook/x", "k", { title: "t", body: "b" } as never, (async () => new Response(body, { status: 200 })) as typeof fetch);

describe("#12556 — {ok,url,id}", () => {
  it("lê url e id do topo", async () => {
    const r = await send('{"ok":true,"url":"https://plataforma.stack.com.br/c/radar/p","id":42}');
    assert.equal(r.postUrl, "https://plataforma.stack.com.br/c/radar/p");
    assert.equal(r.postId, 42);
  });
  it("resposta antiga {ok:true} segue aceita, sem url nem id", async () => {
    const r = await send('{"ok":true}');
    assert.equal(r.postUrl, null);
    assert.equal(r.postId, null);
  });
  it("id inválido no topo é ignorado", () => {
    assert.equal(extractStackPostIdentity({ ok: true, id: "42" }).postId, null);
    assert.equal(extractStackPostUrl({ ok: true, url: "http://x" }), null);
  });
  it("linha do link mostra o id", () => {
    assert.equal(circleStackPostLinkLine("https://x.test/p", "T", 42), "Link do post: https://x.test/p (id 42)");
    assert.equal(circleStackPostLinkLine("https://x.test/p", "T"), "Link do post: https://x.test/p");
  });
});

describe("#12556 — revisão", () => {
  it("id solto no topo não confirma publicação", async () => {
    await assert.rejects(() => send('{"id":42}'), /não confirmada/);
  });
  it("post.id vence o id do topo", () => {
    assert.equal(extractStackPostIdentity({ ok: true, id: 1, post: { id: 2 } }).postId, 2);
  });
  it("id sem url aparece na linha genérica", () => {
    assert.match(circleStackPostLinkLine(null, "T", 42), /\(id 42\)/);
  });
});
