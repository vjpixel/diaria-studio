/**
 * #18084: a recusa por modo de login do Codex CLI não era reconhecida.
 *
 * Origem da frase: issue #18084, observada com `forced_login_method="chatgpt"`
 * e API key no `auth.json`, Codex CLI 0.159.1 e 0.180.0. Nada aqui chama o CLI.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { classifyCodexFailure, queryCodex, CODEX_GEO_DEFAULTS, type CodexRunResult } from "../scripts/lib/geo-codex-provider.ts";
import { classifyLoginProbe, probeCodexLogin } from "../scripts/lib/codex-login-alarm.ts";
import { classifyCodexRefreshProbe } from "../scripts/lib/preflight-external-locks.ts";

const PHRASE = "ChatGPT login is required, but an API key is currently being used. Logging out.";
const failed = (stderr: string): CodexRunResult => ({ status: 1, stdout: "", stderr });

describe("#18084 recusa do Codex por modo de login", () => {
  it("monitor GEO: a chamada volta como errorKind auth", async () => {
    const r = await queryCodex("pergunta", CODEX_GEO_DEFAULTS, async () => failed(PHRASE));
    assert.equal(r.ok, false);
    assert.equal(!r.ok && r.errorKind, "auth");
  });

  it("reclassificação do erro já gravado também dá auth", () => {
    assert.equal(classifyCodexFailure(`codex: exit 1: ${PHRASE}`), "auth");
  });

  it("alarme de login: a sonda dá refused, mesmo com ruído de rede junto", async () => {
    assert.equal((await probeCodexLogin(async () => failed(PHRASE))).status, "refused");
    assert.equal(classifyLoginProbe(failed(`ERROR network connection reset\n${PHRASE}`)).status, "refused");
  });

  it("preflight: a sonda de refresh marca expired, com exit 1 ou 0", () => {
    for (const status of [1, 0]) {
      const lock = classifyCodexRefreshProbe({ status, stdout: "", stderr: PHRASE }, "teste");
      assert.equal(lock.state, "expired", `exit ${status}`);
      assert.deepEqual(lock.blocks_stages, [1, 3]);
    }
  });
});
