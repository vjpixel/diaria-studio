import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deleteFbPost, deleteLinkedinKey, parseArgs, selectDeleteTargets, main } from "../scripts/delete-test-schedules.ts";

describe("parseArgs (#14304) — ordem das flags não muda o alvo", () => {
  it("--dry-run --platform linkedin mira só o LinkedIn (antes caía em all)", () => {
    const a = parseArgs(["--edition-dir", "data/editions/2611/261127", "--dry-run", "--platform", "linkedin"]);
    assert.equal(a.platform, "linkedin");
    assert.equal(a.dryRun, true);
  });

  it("--no-require-is-test --platform linkedin mira só o LinkedIn", () => {
    const a = parseArgs(["--no-require-is-test", "--platform", "linkedin", "--edition-dir", "X"]);
    assert.equal(a.platform, "linkedin");
    assert.equal(a.requireIsTest, false);
    assert.equal(a.editionDir, "X");
  });

  it("--dry-run --edition-dir X preserva o edition-dir", () => {
    const a = parseArgs(["--dry-run", "--edition-dir", "X"]);
    assert.equal(a.editionDir, "X");
    assert.equal(a.platform, "all");
  });

  it("as duas ordens dão o mesmo resultado", () => {
    const a = parseArgs(["--dry-run", "--platform", "facebook", "--edition-dir", "X"]);
    const b = parseArgs(["--platform", "facebook", "--edition-dir", "X", "--dry-run"]);
    assert.deepEqual(a, b);
  });

  it("--platform sem valor é recusado, nunca vira all", () => {
    assert.throws(() => parseArgs(["--edition-dir", "X", "--platform", "--dry-run"]), /--platform foi passado sem valor/);
    assert.throws(() => parseArgs(["--edition-dir", "X", "--platform"]), /--platform/);
  });
});

