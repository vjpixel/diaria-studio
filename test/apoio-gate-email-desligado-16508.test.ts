/** #16508: o `?email=` dos gates de apoio fica desligado no deploy de produção. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { acceptsEmailParam } from "../workers/retrospectiva/src/index.ts";

describe("#16508 — ?email= desligado", () => {
  it("o wrangler.toml publica a var como \"false\", e o Worker a lê como desligado", () => {
    const toml = readFileSync(resolve(import.meta.dirname, "../workers/retrospectiva/wrangler.toml"), "utf8");
    // A var ausente vale como ligada (`parseAcceptEmailFlag`), então ela precisa estar aqui.
    const valores = [...toml.matchAll(/^APOIO_GATE_ACCEPT_EMAIL\s*=\s*"([^"]*)"/gm)].map((m) => m[1]);
    assert.deepEqual(valores, ["false"]);
    assert.equal(acceptsEmailParam({ APOIO_GATE_ACCEPT_EMAIL: valores[0] }), false);
  });
});
