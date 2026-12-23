/**
 * #16387 — prévia do Worker `draft`: URL não adivinhável, envio assinado por
 * conteúdo e horário, cabeçalhos do GET e compatibilidade cliente/Worker nos
 * dois sentidos durante a troca. Sem rede: o `fetchImpl` do cliente entrega o
 * pedido direto ao handler.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import draftWorker, { handlePut } from "../workers/draft/src/index.ts";
import {
  DRAFT_LEGACY_SIGNATURE_UNTIL_MS,
  DRAFT_MAX_BODY_BYTES,
  DRAFT_MAX_BODY_CHARS,
} from "../scripts/lib/shared/draft-auth.ts";
import { draftUrlSuffix, htmlPutSig, htmlPutSigV2, uploadHtml } from "../scripts/upload-html-public.ts";

const SECRET = "segredo-de-teste-16387";
const BASE = "https://draft.example.dev";
const KEY = "261224-" + "a".repeat(32);
const NOW = Date.parse("2026-12-23T12:00:00Z");
const TS = String(NOW / 1000);

function makeEnv() {
  const store = new Map<string, string>();
  return {
    store,
    ADMIN_SECRET: SECRET,
    DRAFT: {
      get: async (k: string) => store.get(k) ?? null,
      put: async (k: string, v: string) => void store.set(k, v),
    },
  };
}
type Env = ReturnType<typeof makeEnv>;

function putReq(body: string, sig: string, timestamp?: string): Request {
  const headers: Record<string, string> = { Authorization: `Bearer ${sig}` };
  if (timestamp !== undefined) headers["X-Draft-Timestamp"] = timestamp;
  return new Request(`${BASE}/${KEY}`, { method: "PUT", headers, body });
}
const put = (env: Env, req: Request, now = NOW) => handlePut(`/${KEY}`, req, env as never, now);

describe("sufixo da URL (#16387)", () => {
  it("32 hex, estável por conteúdo, dependente do segredo", () => {
    const a = draftUrlSuffix(SECRET, "261224", "<p>a</p>");
    assert.match(a, /^[0-9a-f]{32}$/);
    assert.equal(draftUrlSuffix(SECRET, "261224", "<p>a</p>"), a);
    assert.notEqual(draftUrlSuffix(SECRET, "261224", "<p>b</p>"), a);
    assert.notEqual(draftUrlSuffix("outro", "261224", "<p>a</p>"), a);
  });
});

describe("assinatura por conteúdo e horário (#16387)", () => {
  it("assinatura do corpo A com o corpo B dá 403 e não grava", async () => {
    const env = makeEnv();
    const res = await put(env, putReq("<p>B</p>", htmlPutSigV2(SECRET, KEY, "<p>A</p>", TS), TS));
    assert.equal(res.status, 403);
    assert.equal(env.store.size, 0);
  });

  it("assinatura certa grava o corpo (com acentos)", async () => {
    const env = makeEnv();
    const body = "<p>edição — ação</p>";
    const res = await put(env, putReq(body, htmlPutSigV2(SECRET, KEY, body, TS), TS));
    assert.equal(res.status, 200);
    assert.equal(env.store.get(`html:${KEY}`), body);
  });

  it("trocar o horário sem reassinar dá 403", async () => {
    const res = await put(makeEnv(), putReq("x", htmlPutSigV2(SECRET, KEY, "x", TS), String(NOW / 1000 + 1)));
    assert.equal(res.status, 403);
  });

  for (const [offset, status] of [[-300, 200], [300, 200], [-301, 403], [301, 403]] as const) {
    it(`relógio do cliente a ${offset}s dá ${status}`, async () => {
      const ts = String(NOW / 1000 + offset);
      const res = await put(makeEnv(), putReq("x", htmlPutSigV2(SECRET, KEY, "x", ts), ts));
      assert.equal(res.status, status);
      if (status === 403) {
        const data = (await res.json()) as { error: string; skew_seconds: number; hint: string };
        assert.equal(data.error, "timestamp outside window");
        assert.equal(data.skew_seconds, -offset);
        assert.match(data.hint, /relógio/);
      }
    });
  }

  it("horário não numérico dá 400", async () => {
    assert.equal((await put(makeEnv(), putReq("x", "ab", "agora"))).status, 400);
  });
});

describe("teto do corpo (#16387)", () => {
  const CHUNK = 1024 * 1024;
  const TOTAL_CHUNKS = 64;

  /** Corpo em stream que conta quanto foi puxado. */
  function streamed(headers: Record<string, string>) {
    const seen = { pulls: 0, cancelled: false };
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          seen.pulls++;
          controller.enqueue(new Uint8Array(CHUNK));
          if (seen.pulls === TOTAL_CHUNKS) controller.close();
        },
        cancel() {
          seen.cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const init = {
      method: "PUT",
      headers: { Authorization: `Bearer ${"0".repeat(64)}`, "X-Draft-Timestamp": TS, ...headers },
      body,
      duplex: "half",
    };
    return { req: new Request(`${BASE}/${KEY}`, init as RequestInit), seen };
  }

  it("com Content-Length acima do teto: 413 sem ler o corpo", async () => {
    const { req, seen } = streamed({ "Content-Length": String(DRAFT_MAX_BODY_BYTES + 1) });
    assert.equal(req.headers.get("content-length"), String(DRAFT_MAX_BODY_BYTES + 1));
    assert.equal((await put(makeEnv(), req)).status, 413);
    assert.equal(seen.pulls, 0);
  });

  it("sem Content-Length: 413 ao passar do teto, abortando a leitura", async () => {
    const { req, seen } = streamed({});
    assert.equal((await put(makeEnv(), req)).status, 413);
    assert.ok(seen.cancelled);
    assert.ok(seen.pulls <= DRAFT_MAX_BODY_BYTES / CHUNK + 2 && seen.pulls < TOTAL_CHUNKS, `pulls=${seen.pulls}`);
  });

  it("assinatura de tamanho errado: 403 sem ler o corpo", async () => {
    const { req, seen } = streamed({ Authorization: "Bearer ab" });
    assert.equal((await put(makeEnv(), req)).status, 403);
    assert.equal(seen.pulls, 0);
  });

  it("aceita o limite em caracteres de 3 bytes (o maior corpo válido)", async () => {
    const env = makeEnv();
    const body = "\u20ac".repeat(DRAFT_MAX_BODY_CHARS);
    assert.equal(Buffer.byteLength(body), DRAFT_MAX_BODY_BYTES - 3);
    const res = await put(env, putReq(body, htmlPutSigV2(SECRET, KEY, body, TS), TS));
    assert.equal(res.status, 200);
    assert.equal(env.store.get(`html:${KEY}`)!.length, DRAFT_MAX_BODY_CHARS);
  });

  it("um caractere além do limite: 413", async () => {
    const body = "x".repeat(DRAFT_MAX_BODY_CHARS + 1);
    const res = await put(makeEnv(), putReq(body, htmlPutSigV2(SECRET, KEY, body, TS), TS));
    assert.equal(res.status, 413);
  });
});

