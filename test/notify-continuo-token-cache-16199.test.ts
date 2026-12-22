/**
 * test/notify-continuo-token-cache-16199.test.ts (#16199)
 *
 * Desde a #16195 o `google-auth.ts` guarda o access token num cache LOCAL
 * (`~/.cache/diaria/google-access-token.json`) e não regrava `access_token`/
 * `expiry_ms` em `data/.credentials.json`. O hook `notify-continuo-askuserquestion.mjs`
 * lia só o arquivo compartilhado, então renovava o token a cada aviso (até 4 s
 * a mais num orçamento de 10 s). Agora lê o cache local primeiro, com a mesma
 * validação do `google-auth.ts`, duplicada no hook (self-contained).
 *
 * Hermético: credenciais falsas, arquivos em mkdtemp, `fetch` falso.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error -- hook .mjs sem .d.mts (TS7016), mesmo padrão de outros testes de hook.
import { ensureAccessToken, credentialsFingerprintInline, tokenCachePathInline, readLocalTokenCache } from "../.claude/hooks/notify-continuo-askuserquestion.mjs";
import {
  credentialsFingerprint,
  tokenCachePath,
  getAccessToken,
  CREDENTIALS_PATH_TEST_OVERRIDE_ENV,
  TOKEN_CACHE_PATH_TEST_OVERRIDE_ENV,
} from "../scripts/lib/google-auth.ts";

const HOUR = 3_600_000;
const ENVS = [CREDENTIALS_PATH_TEST_OVERRIDE_ENV, TOKEN_CACHE_PATH_TEST_OVERRIDE_ENV, "XDG_CACHE_HOME"];
const saved: Record<string, string | undefined> = {};
let dir: string;
let cachePath: string;

const CREDS = { client_id: "cid", client_secret: "csecret", refresh_token: "rt-1" };

function writeCache(over: Record<string, unknown> = {}, creds: Record<string, unknown> = CREDS): void {
  writeFileSync(
    cachePath,
    JSON.stringify({
      v: 1,
      fingerprint: credentialsFingerprint(creds as never),
      access_token: "cached-at",
      expiry_ms: Date.now() + HOUR,
      ...over,
    }),
  );
}

function noFetch(): typeof fetch {
  return (async () => {
    throw new Error("fetch não deveria ser chamado");
  }) as unknown as typeof fetch;
}

beforeEach(() => {
  for (const k of ENVS) saved[k] = process.env[k];
  dir = mkdtempSync(join(tmpdir(), "notify-token-cache-16199-"));
  cachePath = join(dir, "google-access-token.json");
  process.env[TOKEN_CACHE_PATH_TEST_OVERRIDE_ENV] = cachePath;
});

afterEach(() => {
  for (const k of ENVS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(dir, { recursive: true, force: true });
});

describe("paridade hook x google-auth.ts (#16199)", () => {
  const casos = [
    { client_id: "cid", refresh_token: "rt-1" },
    { client_id: "cid", refresh_token: "rt-1", scope: "https://www.googleapis.com/auth/gmail.send" },
    { client_id: "outro", refresh_token: "rt-2", scope: "" },
  ];
  for (const c of casos) {
    it(`impressão digital igual para ${JSON.stringify(c)}`, () => {
      assert.equal(credentialsFingerprintInline(c), credentialsFingerprint(c as never));
    });
  }

  it("caminho do cache igual em cada ordem de override", () => {
    // 1) override direto do cache
    assert.equal(tokenCachePathInline(), tokenCachePath());
    // 2) override só do arquivo de credenciais: cache ao lado dele
    delete process.env[TOKEN_CACHE_PATH_TEST_OVERRIDE_ENV];
    process.env[CREDENTIALS_PATH_TEST_OVERRIDE_ENV] = join(dir, ".credentials.json");
    assert.equal(tokenCachePathInline(), tokenCachePath());
    // 3) XDG_CACHE_HOME
    delete process.env[CREDENTIALS_PATH_TEST_OVERRIDE_ENV];
    process.env.XDG_CACHE_HOME = join(dir, "xdg");
    assert.equal(tokenCachePathInline(), tokenCachePath());
    assert.equal(tokenCachePathInline(), join(dir, "xdg", "diaria", "google-access-token.json"));
    // 4) padrão ~/.cache
    delete process.env.XDG_CACHE_HOME;
    assert.equal(tokenCachePathInline(), tokenCachePath());
  });

  it("o hook lê o cache que o google-auth.ts gravou (renovação real, fetch falso)", async () => {
    const credsPath = join(dir, ".credentials.json");
    process.env[CREDENTIALS_PATH_TEST_OVERRIDE_ENV] = credsPath;
    writeFileSync(credsPath, JSON.stringify(CREDS));
    const realFetch = globalThis.fetch;
    // Formato da resposta: ver test/google-auth-local-token-cache-16190.test.ts.
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ access_token: "fake-at-from-auth", expires_in: 3920, token_type: "Bearer" }), {
        status: 200,
      })) as typeof fetch;
    try {
      assert.equal(await getAccessToken(), "fake-at-from-auth");
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.equal(await ensureAccessToken({ ...CREDS }, noFetch(), Date.now()), "fake-at-from-auth");
  });
});

describe("ensureAccessToken lê o cache local antes de renovar (#16199)", () => {
  it("REGRESSÃO: cache válido e creds sem access_token/expiry_ms → usa o cache, sem fetch", async () => {
    writeCache();
    assert.equal(await ensureAccessToken({ ...CREDS }, noFetch()), "cached-at");
  });

  it("cache tem prioridade sobre o token legado", async () => {
    writeCache();
    const creds = { ...CREDS, access_token: "legacy-at", expiry_ms: Date.now() + HOUR };
    assert.equal(await ensureAccessToken(creds, noFetch()), "cached-at");
  });

  it("cache inválido, token legado válido → usa o legado, sem fetch", async () => {
    writeCache({ expiry_ms: Date.now() - 1000 });
    const creds = { ...CREDS, access_token: "legacy-at", expiry_ms: Date.now() + HOUR };
    assert.equal(await ensureAccessToken(creds, noFetch()), "legacy-at");
  });

  it("sem cache nem legado → renova", async () => {
    let calls = 0;
    const token = await ensureAccessToken({ ...CREDS }, (async () => {
      calls += 1;
      return { ok: true, json: async () => ({ access_token: "renovado" }) };
    }) as unknown as typeof fetch);
    assert.equal(token, "renovado");
    assert.equal(calls, 1);
  });

  const invalidos: Array<[string, () => void]> = [
    ["ausente", () => {}],
    ["corrompido", () => writeFileSync(cachePath, "{nao e json")],
    ["JSON de outro tipo", () => writeFileSync(cachePath, "[]")],
    ["versão 2", () => writeCache({ v: 2 })],
    ["vencido", () => writeCache({ expiry_ms: Date.now() - 1000 })],
    ["dentro da margem de 90 s", () => writeCache({ expiry_ms: Date.now() + 30_000 })],
    ["sem access_token", () => writeCache({ access_token: "" })],
    ["expiry_ms não numérico", () => writeCache({ expiry_ms: "amanhã" })],
    ["de outro refresh token", () => writeCache({}, { ...CREDS, refresh_token: "rt-OUTRO" })],
    ["de outro client", () => writeCache({}, { ...CREDS, client_id: "outro" })],
    ["de outro escopo", () => writeCache({}, { ...CREDS, scope: "outro" })],
  ];
  for (const [nome, prep] of invalidos) {
    it(`cache ${nome}: ignora e renova`, async () => {
      prep();
      assert.equal(readLocalTokenCache({ ...CREDS }), null);
      const token = await ensureAccessToken({ ...CREDS }, (async () => ({
        ok: true,
        json: async () => ({ access_token: "renovado" }),
      })) as unknown as typeof fetch);
      assert.equal(token, "renovado");
    });
  }

  it("fora da margem: cache a 100 s de vencer ainda vale", async () => {
    writeCache({ expiry_ms: Date.now() + 100_000 });
    assert.equal(await ensureAccessToken({ ...CREDS }, noFetch()), "cached-at");
  });

  it("diretório do cache inexistente: fail-soft, renova", async () => {
    process.env[TOKEN_CACHE_PATH_TEST_OVERRIDE_ENV] = join(dir, "nao", "existe", "c.json");
    mkdirSync(dir, { recursive: true });
    assert.equal(readLocalTokenCache({ ...CREDS }), null);
  });
});
