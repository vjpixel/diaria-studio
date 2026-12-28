/**
 * retrospectiva-worker-secret-sync.test.ts (#8046)
 *
 * Testa o sync do secret `KIT_API_KEY` do Worker `workers/retrospectiva`.
 *
 * HARD CONSTRAINT: NUNCA chama a API Cloudflare real nem o CLI `wrangler`.
 * Toda comunicação é mockada via o parâmetro `fetchFn` (mesmo padrão de
 * `test/check-cloudflare-token.test.ts`).
 *
 * Regressão do bug em si (#8046): o secret deployado ficando desatualizado
 * em relação ao `.env`/Doppler não tem teste possível SEM acesso à conta
 * Cloudflare real (o próprio incidente foi um estado externo divergindo do
 * repo) — o teste de regressão aqui cobre o MECANISMO que passa a existir
 * para corrigir isso (o script grava o valor do `.env` no Worker via PUT
 * idempotente), não o incidente histórico específico.
 */

import { describe, it, type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  RETROSPECTIVA_WORKER_SCRIPT_NAME,
  RETROSPECTIVA_WORKER_SECRET_NAME,
  syncRetrospectivaWorkerSecret,
  verifyRetrospectivaWorkerSecret,
} from "../scripts/lib/retrospectiva-worker-secret-sync.ts";
import { main, maskSecretPreview, type SyncSecretDeps } from "../scripts/sync-retrospectiva-worker-secret.ts";

type FetchFn = typeof fetch;

// Formato dos corpos da Cloudflare (`result`: `{ name, type }`; `errors`: `{ code, message }`),
// com só os campos que a lib lê. Fontes (list e put de Workers Scripts → Secrets):
// https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/secrets/methods/list/
// https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/secrets/methods/update/
function mockFetch(
  status: number,
  body: unknown,
  opts?: { captureRequest?: (url: string, init?: RequestInit) => void },
): FetchFn {
  return (async (url: string, init?: RequestInit) => {
    opts?.captureRequest?.(url, init);
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: status === 200 ? "OK" : "Error",
      json: async () => body,
      text: async () => JSON.stringify(body),
    } as Response;
  }) as FetchFn;
}

function throwingFetch(message: string): FetchFn {
  return (async () => {
    throw new Error(message);
  }) as FetchFn;
}

describe("syncRetrospectivaWorkerSecret (#8046)", () => {
  it("A) secretValue ausente → missing_secret_value, nunca chama fetch", async () => {
    let called = false;
    const fetchFn = mockFetch(200, {}, { captureRequest: () => (called = true) });
    const result = await syncRetrospectivaWorkerSecret(
      { secretValue: "", accountId: "acc", token: "tok" },
      fetchFn,
    );
    assert.equal(result.status, "missing_secret_value");
    assert.equal(called, false);
  });

  it("B) credenciais ausentes → missing_credentials, nunca chama fetch", async () => {
    let called = false;
    const fetchFn = mockFetch(200, {}, { captureRequest: () => (called = true) });
    const result = await syncRetrospectivaWorkerSecret(
      { secretValue: "kit_abc123", accountId: "", token: "" },
      fetchFn,
    );
    assert.equal(result.status, "missing_credentials");
    assert.equal(called, false);
  });

  it("C) PUT 200 → synced, envia name/text/type corretos, nunca vaza o valor na mensagem", async () => {
    let capturedUrl = "";
    let capturedBody: Record<string, unknown> = {};
    const fetchFn = mockFetch(200, { success: true }, {
      captureRequest: (url, init) => {
        capturedUrl = url;
        capturedBody = JSON.parse(String(init?.body ?? "{}"));
      },
    });
    const result = await syncRetrospectivaWorkerSecret(
      { secretValue: "kit_super_secret_value", accountId: "my-account", token: "my-token" },
      fetchFn,
    );
    assert.equal(result.status, "synced");
    assert.match(capturedUrl, /\/accounts\/my-account\/workers\/scripts\/retrospectiva\/secrets$/);
    assert.deepEqual(capturedBody, {
      name: RETROSPECTIVA_WORKER_SECRET_NAME,
      text: "kit_super_secret_value",
      type: "secret_text",
    });
    assert.equal(result.message.includes("kit_super_secret_value"), false);
  });

  it("D) PUT retorna 401 → api_error, carrega corpo cru pra diagnóstico", async () => {
    const fetchFn = mockFetch(401, { errors: [{ message: "Authentication error" }] });
    const result = await syncRetrospectivaWorkerSecret(
      { secretValue: "kit_abc", accountId: "acc", token: "bad-token" },
      fetchFn,
    );
    assert.equal(result.status, "api_error");
    assert.match(result.apiError ?? "", /Authentication error/);
  });

  it("E) fetch lança (rede fora do ar) → api_error, nunca propaga a exceção", async () => {
    const fetchFn = throwingFetch("ECONNRESET");
    const result = await syncRetrospectivaWorkerSecret(
      { secretValue: "kit_abc", accountId: "acc", token: "tok" },
      fetchFn,
    );
    assert.equal(result.status, "api_error");
    assert.match(result.message, /ECONNRESET/);
  });

  it("F) usa scriptName/secretName customizados quando passados", async () => {
    let capturedUrl = "";
    let capturedBody: Record<string, unknown> = {};
    const fetchFn = mockFetch(200, { success: true }, {
      captureRequest: (url, init) => {
        capturedUrl = url;
        capturedBody = JSON.parse(String(init?.body ?? "{}"));
      },
    });
    await syncRetrospectivaWorkerSecret(
      { secretValue: "v", accountId: "acc", token: "tok", scriptName: "outro-worker", secretName: "OUTRO_SECRET" },
      fetchFn,
    );
    assert.match(capturedUrl, /\/workers\/scripts\/outro-worker\/secrets$/);
    assert.equal(capturedBody.name, "OUTRO_SECRET");
  });
});

