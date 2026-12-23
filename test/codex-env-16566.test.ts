/**
 * test/codex-env-16566.test.ts (#16566, regressão #633)
 *
 * O Codex só recebe as variáveis permitidas: uma credencial de outro serviço,
 * que nenhuma lista de exclusão conhece, não chega ao processo filho.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import type { spawnSync } from "node:child_process";
import { sanitizedCodexEnv } from "../scripts/lib/codex-env.js";
// @ts-expect-error — módulo .js sem tipos (mesmo padrão de codex-image-9088.test.ts)
import { sanitizedEnv } from "../scripts/codex-image.js";
import { runCodexLoginStatus, runCodexRefreshProbe } from "../scripts/lib/preflight-external-locks.ts";

const FICTICIA = "SERVICO_FICTICIO_16566_API_KEY";

/** O que o login e a execução precisam, com a grafia do Windows. */
const NECESSARIAS = {
  Path: "p",
  PATHEXT: "x",
  ComSpec: "c",
  SystemRoot: "r",
  USERPROFILE: "u",
  APPDATA: "a",
  LOCALAPPDATA: "l",
  HOME: "h",
  CODEX_HOME: "k",
  HTTPS_PROXY: "y",
};
const RECUSADAS = {
  [FICTICIA]: "nao-pode-vazar",
  KIT_API_KEY: "nao-pode-vazar",
  CLOUDFLARE_API_TOKEN: "nao-pode-vazar",
  OPENAI_API_KEY: "nao-pode-vazar",
  CODEX_API_KEY: "nao-pode-vazar",
  OPENAI_BASE_URL: "nao-pode-vazar",
};

describe("#16566 — ambiente do Codex é lista de permissão", () => {
  it("imagem e carrossel (sanitizedEnv): só as permitidas passam", () => {
    assert.deepEqual(sanitizedEnv({ ...NECESSARIAS, ...RECUSADAS }), NECESSARIAS);
    assert.deepEqual(sanitizedCodexEnv({ ...NECESSARIAS, ...RECUSADAS }), NECESSARIAS);
  });

  describe("sondas do preflight", () => {
    let saved: string | undefined;
    beforeEach(() => {
      saved = process.env[FICTICIA];
      process.env[FICTICIA] = "nao-pode-vazar";
    });
    afterEach(() => {
      if (saved === undefined) delete process.env[FICTICIA];
      else process.env[FICTICIA] = saved;
    });

    for (const [nome, run] of [
      ["login status", runCodexLoginStatus],
      ["refresh", runCodexRefreshProbe],
    ] as const) {
      it(nome, () => {
        let env: NodeJS.ProcessEnv | undefined;
        run(((_c: string, _a: string[], o: { env: NodeJS.ProcessEnv }) => {
          env = o.env;
          return { status: 0, stdout: "", stderr: "" };
        }) as unknown as typeof spawnSync);
        assert.ok(env);
        assert.equal(env[FICTICIA], undefined);
      });
    }
  });
});
