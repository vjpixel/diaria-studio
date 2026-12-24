/**
 * #16393: GET e DELETE de `publish-shorts` mandam o token no header, nunca na
 * URL, e a paginação do `/media` não sai da origem da Graph.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { graphGet, cancelFacebookScheduledVideo, type GraphDeps } from "../scripts/publish-shorts/facebook.ts";
import { fetchInstagramRecentMedia } from "../scripts/publish-shorts/instagram-confirm.ts";

const TOKEN = "TOKEN-SECRETO";
type Call = { url: string; init?: RequestInit };

function deps(answers: unknown[]): { calls: Call[]; graph: GraphDeps } {
  const calls: Call[] = [];
  const graph: GraphDeps = {
    fetch: async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify(answers[calls.length - 1] ?? {}), { status: 200 });
    },
    sleep: async () => {},
    now: () => new Date("2026-12-24T12:00:00Z"),
    log: () => {},
  };
  return { calls, graph };
}

const auth = (c: Call) => (c.init?.headers as Record<string, string> | undefined)?.Authorization;

describe("#16393 token no header", () => {
  it("graphGet", async () => {
    const { calls, graph } = deps([{ ok: 1 }]);
    await graphGet(graph, "123", { fields: "status" }, { bearer: TOKEN }, "v25.0");
    assert.equal(calls[0].url, "https://graph.facebook.com/v25.0/123?fields=status");
    assert.equal(auth(calls[0]), `Bearer ${TOKEN}`);
  });

  it("DELETE do Reels agendado", async () => {
    const at = Math.floor(Date.parse("2026-12-26T12:00:00Z") / 1000);
    const { calls, graph } = deps([{ published: false, scheduled_publish_time: at }, { success: true }]);
    await cancelFacebookScheduledVideo(graph, { token: TOKEN } as Parameters<typeof cancelFacebookScheduledVideo>[1], "v25.0", "999");
    assert.equal(calls[1].init?.method, "DELETE");
    assert.equal(calls[1].url, "https://graph.facebook.com/v25.0/999");
    for (const c of calls) {
      assert.ok(!c.url.includes(TOKEN));
      assert.equal(auth(c), `Bearer ${TOKEN}`);
    }
  });

  it("paging.next: sem o token na 2a página; outro host lança sem segundo GET", async () => {
    const ok = deps([{ data: [{ id: "1" }], paging: { next: `https://graph.facebook.com/v25.0/ig/media?after=x&access_token=${TOKEN}` } }, { data: [] }]);
    await fetchInstagramRecentMedia(ok.graph, "ig", TOKEN, "v25.0");
    assert.equal(ok.calls.length, 2);
    for (const c of ok.calls) {
      assert.ok(!c.url.includes(TOKEN));
      assert.equal(auth(c), `Bearer ${TOKEN}`);
    }
    const bad = deps([{ data: [], paging: { next: "https://evil.example/media" } }]);
    await assert.rejects(fetchInstagramRecentMedia(bad.graph, "ig", TOKEN, "v25.0"), /paging\.next fora/);
    assert.equal(bad.calls.length, 1);
  });
});