describe("verifyRetrospectivaWorkerSecret (#8046)", () => {
  it("A) credenciais ausentes → missing_credentials", async () => {
    const result = await verifyRetrospectivaWorkerSecret({ accountId: "", token: "" }, mockFetch(200, {}));
    assert.equal(result.status, "missing_credentials");
  });

  it("B) secret name presente na lista → present, expõe secretNames mas nunca valores", async () => {
    const fetchFn = mockFetch(200, { result: [{ name: "KIT_API_KEY" }, { name: "OTHER" }] });
    const result = await verifyRetrospectivaWorkerSecret({ accountId: "acc", token: "tok" }, fetchFn);
    assert.equal(result.status, "present");
    assert.deepEqual(result.secretNames, ["KIT_API_KEY", "OTHER"]);
  });

  it("C) secret name ausente da lista → absent", async () => {
    const fetchFn = mockFetch(200, { result: [{ name: "OTHER" }] });
    const result = await verifyRetrospectivaWorkerSecret({ accountId: "acc", token: "tok" }, fetchFn);
    assert.equal(result.status, "absent");
  });

  it("D) API retorna erro → api_error", async () => {
    const fetchFn = mockFetch(500, { errors: [{ message: "Internal error" }] });
    const result = await verifyRetrospectivaWorkerSecret({ accountId: "acc", token: "tok" }, fetchFn);
    assert.equal(result.status, "api_error");
  });

  it("E) fetch lança → api_error, nunca propaga", async () => {
    const fetchFn = throwingFetch("timeout");
    const result = await verifyRetrospectivaWorkerSecret({ accountId: "acc", token: "tok" }, fetchFn);
    assert.equal(result.status, "api_error");
    assert.match(result.message, /timeout/);
  });

  it("F) resposta com result malformado (não array) → trata como lista vazia, absent", async () => {
    const fetchFn = mockFetch(200, { result: null });
    const result = await verifyRetrospectivaWorkerSecret({ accountId: "acc", token: "tok" }, fetchFn);
    assert.equal(result.status, "absent");
    assert.deepEqual(result.secretNames, []);
  });
});

describe("maskSecretPreview (#8046)", () => {
  it("A) valor vazio → '(vazio)'", () => {
    assert.equal(maskSecretPreview(""), "(vazio)");
  });

  it("B) valor curto (<=8 chars) → mascarado totalmente, nunca ecoa o valor", () => {
    const masked = maskSecretPreview("short1");
    assert.equal(masked, "***");
  });

  it("C) valor longo → só os 8 primeiros chars + reticências, nunca o valor completo", () => {
    const masked = maskSecretPreview("kit_1234567890abcdef");
    assert.equal(masked, "kit_1234...");
    assert.equal(masked.includes("567890abcdef"), false);
  });
});

