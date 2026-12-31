/** #18076: override lido na chamada (o `.env` do CLI entra depois dos imports) e valor em branco vale o default. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { getGlobalDispatcher, MockAgent, setGlobalDispatcher } from "undici";
import { fetchTop1ForPeriod } from "../scripts/fetch-leaderboard-top1.ts";
import { fetchPollStats } from "../scripts/fetch-poll-stats.ts";
import { DIARIA_EIA_URL } from "../scripts/lib/canonical-urls.ts";
import { resolveApoioPrefKvConfig } from "../scripts/lib/apoio-preferencias-store.ts";
import { resolveVotoTemaKvConfig } from "../scripts/lib/voto-tema-channel.ts";

function withEnv(t: { after(fn: () => void): void }, key: string) {
  const before = process.env[key];
  t.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before; });
}

for (const [nome, resolver] of [["resolveApoioPrefKvConfig", resolveApoioPrefKvConfig], ["resolveVotoTemaKvConfig (#18086)", resolveVotoTemaKvConfig]] as const) {
  test(`${nome}: override depois do import; em branco usa o default`, (t) => {
    withEnv(t, "POLL_KV_NAMESPACE_ID");
    delete process.env.POLL_KV_NAMESPACE_ID;
    const padrao = resolver().kvNamespaceId;
    assert.ok(padrao);
    process.env.POLL_KV_NAMESPACE_ID = "";
    assert.equal(resolver().kvNamespaceId, padrao);
    process.env.POLL_KV_NAMESPACE_ID = "outro";
    assert.equal(resolver().kvNamespaceId, "outro");
  });
}

test("fetchTop1ForPeriod: POLL_WORKER_URL depois do import; em branco usa o default", async (t) => {
  withEnv(t, "POLL_WORKER_URL");
  const urls: string[] = [];
  const fetchImpl = async (url: string) => { urls.push(url); return { ok: true, status: 200, json: async () => ({}) }; };
  process.env.POLL_WORKER_URL = "https://outro.example";
  await fetchTop1ForPeriod("2612", fetchImpl);
  process.env.POLL_WORKER_URL = "";
  await fetchTop1ForPeriod("2612", fetchImpl);
  assert.ok(urls[0].startsWith("https://outro.example/"), urls[0]);
  assert.ok(urls[1].startsWith(`${DIARIA_EIA_URL}/`), urls[1]);
});

test("fetchPollStats: POLL_WORKER_URL depois do import; em branco usa o default", async (t) => {
  withEnv(t, "POLL_WORKER_URL");
  const previous = getGlobalDispatcher();
  const agent = new MockAgent();
  agent.disableNetConnect();
  setGlobalDispatcher(agent);
  t.after(async () => { setGlobalDispatcher(previous); await agent.close(); });
  const reply = (origin: string, total: number) =>
    agent.get(origin).intercept({ path: "/stats?edition=261230" }).reply(200, { total }, { headers: { "content-type": "application/json" } });
  reply("https://outro.example", 7);
  reply(DIARIA_EIA_URL, 9);
  process.env.POLL_WORKER_URL = "https://outro.example";
  assert.equal((await fetchPollStats("261230")).total_responses, 7);
  process.env.POLL_WORKER_URL = "";
  assert.equal((await fetchPollStats("261230")).total_responses, 9);
});
