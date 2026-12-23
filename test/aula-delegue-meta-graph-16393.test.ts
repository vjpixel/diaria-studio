/** #16393: nos GET o token vai no header e `paging.next` só é seguido na origem da Graph. */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { graphGet, graphList, graphPost, GRAPH } from "../scripts/aula-delegue/meta-graph.ts";

const TOKEN = "token-de-teste";

function fakeFetch(pages: unknown[]) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fn = (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return Response.json(pages[calls.length - 1] ?? {});
  }) as typeof fetch;
  return { fn, calls };
}

describe("aula-delegue/meta-graph (#16393)", () => {
  let prev: string | undefined;
  before(() => {
    prev = process.env.FB_ACCESS_TOKEN_PERMANENTE;
    process.env.FB_ACCESS_TOKEN_PERMANENTE = TOKEN;
  });
  after(() => {
    if (prev === undefined) delete process.env.FB_ACCESS_TOKEN_PERMANENTE;
    else process.env.FB_ACCESS_TOKEN_PERMANENTE = prev;
  });

  const assertHeaderOnly = (calls: { url: string; init?: RequestInit }[]) => {
    for (const c of calls) {
      assert.ok(!c.url.includes(TOKEN) && !c.url.includes("access_token"), "URL sem token");
      assert.equal(new Headers(c.init?.headers).get("authorization"), `Bearer ${TOKEN}`);
      assert.ok(c.init?.signal instanceof AbortSignal);
    }
  };

  it("graphList tira o token de paging.next e mantém o cursor", async () => {
    const f = fakeFetch([
      { data: [1], paging: { next: `${GRAPH}/act_1/insights?limit=1&access_token=${TOKEN}&after=c1` } },
      { data: [2] },
    ]);
    assert.deepEqual(await graphList("act_1/insights", { limit: "1" }, f.fn), [1, 2]);
    assertHeaderOnly(f.calls);
    assert.equal(new URL(f.calls[1]!.url).searchParams.get("after"), "c1");
  });

  it("graphGet", async () => {
    const f = fakeFetch([{ id: "9" }]);
    await graphGet("9", "status", f.fn);
    assertHeaderOnly(f.calls);
  });

  it("graphPost sem resposta avisa que a alteração pode ter sido aplicada", async () => {
    const fn = (async () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    }) as typeof fetch;
    await assert.rejects(graphPost("9", { status: "PAUSED" }, fn), /pode ter aplicado a alteração: releia o estado antes de repetir/);
  });

  for (const next of ["https://outro.example/x?after=c", "http://graph.facebook.com/x?after=c"]) {
    it(`paging.next fora da origem da Graph lança: ${new URL(next).origin}`, async () => {
      const f = fakeFetch([{ data: [], paging: { next } }]);
      await assert.rejects(graphList("act_1/insights", {}, f.fn), /fora de/);
      assert.equal(f.calls.length, 1);
    });
  }
});
