/**
 * #16996: o `Location` do redirect de URL limpa nunca sai da própria origem.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { redirectToCleanUrl } from "../scripts/lib/shared/identity-cookie.ts";
import retrospectivaWorker from "../workers/retrospectiva/src/index.ts";

const ORIGIN = "https://retrospectiva.diar.ia.br";
const TOKEN = "a".repeat(32);
const PATHS = ["//host.example/x", "/\\host.example/x", "\\\\host.example/x", "///host.example/x", "/.//host.example/x"];

function assertSameOrigin(res: Response, label: string): void {
  assert.equal(res.status, 303, label);
  const location = res.headers.get("Location")!;
  assert.equal(new URL(location, `${ORIGIN}/`).origin, ORIGIN, `${label}: Location ${location}`);
}

describe("#16996: Location do redirect de URL limpa fica na mesma origem", () => {
  it("redirectToCleanUrl colapsa as barras iniciais e mantém o resto", () => {
    for (const path of PATHS) {
      const res = redirectToCleanUrl(new URL(`${ORIGIN}${path}?t=abc&utm_source=e`), ["t"], null);
      assertSameOrigin(res, path);
      assert.equal(res.headers.get("Location"), "/host.example/x?utm_source=e", path);
    }
  });

  it("worker da retrospectiva: HEAD e GET com credencial", async () => {
    // Token que resolve no KV, para o GET chegar no 303.
    const env = {
      ARTICLES: { get: async () => null },
      ALLOWLIST: { get: async (key: string) => (key.includes(TOKEN) ? "leitora@example.com" : null) },
    } as unknown as Parameters<typeof retrospectivaWorker.fetch>[1];
    const original = { log: console.log, warn: console.warn, error: console.error };
    console.log = console.warn = console.error = () => {};
    try {
      for (const method of ["HEAD", "GET"]) {
        for (const path of ["//host.example/x", "/\\host.example/x"]) {
          const res = await retrospectivaWorker.fetch(new Request(`${ORIGIN}${path}?t=${TOKEN}`, { method }), env);
          assertSameOrigin(res, `${method} ${path}`);
        }
      }
    } finally {
      Object.assign(console, original);
    }
  });
});
