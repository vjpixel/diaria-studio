/** #18111: gravação no KV em que o wrangler nem rodou diz a causa. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { wranglerPutFailureMessage } from "../scripts/lib/poll-kv.ts";

describe("wranglerPutFailureMessage (#18111)", () => {
  it("r.error entra na mensagem quando não há stderr nem stdout", () => {
    const msg = wranglerPutFailureMessage({ status: null, stdout: null, stderr: null, error: new Error("spawnSync /bin/sh ENOENT") });
    assert.match(msg, /exit null/);
    assert.match(msg, /spawnSync \/bin\/sh ENOENT/);
  });

  it("sem error, segue com o detalhe do wrangler", () => {
    const msg = wranglerPutFailureMessage({ status: 1, stderr: "X [ERROR] 401: Unauthorized" });
    assert.match(msg, /exit 1\):\n.*401: Unauthorized/);
  });
});
