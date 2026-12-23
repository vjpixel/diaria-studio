/**
 * test/google-auth-local-token-cache-16190.test.ts (#16190)
 *
 * `data/.credentials.json` (OAuth do Google) é sincronizado entre máquinas e
 * era reescrito a cada renovação do access token: 8 cópias `.conflictN` entre
 * 02/12 e 22/12/2026, todas iguais ao original exceto `access_token` e
 * `expiry_ms`. Agora o access token vive num cache LOCAL por máquina e o
 * arquivo compartilhado só muda se o Google devolver um refresh token novo.
 *
 * Hermético: arquivos em mkdtemp, `fetch` falso, nenhum token real.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, statSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getAccessToken,
  gFetch,
  checkTokenHealth,
  credentialsFingerprint,
  invalidateGoogleTokenCache,
  tokenCachePath,
  CREDENTIALS_PATH_TEST_OVERRIDE_ENV,
  TOKEN_CACHE_PATH_TEST_OVERRIDE_ENV,
} from "../scripts/google-auth.ts";
import { runOAuthSetup } from "../scripts/oauth-setup.ts";

const HOUR = 3_600_000;
let dir: string;
let credsPath: string;
let cachePath: string;
let realFetch: typeof fetch;
let calls: number;
let nextBody: Record<string, unknown>;
const savedEnv: Record<string, string | undefined> = {};

function writeShared(extra: Record<string, unknown> = {}): string {
  const body = JSON.stringify(
    {
      client_id: "cid",
      client_secret: "csecret",
      refresh_token: "rt-1",
      refresh_obtained_ms: 1_700_000_000_000,
      ...extra,
    },
    null,
    2,
  ) + "\n";
  writeFileSync(credsPath, body, "utf8");
  return body;
}

function writeCache(over: Record<string, unknown> = {}): void {
  writeFileSync(
    cachePath,
    JSON.stringify({
      v: 1,
      fingerprint: credentialsFingerprint({ client_id: "cid", refresh_token: "rt-1" }),
      access_token: "cached-at",
      expiry_ms: Date.now() + HOUR,
      ...over,
    }),
    "utf8",
  );
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "google-auth-cache-16190-"));
  credsPath = join(dir, ".credentials.json");
  cachePath = join(dir, "local-cache", "google-access-token.json");
  mkdirSync(join(dir, "local-cache"));
  for (const k of [CREDENTIALS_PATH_TEST_OVERRIDE_ENV, TOKEN_CACHE_PATH_TEST_OVERRIDE_ENV]) savedEnv[k] = process.env[k];
  process.env[CREDENTIALS_PATH_TEST_OVERRIDE_ENV] = credsPath;
  process.env[TOKEN_CACHE_PATH_TEST_OVERRIDE_ENV] = cachePath;
  realFetch = globalThis.fetch;
  calls = 0;
  // Formato da resposta de renovação (grant_type=refresh_token): fonte oficial,
  // https://developers.google.com/identity/protocols/oauth2/web-server (seção
  // "Refresh an access token"; conferida em 22/12/2026, #15868, #16199). O
  // exemplo oficial traz `access_token`, `expires_in` (segundos), `scope` e
  // `token_type`, sem `refresh_token`. A doc não diz se um refresh token novo
  // pode vir; os testes de rotação abaixo o incluem como caso defensivo do código.
  nextBody = { access_token: "fresh-at", expires_in: 3600, token_type: "Bearer" };
  globalThis.fetch = (async () => {
    calls += 1;
    return new Response(JSON.stringify(nextBody), { status: 200 });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(dir, { recursive: true, force: true });
});

describe("renovar o access token não toca o arquivo compartilhado (#16190)", () => {
  it("REGRESSÃO: depois da renovação o arquivo compartilhado é byte a byte o mesmo", async () => {
    const before = writeShared({ access_token: "old-at", expiry_ms: Date.now() - 1000 });
    const token = await getAccessToken();
    assert.equal(token, "fresh-at");
    assert.equal(calls, 1);
    assert.equal(readFileSync(credsPath, "utf8"), before);
  });

  it("arquivo no formato novo (sem access_token/expiry_ms) também renova sem reescrevê-lo", async () => {
    const before = writeShared();
    assert.equal(await getAccessToken(), "fresh-at");
    assert.equal(readFileSync(credsPath, "utf8"), before);
  });

  it("checkTokenHealth (que renova) também não reescreve o arquivo compartilhado", async () => {
    const before = writeShared();
    const h = await checkTokenHealth();
    assert.equal(h.status, "valid");
    assert.equal(readFileSync(credsPath, "utf8"), before);
  });

  it("forçar refresh depois de um 401 (gFetch) não reescreve o arquivo e troca o cache", async () => {
    const before = writeShared();
    writeCache({ access_token: "rejected-at" });
    let first = true;
    globalThis.fetch = (async (url: string | URL | Request) => {
      if (String(url).includes("oauth2.googleapis.com")) {
        calls += 1;
        return new Response(JSON.stringify({ access_token: "after-401", expires_in: 3600 }), { status: 200 });
      }
      if (first) {
        first = false;
        return new Response("", { status: 401 });
      }
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    const res = await gFetch("https://www.googleapis.com/drive/v3/files");
    assert.equal(res.status, 200);
    assert.equal(calls, 1);
    assert.equal(readFileSync(credsPath, "utf8"), before);
    assert.equal(JSON.parse(readFileSync(cachePath, "utf8")).access_token, "after-401");
  });
});

describe("cache local (#16190)", () => {
  it("segunda chamada usa o cache e não renova de novo", async () => {
    writeShared();
    assert.equal(await getAccessToken(), "fresh-at");
    assert.equal(await getAccessToken(), "fresh-at");
    assert.equal(calls, 1);
  });

  it("cache gravado com permissão 0600 e sem o refresh token dentro", { skip: process.platform === "win32" }, async () => {
    writeShared();
    await getAccessToken();
    assert.equal(statSync(cachePath).mode & 0o777, 0o600);
    assert.ok(!readFileSync(cachePath, "utf8").includes("rt-1"));
  });

  it("cache válido evita qualquer chamada de rede", async () => {
    writeShared();
    writeCache();
    assert.equal(await getAccessToken(), "cached-at");
    assert.equal(calls, 0);
  });

  const stale: Array<[string, () => void]> = [
    ["ausente", () => {}],
    ["corrompido", () => writeFileSync(cachePath, "{nao e json", "utf8")],
    ["JSON de outro tipo", () => writeFileSync(cachePath, "[]", "utf8")],
    ["vencido", () => writeCache({ expiry_ms: Date.now() - 1000 })],
    ["perto de vencer (margem de 90 s)", () => writeCache({ expiry_ms: Date.now() + 30_000 })],
    ["sem access_token", () => writeCache({ access_token: "" })],
    ["de outro refresh token", () => writeCache({ fingerprint: credentialsFingerprint({ client_id: "cid", refresh_token: "rt-OUTRO" }) })],
    ["de outro client", () => writeCache({ fingerprint: credentialsFingerprint({ client_id: "outro", refresh_token: "rt-1" }) })],
    ["de outro escopo", () => writeCache({ fingerprint: credentialsFingerprint({ client_id: "cid", refresh_token: "rt-1", scope: "outro" }) })],
  ];
  for (const [nome, prep] of stale) {
    it(`cache ${nome}: ignora e renova`, async () => {
      writeShared();
      prep();
      assert.equal(await getAccessToken(), "fresh-at");
      assert.equal(calls, 1);
    });
  }

  it("trocar a conta (refresh token novo no arquivo) invalida o cache da anterior", async () => {
    writeShared();
    writeCache();
    writeShared({ refresh_token: "rt-2" });
    assert.equal(await getAccessToken(), "fresh-at");
    assert.equal(calls, 1);
  });

  it("invalidateGoogleTokenCache remove o cache (oauth-setup chama depois de gravar a conta nova)", async () => {
    writeShared();
    writeCache();
    invalidateGoogleTokenCache();
    assert.equal(existsSync(cachePath), false);
    invalidateGoogleTokenCache(); // idempotente
  });

  it("falha ao gravar o cache não derruba a chamada: devolve o token e avisa", async () => {
    writeShared();
    // Um arquivo comum no lugar da pasta do cache: mkdir/rename falham.
    const blocker = join(dir, "blocker");
    writeFileSync(blocker, "x");
    process.env[TOKEN_CACHE_PATH_TEST_OVERRIDE_ENV] = join(blocker, "sub", "cache.json");
    const errs: string[] = [];
    const origErr = console.error;
    console.error = (...a: unknown[]) => void errs.push(a.join(" "));
    try {
      assert.equal(await getAccessToken(), "fresh-at");
    } finally {
      console.error = origErr;
    }
    assert.ok(errs.some((e) => e.includes("cache local do access token não gravado")));
  });

  it("sem o override do cache, o teste que só seta o arquivo de credenciais fica hermético (cache ao lado dele)", () => {
    delete process.env[TOKEN_CACHE_PATH_TEST_OVERRIDE_ENV];
    assert.equal(tokenCachePath(), `${credsPath}.token-cache.json`);
  });
});

describe("compatibilidade com o formato antigo e com código velho (#16190)", () => {
  it("arquivo antigo com access token ainda válido: usa, sem rede e sem reescrever", async () => {
    const before = writeShared({ access_token: "legacy-at", expiry_ms: Date.now() + HOUR });
    assert.equal(await getAccessToken(), "legacy-at");
    assert.equal(calls, 0);
    assert.equal(readFileSync(credsPath, "utf8"), before);
  });

  it("arquivo antigo com access token vencido: renova", async () => {
    writeShared({ access_token: "legacy-at", expiry_ms: Date.now() - 1000 });
    assert.equal(await getAccessToken(), "fresh-at");
    assert.equal(calls, 1);
  });

  it("refresh token NOVO devolvido pelo Google vai para o arquivo compartilhado; campos antigos ficam intocados", async () => {
    // Código velho em outra máquina lê access_token/expiry_ms: sem eles
    // compararia `Date.now() > undefined - 90000` (false) e devolveria
    // `undefined`. Por isso o refresh nunca os remove.
    writeShared({ access_token: "legacy-at", expiry_ms: 1234 });
    nextBody = { access_token: "fresh-at", expires_in: 3600, refresh_token: "rt-ROTACIONADO" };
    assert.equal(await getAccessToken(), "fresh-at");
    const shared = JSON.parse(readFileSync(credsPath, "utf8"));
    assert.equal(shared.refresh_token, "rt-ROTACIONADO");
    assert.equal(shared.access_token, "legacy-at");
    assert.equal(shared.expiry_ms, 1234);
    assert.equal(shared.client_id, "cid");
    assert.ok(shared.refresh_obtained_ms > 1_700_000_000_000);
    // O cache já vale para o refresh token novo: a próxima chamada não renova.
    assert.equal(await getAccessToken(), "fresh-at");
    assert.equal(calls, 1);
  });

  it("releitura do arquivo falha: grava o refresh token novo a partir das creds em memória", async () => {
    // Arquivo some entre a leitura inicial e a releitura (sync substituindo).
    writeShared();
    nextBody = { access_token: "fresh-at", expires_in: 3600, refresh_token: "rt-NOVO" };
    let n = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      rmSync(credsPath, { force: true }); // a releitura vai lançar
      n += 1;
      return new Response(JSON.stringify(nextBody), { status: 200 });
    }) as typeof fetch;
    assert.equal(await getAccessToken(), "fresh-at");
    assert.equal(n, 1);
    const shared = JSON.parse(readFileSync(credsPath, "utf8"));
    assert.equal(shared.refresh_token, "rt-NOVO");
    assert.equal(shared.client_id, "cid");
    assert.equal(shared.client_secret, "csecret");
  });

  it("gravação do refresh token falha: avisa sem imprimir valor, devolve o access token e o cache segue valendo", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
    const sub = join(dir, "sub");
    mkdirSync(sub);
    const subCreds = join(sub, ".credentials.json");
    process.env[CREDENTIALS_PATH_TEST_OVERRIDE_ENV] = subCreds;
    writeFileSync(subCreds, JSON.stringify({ client_id: "cid", client_secret: "csecret", refresh_token: "rt-1" }) + "\n");
    const original = readFileSync(subCreds, "utf8");
    nextBody = { access_token: "fresh-at", expires_in: 3600, refresh_token: "rt-SEGREDO-NOVO" };
    // Diretório somente leitura: o temp do saveCredentials não pode ser criado.
    chmodSync(sub, 0o500);
    const errs: string[] = [];
    const origErr = console.error;
    console.error = (...a: unknown[]) => void errs.push(a.join(" "));
    try {
      assert.equal(await getAccessToken(), "fresh-at");
    } finally {
      console.error = origErr;
      chmodSync(sub, 0o700);
    }
    assert.ok(errs.some((e) => e.includes("refresh token novo não gravado")));
    assert.ok(!errs.join("\n").includes("rt-SEGREDO-NOVO"), "o aviso não pode conter o valor");
    assert.equal(readFileSync(subCreds, "utf8"), original);
    // Cache com a impressão do arquivo que ficou (refresh token antigo): vale.
    assert.equal(await getAccessToken(), "fresh-at");
    assert.equal(calls, 1);
  });

  it("arquivo trocado no meio (outra conta): não grava no compartilhado nem no cache; devolve o access token", async () => {
    writeShared();
    nextBody = { access_token: "fresh-at", expires_in: 3600, refresh_token: "rt-DA-CONTA-ANTIGA" };
    let outraConta = "";
    globalThis.fetch = (async () => {
      calls += 1;
      // oauth-setup roda durante a renovação, com outra conta.
      outraConta = JSON.stringify({ client_id: "cid", client_secret: "csecret", refresh_token: "rt-CONTA-B", access_token: "b-at", expiry_ms: 1 }, null, 2) + "\n";
      writeFileSync(credsPath, outraConta);
      return new Response(JSON.stringify(nextBody), { status: 200 });
    }) as typeof fetch;
    const errs: string[] = [];
    const origErr = console.error;
    console.error = (...a: unknown[]) => void errs.push(a.join(" "));
    try {
      assert.equal(await getAccessToken(), "fresh-at");
    } finally {
      console.error = origErr;
    }
    assert.equal(readFileSync(credsPath, "utf8"), outraConta);
    assert.equal(existsSync(cachePath), false);
    assert.ok(errs.some((e) => e.includes("conta trocada")));
  });

  it("arquivo trocado no meio com client_id diferente: mesma proteção", async () => {
    writeShared();
    nextBody = { access_token: "fresh-at", expires_in: 3600, refresh_token: "rt-NOVO" };
    let conteudo = "";
    globalThis.fetch = (async () => {
      conteudo = JSON.stringify({ client_id: "outro-client", client_secret: "x", refresh_token: "rt-1" }) + "\n";
      writeFileSync(credsPath, conteudo);
      return new Response(JSON.stringify(nextBody), { status: 200 });
    }) as typeof fetch;
    const origErr = console.error;
    console.error = () => {};
    try {
      assert.equal(await getAccessToken(), "fresh-at");
    } finally {
      console.error = origErr;
    }
    assert.equal(readFileSync(credsPath, "utf8"), conteudo);
    assert.equal(existsSync(cachePath), false);
  });

  it("refresh token igual ao atual: arquivo compartilhado não é reescrito", async () => {
    const before = writeShared();
    nextBody = { access_token: "fresh-at", expires_in: 3600, refresh_token: "rt-1" };
    await getAccessToken();
    assert.equal(readFileSync(credsPath, "utf8"), before);
  });

  /** Roda o setup real com Google falso; o "navegador" usa o fetch de verdade. */
  async function setup(account: string): Promise<number> {
    let state = "";
    let browser: Promise<unknown> = Promise.resolve();
    const result = runOAuthSetup({
      clientId: "cid",
      clientSecret: "csecret",
      expectedAccount: "editor.teste@gmail.com",
      credentialsPath: credsPath,
      fetchImpl: (async (url: string | URL) =>
        String(url).includes("oauth2.googleapis.com")
          ? Response.json({ access_token: "novo-at", refresh_token: "rt-2", expires_in: 3600 })
          : Response.json({ emailAddress: account })) as typeof fetch,
      callback: {
        port: 0,
        log: () => {},
        open: (u) => {
          state = new URL(u).searchParams.get("state") ?? "";
        },
        onListening: (port) => {
          browser = realFetch(`http://127.0.0.1:${port}/oauth/callback?code=abc&state=${state}`).then((r) => r.text());
        },
      },
    });
    try {
      return await result;
    } finally {
      await browser;
    }
  }

  it("oauth-setup grava a conta nova e invalida o cache local", async () => {
    writeShared();
    writeCache();
    assert.equal(await setup("editor.teste@gmail.com"), 0);
    assert.equal(JSON.parse(readFileSync(credsPath, "utf8")).refresh_token, "rt-2");
    assert.equal(existsSync(cachePath), false);
  });

  it("oauth-setup com conta que não confere não grava nem invalida o cache", async () => {
    const before = writeShared();
    writeCache();
    await assert.rejects(setup("outra.conta@gmail.com"), /difere da esperada/);
    assert.equal(readFileSync(credsPath, "utf8"), before);
    assert.equal(existsSync(cachePath), true);
  });
});