describe("assinatura antiga com data de fim (cliente antigo, Worker novo)", () => {
  const legacy = () => putReq("<p>antigo</p>", htmlPutSig(SECRET, KEY));

  it("aceita até o último instante", async () => {
    assert.equal((await put(makeEnv(), legacy(), DRAFT_LEGACY_SIGNATURE_UNTIL_MS - 1)).status, 200);
  });

  it("recusa a partir da data, com a ação no erro", async () => {
    const env = makeEnv();
    const res = await put(env, legacy(), DRAFT_LEGACY_SIGNATURE_UNTIL_MS);
    assert.equal(res.status, 403);
    assert.equal(((await res.json()) as { error: string }).error, "legacy signature expired");
    assert.equal(env.store.size, 0);
  });

  it("o formato novo segue valendo depois da data", async () => {
    const later = DRAFT_LEGACY_SIGNATURE_UNTIL_MS + 60_000;
    const ts = String(later / 1000);
    assert.equal((await put(makeEnv(), putReq("x", htmlPutSigV2(SECRET, KEY, "x", ts), ts), later)).status, 200);
  });
});

describe("GET (#16387)", () => {
  for (const [path, status] of [["/261224-a1b2c3", 200], ["/inexistente", 404], ["/%zz", 400]] as const) {
    it(`${path}: ${status}, noindex, no-referrer, sem CORS (com o wrapper do Worker)`, async () => {
      const env = makeEnv();
      // URL no formato antigo (sufixo de 6) segue servida.
      env.store.set("html:261224-a1b2c3", "<p>previa</p>");
      const res = await draftWorker.fetch(new Request(BASE + path), env as never);
      assert.equal(res.status, status);
      assert.equal(res.headers.get("X-Robots-Tag"), "noindex");
      assert.equal(res.headers.get("Referrer-Policy"), "no-referrer");
      assert.equal(res.headers.get("Access-Control-Allow-Origin"), null);
    });
  }
});