describe("constantes exportadas (#8046)", () => {
  it("nome do Worker/secret batem com o que workers/retrospectiva/README.md documenta", () => {
    assert.equal(RETROSPECTIVA_WORKER_SCRIPT_NAME, "retrospectiva");
    assert.equal(RETROSPECTIVA_WORKER_SECRET_NAME, "KIT_API_KEY");
  });
});

describe("CLI --secret (#16508)", () => {
  const BREVO_KEY = "qzv7brv1-diaria-fixture";
  const CLARICE_KEY = "wkj3clr9-clarice-fixture";
  const KIT_KEY = "kit_fixture_1234567890";
  const SENDER = "jxq5sndr@example.com";
  const CF = { CLOUDFLARE_ACCOUNT_ID: "acc", CLOUDFLARE_WORKERS_TOKEN: "cf-token-fixture" };
  const ENV = { ...CF, KIT_API_KEY: KIT_KEY, BREVO_DIARIA_API_KEY: BREVO_KEY, BREVO_CLARICE_API_KEY: CLARICE_KEY };

  async function run(t: TestContext, argv: string[], opts: { deps?: SyncSecretDeps; status?: number; body?: unknown } = {}) {
    const lines: string[] = [];
    for (const m of ["log", "warn", "error"] as const) {
      t.mock.method(console, m, (...args: unknown[]) => lines.push(args.join(" ")));
    }
    const calls: { method: string; body: Record<string, unknown> | null }[] = [];
    const fetchFn = mockFetch(opts.status ?? 200, opts.body ?? { result: [] }, {
      captureRequest: (_url, init) =>
        calls.push({ method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null }),
    });
    const code = await main(argv, {
      env: ENV,
      readPlatformConfig: () => ({ onboarding: { sender_email: SENDER } }),
      fetchFn,
      ...opts.deps,
    });
    return { code, calls, out: lines.join("\n") };
  }

  function assertNoValue(out: string) {
    for (const v of [BREVO_KEY.slice(0, 8), CLARICE_KEY.slice(0, 8), KIT_KEY, SENDER.slice(0, 8), CF.CLOUDFLARE_WORKERS_TOKEN]) {
      assert.equal(out.includes(v), false, `saída contém ${v}`);
    }
  }

  for (const [argv, name, text] of [
    [["--push"], "KIT_API_KEY", KIT_KEY],
    [["--secret", "KIT_API_KEY", "--push"], "KIT_API_KEY", KIT_KEY],
    [["--secret", "BREVO_API_KEY", "--push"], "BREVO_API_KEY", BREVO_KEY],
    [["--secret=BREVO_SENDER_EMAIL", "--push"], "BREVO_SENDER_EMAIL", SENDER],
  ] as const) {
    it(`${argv.join(" ")} grava ${name} com a origem certa`, async (t) => {
      const r = await run(t, [...argv]);
      assert.equal(r.code, 0);
      assert.deepEqual(r.calls, [{ method: "PUT", body: { name, text, type: "secret_text" } }]);
      if (name !== "KIT_API_KEY") assertNoValue(r.out);
      else assert.equal(r.out.includes(KIT_KEY), false);
    });
  }

  it("origem vazia recusa o --push sem rede, mesmo com a key da Clarice presente", async (t) => {
    const env = { ...CF, BREVO_CLARICE_API_KEY: CLARICE_KEY, BREVO_API_KEY: CLARICE_KEY };
    const r = await run(t, ["--secret", "BREVO_API_KEY", "--push"], { deps: { env } });
    assert.equal(r.code, 1);
    assert.equal(r.calls.length, 0);
    assert.match(r.out, /BREVO_DIARIA_API_KEY ausente/);
    assertNoValue(r.out);
  });

  it("sender_email vazio no config recusa o --push sem rede", async (t) => {
    const r = await run(t, ["--secret", "BREVO_SENDER_EMAIL", "--push"], {
      deps: { readPlatformConfig: () => ({ onboarding: { sender_email: "  " } }) },
    });
    assert.equal(r.code, 1);
    assert.equal(r.calls.length, 0);
  });

  it("ensaio não chama a rede nem mostra valor", async (t) => {
    const r = await run(t, ["--secret", "BREVO_API_KEY"]);
    assert.equal(r.code, 0);
    assert.equal(r.calls.length, 0);
    assertNoValue(r.out);
  });

  it("--verify confere o nome pedido, só com GET", async (t) => {
    const r = await run(t, ["--secret", "BREVO_SENDER_EMAIL", "--verify"], {
      body: { result: [{ name: "BREVO_SENDER_EMAIL" }] },
    });
    assert.equal(r.code, 0);
    assert.deepEqual(r.calls, [{ method: "GET", body: null }]);
    assertNoValue(r.out);
  });

  it("--verify diz absent quando só o KIT_API_KEY está registrado", async (t) => {
    const r = await run(t, ["--secret", "BREVO_API_KEY", "--verify"], {
      body: { result: [{ name: "KIT_API_KEY" }] },
    });
    assert.equal(r.code, 1);
    assert.match(r.out, /verify: absent — BREVO_API_KEY/);
  });

  for (const argv of [
    ["--secret", "BREVO_API_KEY", BREVO_KEY, "--push"],
    ["--push", BREVO_KEY],
    [`--push=${BREVO_KEY}`],
    ["--secret", BREVO_KEY, "--push"],
    [`--${BREVO_KEY}`],
  ]) {
    it(`valor colado nos argumentos não é ecoado: ${argv.join(" ").replace(BREVO_KEY, "<valor>")}`, async (t) => {
      const r = await run(t, argv);
      assert.equal(r.code, 2);
      assert.equal(r.calls.length, 0);
      assertNoValue(r.out);
    });
  }

  it("valor com espaço ou quebra nas pontas é gravado aparado", async (t) => {
    const r = await run(t, ["--secret", "BREVO_API_KEY", "--push"], {
      deps: { env: { ...CF, BREVO_DIARIA_API_KEY: `  ${BREVO_KEY}\r\n` } },
    });
    assert.equal(r.code, 0);
    assert.equal(r.calls[0].body?.text, BREVO_KEY);
  });

  for (const [rotulo, bad] of [
    ["espaço", " "],
    ["quebra de linha", "\n"],
    ["aspas duplas", '"'],
    ["aspa simples", "'"],
    ["aspa curva simples esquerda", "\u2018"],
    ["aspa curva simples direita", "\u2019"],
    ["aspa curva dupla esquerda", "\u201C"],
    ["aspa curva dupla direita", "\u201D"],
  ]) {
    it(`--push recusa valor com ${rotulo} dentro, sem rede nem eco`, async (t) => {
      const r = await run(t, ["--secret", "BREVO_API_KEY", "--push"], {
        deps: { env: { ...CF, BREVO_DIARIA_API_KEY: `${BREVO_KEY}${bad}resto` } },
      });
      assert.equal(r.code, 1);
      assert.equal(r.calls.length, 0);
      assert.match(r.out, /invalid_secret_value/);
      assertNoValue(r.out);
    });
  }

  it("erro da API que ecoa o valor sai redigido", async (t) => {
    const r = await run(t, ["--secret", "BREVO_API_KEY", "--push"], {
      status: 400,
      body: { errors: [{ message: `bad value ${BREVO_KEY}` }] },
    });
    assert.equal(r.code, 1);
    assert.match(r.out, /\[oculto\]/);
    assertNoValue(r.out);
  });

  for (const argv of [
    ["--secret", "BREVO_CLARICE_API_KEY", "--push"],
    ["--secret", "--push"],
    ["--secret=", "--push"],
    ["--secret", "BREVO_API_KEY", "--secret", "KIT_API_KEY", "--push"],
    ["--push=1"],
    ["--push", "1"],
    ["--psuh"],
    ["--push", "--verify"],
  ]) {
    it(`erro de uso, sem rede: ${argv.join(" ")}`, async (t) => {
      const r = await run(t, argv);
      assert.equal(r.code, 2);
      assert.equal(r.calls.length, 0);
    });
  }
});
