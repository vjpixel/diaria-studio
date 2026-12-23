/**
 * #16381: o setup do OAuth do Google usa o callback local compartilhado
 * (state, só 127.0.0.1, sem ecoar o erro) e só grava o token da conta esperada.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runOAuthSetup } from "../scripts/oauth-setup.ts";
import { openBrowser } from "../scripts/lib/oauth-local-redirect.ts";
import { CREDENTIALS_PATH_TEST_OVERRIDE_ENV } from "../scripts/lib/google-auth.ts";

const EXPECTED = "editor.teste@gmail.com";

describe("oauth-setup (#16381)", () => {
  let dir: string;
  let creds: string;
  let prevEnv: string | undefined;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "oauth-16381-"));
    creds = join(dir, "data", ".credentials.json");
    prevEnv = process.env[CREDENTIALS_PATH_TEST_OVERRIDE_ENV];
    process.env[CREDENTIALS_PATH_TEST_OVERRIDE_ENV] = creds; // o cache local do token fica no tmp
  });
  afterEach(() => {
    if (prevEnv === undefined) delete process.env[CREDENTIALS_PATH_TEST_OVERRIDE_ENV];
    else process.env[CREDENTIALS_PATH_TEST_OVERRIDE_ENV] = prevEnv;
    rmSync(dir, { recursive: true, force: true });
  });

  /** Roda o setup e faz o papel do navegador; `query` recebe o state da URL. */
  async function run(
    opts: { query?: (state: string) => string; email?: string; profileStatus?: number; probe?: (port: number) => Promise<void> } = {},
  ) {
    let authUrl = new URL("http://x.invalid");
    let tokenBody = new URLSearchParams();
    let page = "";
    let browser: Promise<void> = Promise.resolve();
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      if (String(url) === "https://oauth2.googleapis.com/token") {
        tokenBody = init?.body as URLSearchParams;
        return Response.json({ access_token: "at", refresh_token: "rt", expires_in: 3600 });
      }
      assert.equal(String(url), "https://gmail.googleapis.com/gmail/v1/users/me/profile");
      return Response.json({ emailAddress: opts.email ?? EXPECTED }, { status: opts.profileStatus ?? 200 });
    }) as typeof fetch;
    const result = runOAuthSetup({
      clientId: "cid",
      clientSecret: "sec",
      expectedAccount: EXPECTED,
      credentialsPath: creds,
      fetchImpl,
      callback: {
        port: 0,
        log: () => {},
        open: (u) => {
          authUrl = new URL(u);
        },
        onListening: (port) => {
          browser = (async () => {
            await opts.probe?.(port);
            const state = authUrl.searchParams.get("state") ?? "";
            const q = opts.query?.(state) ?? `code=abc&state=${state}`;
            page = await (await fetch(`http://127.0.0.1:${port}/oauth/callback?${q}`)).text();
          })();
        },
      },
    });
    const outcome = await result.then(
      (code) => ({ code, error: "" }),
      (e: Error) => ({ code: null, error: e.message }),
    );
    await browser;
    return { ...outcome, authUrl, tokenBody, page };
  }

  it("grava o token da conta esperada, com state e PKCE; redirect URI inalterado", async () => {
    const r = await run({ email: "editorteste@gmail.com" }); // o Gmail ignora pontos
    assert.equal(r.code, 0, r.error);
    assert.equal(JSON.parse(readFileSync(creds, "utf8")).refresh_token, "rt");
    if (process.platform !== "win32") assert.equal(statSync(creds).mode & 0o777, 0o600); // #16377
    assert.equal(r.authUrl.searchParams.get("redirect_uri"), "http://localhost:8765/oauth/callback");
    assert.ok(r.authUrl.searchParams.get("state"));
    assert.equal(r.authUrl.searchParams.get("code_challenge_method"), "S256");
    const verifier = r.tokenBody.get("code_verifier") ?? "";
    assert.equal(createHash("sha256").update(verifier).digest("base64url"), r.authUrl.searchParams.get("code_challenge"));
  });

  for (const [name, query] of [
    ["sem state", () => "code=abc"],
    ["com state errado", () => "code=abc&state=outro"],
  ] as const) {
    it(`callback ${name} não conclui`, async () => {
      const r = await run({ query });
      assert.match(r.error, /state divergente/);
      assert.equal(existsSync(creds), false);
    });
  }

  it("erro com HTML não é devolvido cru na página", async () => {
    const r = await run({ query: () => `error=${encodeURIComponent("<b>marcado</b>")}` });
    assert.match(r.error, /consentimento negado/);
    assert.doesNotMatch(r.page, /<b>marcado/);
  });

  it("escuta em 127.0.0.1, não em todas as interfaces", async () => {
    const r = await run({
      probe: async (port) => {
        await assert.rejects(fetch(`http://[::1]:${port}/oauth/callback`));
      },
    });
    assert.equal(r.code, 0, r.error);
  });

  it("conta diferente da esperada não grava", async () => {
    const r = await run({ email: "outra.conta@gmail.com" });
    assert.match(r.error, /difere da esperada/);
    assert.equal(existsSync(creds), false);
  });

  it("sem como conferir a conta, não grava", async () => {
    const r = await run({ profileStatus: 403 });
    assert.match(r.error, /getProfile 403/);
    assert.equal(existsSync(creds), false);
  });
});

describe("openBrowser sem navegador (#16381)", () => {
  it("o erro do processo filho não derruba o setup", () => {
    const child = Object.assign(new EventEmitter(), { unref() {} });
    openBrowser("https://x.invalid", (() => child) as unknown as Parameters<typeof openBrowser>[1]);
    assert.doesNotThrow(() => child.emit("error", new Error("ENOENT")));
  });
});