describe("deleteFbPost (#1058)", () => {
  let saved: typeof globalThis.fetch;
  beforeEach(() => { saved = globalThis.fetch; });
  afterEach(() => { globalThis.fetch = saved; });

  it("DELETE Graph API: 200 success → ok=true", async () => {
    let capturedUrl: string | undefined;
    globalThis.fetch = (async (url: string | Request) => {
      capturedUrl = typeof url === "string" ? url : url.url;
      return new Response('{"success":true}', { status: 200 });
    }) as typeof fetch;
    const r = await deleteFbPost("12345", "tok-abc", "v25.0");
    assert.equal(r.ok, true);
    assert.equal(r.httpStatus, 200);
    assert.match(capturedUrl ?? "", /graph\.facebook\.com\/v25\.0\/12345/);
  });

  it("DELETE Graph API: 404 not found → ok=false", async () => {
    globalThis.fetch = (async () => new Response("not found", { status: 404 })) as typeof fetch;
    const r = await deleteFbPost("99999", "tok", "v25.0");
    assert.equal(r.ok, false);
    assert.equal(r.httpStatus, 404);
  });

  it("NUNCA põe o access token na query string — vai no header Authorization (#7779)", async () => {
    let capturedUrl: string | undefined;
    let capturedInit: RequestInit | undefined;
    globalThis.fetch = (async (url: string | Request, init?: RequestInit) => {
      capturedUrl = typeof url === "string" ? url : url.url;
      capturedInit = init;
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    await deleteFbPost("12345", "tok-secreto-com+chars/especiais=", "v25.0");
    assert.ok(!(capturedUrl ?? "").includes("tok-secreto-com"), "token vazou na URL");
    assert.ok(!(capturedUrl ?? "").includes("access_token"), "query string ainda tem access_token");
    const headers = capturedInit?.headers as Record<string, string> | undefined;
    assert.equal(headers?.Authorization, "Bearer tok-secreto-com+chars/especiais=");
  });
});

describe("deleteLinkedinKey (#1058)", () => {
  let saved: typeof globalThis.fetch;
  beforeEach(() => { saved = globalThis.fetch; });
  afterEach(() => { globalThis.fetch = saved; });

  it("DELETE /queue/:key com X-Diaria-Token header", async () => {
    let capturedUrl: string | undefined;
    let capturedHeaders: Record<string, string> | undefined;
    globalThis.fetch = (async (url: string | Request, init?: RequestInit) => {
      capturedUrl = typeof url === "string" ? url : url.url;
      capturedHeaders = init?.headers as Record<string, string>;
      return new Response('{"deleted":true,"key":"x"}', { status: 200 });
    }) as typeof fetch;
    const key = "queue:2026-05-20T12:00:00.000Z:abc-123";
    const r = await deleteLinkedinKey(
      "https://worker.test",
      "secret-tok",
      key,
    );
    assert.equal(r.ok, true);
    assert.equal(r.httpStatus, 200);
    // Key deve ser URL-encoded (contém `:`)
    assert.match(capturedUrl ?? "", /\/queue\/queue%3A2026-05-20T12%3A00%3A00\.000Z%3Aabc-123/);
    assert.equal(capturedHeaders?.["X-Diaria-Token"], "secret-tok");
  });

  it("normaliza trailing slash no workerUrl", async () => {
    let capturedUrl: string | undefined;
    globalThis.fetch = (async (url: string | Request) => {
      capturedUrl = typeof url === "string" ? url : url.url;
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    await deleteLinkedinKey("https://worker.test///", "tok", "queue:k1");
    assert.match(capturedUrl ?? "", /^https:\/\/worker\.test\/queue\//);
    assert.ok(!(capturedUrl ?? "").includes("//queue"));
  });

  it("404 not found → ok=false (key já deletada/firada)", async () => {
    globalThis.fetch = (async () =>
      new Response('{"error":"key not found"}', { status: 404 })) as typeof fetch;
    const r = await deleteLinkedinKey("https://w.test", "t", "queue:gone");
    assert.equal(r.ok, false);
    assert.equal(r.httpStatus, 404);
  });

  it("401 unauthorized → ok=false", async () => {
    globalThis.fetch = (async () => new Response("unauthorized", { status: 401 })) as typeof fetch;
    const r = await deleteLinkedinKey("https://w.test", "wrong", "queue:k1");
    assert.equal(r.ok, false);
    assert.equal(r.httpStatus, 401);
  });
});

// ── #1056 — is_test filter safety logic ──

describe("#1056 is_test filter (filterTargets safety)", () => {
  const filterTargets = <T extends { status: string; is_test?: boolean; platform: string }>(
    posts: T[],
    requireIsTest: boolean,
    platform: "all" | "facebook" | "linkedin" = "all",
  ) => selectDeleteTargets(posts, { requireIsTest, platform });

  const productionPosts = [
    { platform: "facebook", destaque: "d1", status: "scheduled" }, // sem is_test (produção real)
    { platform: "facebook", destaque: "d2", status: "scheduled" },
    { platform: "linkedin", destaque: "d1", status: "scheduled", subtype: "main" },
  ];

  const testPosts = [
    { platform: "facebook", destaque: "d1", status: "scheduled", is_test: true },
    { platform: "linkedin", destaque: "d1", status: "scheduled", is_test: true, subtype: "main" },
    { platform: "linkedin", destaque: "d2", status: "scheduled", is_test: true, subtype: "comment_pixel" },
  ];

  it("require_is_test=true: produção real (sem is_test) → filtra fora (safety)", () => {
    const targets = filterTargets(productionPosts, true);
    assert.equal(targets.length, 0, "Sem is_test, nenhum target");
  });

  it("require_is_test=true: posts marcados is_test:true → incluídos", () => {
    const targets = filterTargets(testPosts, true);
    assert.equal(targets.length, 3);
  });

  it("require_is_test=false: força deleta tudo (perigoso, opt-out via flag)", () => {
    const targets = filterTargets(productionPosts, false);
    assert.equal(targets.length, 3, "Com --no-require-is-test, todos voltam");
  });

  it("entries já deletadas (status=deleted) sempre filtradas", () => {
    const mixed = [
      { platform: "facebook", destaque: "d1", status: "deleted", is_test: true },
      { platform: "linkedin", destaque: "d1", status: "scheduled", is_test: true },
    ];
    const targets = filterTargets(mixed, true);
    assert.equal(targets.length, 1, "Apenas a não-deleted deve sobrar");
  });

  it("mixed produção + test: require_is_test only deleta os tagados", () => {
    const mixed = [
      ...productionPosts,
      ...testPosts,
    ];
    const targets = filterTargets(mixed, true);
    assert.equal(targets.length, 3, "Apenas os 3 com is_test");
    for (const t of targets) {
      // @ts-expect-error testing inline shape
      assert.equal(t.is_test, true);
    }
  });

  it("filter combina platform + is_test", () => {
    const targets = filterTargets(testPosts, true, "linkedin");
    assert.equal(targets.length, 2, "Apenas linkedin de test");
    for (const t of targets) assert.equal(t.platform, "linkedin");
  });
});

describe("#16507 main() só mira entries com is_test (dry-run, pasta temporária)", () => {
  it("edição com um post real e um de teste: só o de teste entra", async () => {
    const dir = mkdtempSync(join(tmpdir(), "delete-test-16507-"));
    mkdirSync(join(dir, "_internal"), { recursive: true });
    writeFileSync(
      join(dir, "_internal", "06-social-published.json"),
      JSON.stringify({
        posts: [
          { platform: "facebook", destaque: "d1", status: "scheduled", fb_post_id: "1_2" },
          { platform: "facebook", destaque: "d2", status: "scheduled", fb_post_id: "1_3", is_test: true },
        ],
      }),
    );
    const real = { fetch: globalThis.fetch, log: console.log, error: console.error };
    const out: string[] = [];
    let fetched = 0;
    globalThis.fetch = (async () => {
      fetched += 1;
      throw new Error("sem rede em teste");
    }) as typeof fetch;
    console.log = (m: unknown) => void out.push(String(m));
    console.error = () => {};
    try {
      await main(["--edition-dir", dir, "--dry-run"]);
    } finally {
      Object.assign(console, { log: real.log, error: real.error });
      globalThis.fetch = real.fetch;
      rmSync(dir, { recursive: true, force: true });
    }
    const { results } = JSON.parse(out.join("\n"));
    assert.deepEqual(results.map((r: { identifier: string }) => r.identifier), ["1_3"]);
    assert.equal(fetched, 0);
  });
});