/**
 * Worker anterior ao #16387, só o PUT: contrato copiado de
 * `workers/draft/src/index.ts` no commit 93001d731 (Bearer hex sobre
 * `html:{key}`; 401 sem token hex, 403 com assinatura errada, sem header de
 * versão).
 */
function oldWorkerPut(req: Request): Response {
  const key = decodeURIComponent(new URL(req.url).pathname.slice(1));
  const sig = (req.headers.get("authorization") ?? "").match(/^Bearer\s+([0-9a-f]+)$/i)?.[1];
  if (!sig) return new Response(JSON.stringify({ error: "missing Bearer token" }), { status: 401 });
  if (sig !== createHmac("sha256", SECRET).update(`html:${key}`).digest("hex")) {
    return new Response(JSON.stringify({ error: "invalid signature" }), { status: 403 });
  }
  return new Response(JSON.stringify({ ok: true, key, bytes: 1, ttl_seconds: 7776000 }), { status: 200 });
}

describe("cliente novo contra o Worker novo e o antigo (#16387)", () => {
  async function upload(handler: (req: Request) => Response | Promise<Response>, secret = SECRET) {
    const dir = mkdtempSync(join(tmpdir(), "draft-16387-"));
    const htmlPath = join(dir, "x.html");
    writeFileSync(htmlPath, "<p>edição</p>");
    const seen: Request[] = [];
    try {
      const result = await uploadHtml({
        edition: "261224",
        htmlPath,
        secret,
        workerUrl: BASE,
        now: () => NOW,
        fetchImpl: (async (url: string | URL, init?: RequestInit) => {
          const req = new Request(url, init);
          seen.push(req.clone());
          return handler(req);
        }) as typeof fetch,
      });
      return { result, seen, error: null };
    } catch (error) {
      return { result: null, seen, error: error as Error };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const newWorker = (env: Env, now: number) => (req: Request) =>
    handlePut(new URL(req.url).pathname, req, env as never, now);

  it("Worker novo: um pedido só, sem a assinatura antiga, e a URL tem 32 hex", async () => {
    const env = makeEnv();
    const { result, seen } = await upload(newWorker(env, NOW));
    assert.match(result!.url, /\/261224-[0-9a-f]{32}$/);
    assert.equal(seen.length, 1);
    assert.equal(env.store.size, 1);
  });

  it("Worker antigo: repete no formato antigo e publica", async () => {
    const { result, seen } = await upload(oldWorkerPut);
    assert.ok(result);
    assert.equal(seen.length, 2);
    assert.equal(seen[1].headers.get("X-Draft-Timestamp"), null);
  });

  it("recusa do Worker novo (relógio fora) não cai na assinatura antiga", async () => {
    const { error, seen } = await upload(newWorker(makeEnv(), NOW + 3600_000));
    assert.match(error!.message, /Worker PUT 403: .*timestamp outside window/);
    assert.equal(seen.length, 1);
  });

  it("413 vira mensagem clara e não reenvia no formato antigo", async () => {
    const { error, seen } = await upload(() => new Response("{}", { status: 413 }));
    assert.match(error!.message, /grande demais/);
    assert.equal(seen.length, 1);
  });

  it("segredo errado no Worker novo falha sem segunda tentativa", async () => {
    const { error, seen } = await upload(newWorker(makeEnv(), NOW), "errado");
    assert.match(error!.message, /invalid signature/);
    assert.equal(seen.length, 1);
  });
});
