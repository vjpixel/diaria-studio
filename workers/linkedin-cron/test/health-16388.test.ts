/**
 * #16388: `/health` anônimo não expõe a fila nem lê o KV.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import cron, { type Env as CronEnv } from "../src/index.ts";

describe("linkedin-cron /health (#16388)", () => {
  const env = () => {
    let lists = 0;
    const e = {
      DIARIA_TOKEN: "secret-token",
      LINKEDIN_QUEUE: { list: async () => { lists++; return { keys: [], list_complete: true }; }, get: async () => null },
    } as unknown as CronEnv;
    return { e, lists: () => lists };
  };

  for (const [nome, headers] of [["anônimo", {}], ["token errado", { "X-Diaria-Token": "outro" }]] as const) {
    it(`${nome}: 200 só com status e hora, sem tocar o KV`, async () => {
      const { e, lists } = env();
      const res = await cron.fetch(new Request("https://w.test/health", { headers }), e);
      assert.equal(res.status, 200);
      assert.deepEqual(Object.keys((await res.json()) as object).sort(), ["server_time", "status"]);
      assert.equal(lists(), 0);
    });
  }

  it("com o header do projeto: traz a fila", async () => {
    const { e } = env();
    const res = await cron.fetch(new Request("https://w.test/health", { headers: { "X-Diaria-Token": "secret-token" } }), e);
    assert.equal(((await res.json()) as { queue_size: number }).queue_size, 0);
  });
});
