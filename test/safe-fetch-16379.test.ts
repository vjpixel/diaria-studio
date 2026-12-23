/**
 * #16379: busca de URL de terceiro recusa endereço interno.
 * #16380: corpo com teto.
 *
 * Sem rede externa: fetch e resolução de DNS injetados, servidor local onde o
 * fetcher usa `undici.request`.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ForbiddenUrlError,
  isForbiddenHost,
  isForbiddenIp,
  makeSafeLookup,
  MAX_FEED_BYTES,
  MAX_HTML_BYTES,
  readFeedText,
  readTextCapped,
  safeFetch,
  validateUrl,
} from "../scripts/lib/safe-fetch.ts";
import { discoverWorkers } from "../scripts/worker-drift-check.ts";
import { computeWorkerExternalImports } from "../scripts/lib/worker-import-closure.ts";
import { isAllowedBrowserRequest } from "../scripts/lib/safe-browser.ts";
import { fetchSourceText } from "../scripts/fetch-source-text.ts";
import { fetchRss } from "../scripts/fetch-rss.ts";
import { fetchOgMetadata } from "../scripts/lib/extract-og.ts";
import { fetchHtml } from "../scripts/enrich-inbox-articles.ts";
import { verify } from "../scripts/verify-accessibility.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const redirectTo = (location: string, status = 302) =>
  new Response("", { status, headers: { location } });

/** Fetch dublê: responde pela tabela e registra o que foi pedido. */
function fakeFetch(table: Record<string, () => Response>) {
  const calls: Array<{ url: string; method: string }> = [];
  const impl = (async (url: string, init?: RequestInit) => {
    calls.push({ url, method: init?.method ?? "GET" });
    assert.equal(init?.redirect, "manual");
    return table[url]?.() ?? new Response("ok");
  }) as unknown as typeof fetch;
  return { impl, calls };
}

describe("hosts proibidos (#16379)", () => {
  const forbidden = [
    "localhost", "localhost.", "a.localhost", "printer.local", "db.internal", "nas.home.arpa",
    "helios.tail1234.ts.net", "helios.tail1234.ts.net.",
    "127.0.0.1", "127.9.9.9", "0.0.0.0", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.0.10",
    "169.254.169.254", "100.64.0.1", "100.127.255.255", "198.18.0.1", "198.19.255.255",
    "224.0.0.1", "239.255.255.250", "255.255.255.255",
    "::", "::1", "[::1]", "fe80::1", "fc00::1", "fd12:3456::1", "ff02::1",
    "::ffff:10.0.0.1", "[::ffff:7f00:1]", "64:ff9b::a00:1", "2002:c0a8:1::1",
  ];
  const allowed = [
    "example.com", "example.com.", "cdn.example.com", "ts.net.example.com", "localhost.example.com",
    "8.8.8.8", "1.1.1.1", "100.63.255.255", "100.128.0.1", "172.32.0.1", "198.17.0.1", "198.20.0.1",
    "2606:4700:4700::1111", "::ffff:8.8.8.8",
  ];
  it("recusa a tabela interna", () => {
    for (const h of forbidden) assert.ok(isForbiddenHost(h), h);
  });
  it("aceita endereço público", () => {
    for (const h of allowed) assert.ok(!isForbiddenHost(h), h);
  });
  it("formas numéricas de loopback são normalizadas pela URL e recusadas", () => {
    for (const u of ["http://2130706433/", "http://0x7f.1/", "http://[::ffff:127.0.0.1]/", "http://LOCALHOST./"]) {
      assert.ok(validateUrl(u), u);
    }
  });
  it("só http(s)", () => {
    for (const u of ["file:///etc/passwd", "ftp://example.com/", "data:text/html,x", "nada"]) assert.ok(validateUrl(u), u);
    assert.equal(validateUrl("https://example.com/a"), null);
  });
});

describe("bloqueio pelo IP resolvido (#16379)", () => {
  type Answer = Array<{ address: string; family: number }>;
  const run = (answer: Answer | Error, all = true) =>
    new Promise<{ err: Error | null; address?: unknown }>((done) => {
      const lookup = makeSafeLookup((_h, _o, cb) =>
        answer instanceof Error ? cb(answer, []) : cb(null, answer),
      );
      lookup("site.example", { all }, (err, address) => done({ err, address }));
    });

  it("nome que só resolve para endereço interno é recusado", async () => {
    const r = await run([{ address: "10.0.0.5", family: 4 }, { address: "::1", family: 6 }]);
    assert.ok(r.err instanceof ForbiddenUrlError);
  });
  it("resposta mista entrega só os públicos (CDN com registro sobrando não cai)", async () => {
    const r = await run([{ address: "127.0.0.1", family: 4 }, { address: "93.184.216.34", family: 4 }]);
    assert.deepEqual(r.address, [{ address: "93.184.216.34", family: 4 }]);
    const single = await run([{ address: "93.184.216.34", family: 4 }], false);
    assert.equal(single.address, "93.184.216.34");
  });
  it("falha de DNS sai como veio", async () => {
    const boom = Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" });
    assert.equal((await run(boom)).err, boom);
  });
  it("navegador: mesma regra por requisição", async () => {
    const internal = async () => [{ address: "192.168.0.1" }];
    const publicIp = async () => [{ address: "93.184.216.34" }];
    assert.equal(await isAllowedBrowserRequest("https://site.example/a", internal), false);
    assert.equal(await isAllowedBrowserRequest("https://site.example/a", publicIp), true);
    assert.equal(await isAllowedBrowserRequest("http://10.0.0.1/", publicIp), false);
    assert.equal(await isAllowedBrowserRequest("file:///etc/passwd", publicIp), false);
    assert.equal(await isAllowedBrowserRequest("data:image/png;base64,AA==", publicIp), true);
  });
});

describe("safeFetch: redirect validado a cada salto (#16379)", () => {
  it("Location para rede interna não é pedida", async () => {
    const f = fakeFetch({ "https://a.example/x": () => redirectTo("http://192.168.0.1/admin") });
    await assert.rejects(safeFetch("https://a.example/x", {}, { fetchImpl: f.impl }), ForbiddenUrlError);
    assert.deepEqual(f.calls.map((c) => c.url), ["https://a.example/x"]);
  });
  it("Location relativo, método HEAD mantido", async () => {
    const f = fakeFetch({ "https://a.example/x/y": () => redirectTo("../z?q=1", 301) });
    await safeFetch("https://a.example/x/y", { method: "HEAD" }, { fetchImpl: f.impl });
    assert.deepEqual(f.calls, [
      { url: "https://a.example/x/y", method: "HEAD" },
      { url: "https://a.example/z?q=1", method: "HEAD" },
    ]);
  });
  it("303 após POST vira GET", async () => {
    const f = fakeFetch({ "https://a.example/p": () => redirectTo("/ok", 303) });
    await safeFetch("https://a.example/p", { method: "POST", body: "x" }, { fetchImpl: f.impl });
    assert.equal(f.calls[1].method, "GET");
  });
  it("3xx sem Location é devolvido; laço para no limite", async () => {
    const semLocation = fakeFetch({ "https://a.example/": () => new Response(null, { status: 302 }) });
    assert.equal((await safeFetch("https://a.example/", {}, { fetchImpl: semLocation.impl })).status, 302);
    const laco = fakeFetch({ "https://a.example/": () => redirectTo("/") });
    await assert.rejects(safeFetch("https://a.example/", {}, { fetchImpl: laco.impl, maxRedirects: 3 }), /redirects demais/);
    assert.equal(laco.calls.length, 4);
  });
  it("os fetchers recusam o salto interno", async () => {
    const table = { "https://a.example/f": () => redirectTo("http://127.0.0.1:9/") };
    const text = await fetchSourceText("https://a.example/f", fakeFetch(table).impl);
    assert.ok(!text.ok && /host proibido/.test(text.message));
    assert.equal(await fetchOgMetadata("https://a.example/f", { fetchFn: fakeFetch(table).impl }), null);
    const original = globalThis.fetch;
    globalThis.fetch = fakeFetch(table).impl;
    try {
      const rss = await fetchRss({ url: "https://a.example/f", sourceName: "x" });
      assert.match(rss.error ?? "", /host proibido/);
    } finally {
      globalThis.fetch = original;
    }
  });
  it("verify() não busca endereço interno", async () => {
    const r = await verify("http://169.254.169.254/latest/", { timeoutMs: 2000 });
    assert.equal(r.verdict, "blocked");
    assert.match(r.note ?? "", /host proibido/);
  });
});

describe("enrich fetchHtml: redirect e meta refresh para rede interna (#16379)", () => {
  let server: Server;
  let base = "";
  const previous = process.env.DIARIA_SAFE_FETCH_ALLOW_HOSTS;
  before(async () => {
    server = createServer((req, res) => {
      if (req.url === "/302") {
        res.writeHead(302, { location: "http://10.0.0.1/" });
        return res.end();
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end('<html><head><meta http-equiv="refresh" content="0; url=http://10.0.0.1/"></head></html>');
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    process.env.DIARIA_SAFE_FETCH_ALLOW_HOSTS = "127.0.0.1";
  });
  after(async () => {
    if (previous === undefined) delete process.env.DIARIA_SAFE_FETCH_ALLOW_HOSTS;
    else process.env.DIARIA_SAFE_FETCH_ALLOW_HOSTS = previous;
    await new Promise<void>((r) => server.close(() => r()));
  });
  for (const path of ["/302", "/meta"]) {
    it(`${path} devolve null sem seguir`, async () => {
      const started = Date.now();
      assert.equal(await fetchHtml(base + path, 8000, "test"), null);
      assert.ok(Date.now() - started < 4000, "não deveria esperar conexão interna");
    });
  }
});

describe("override de teste do safe-fetch (#16379)", () => {
  function withEnv(env: Record<string, string | undefined>, fn: () => void) {
    const previous = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
    const apply = (values: Record<string, string | undefined>) => {
      for (const [k, v] of Object.entries(values)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    };
    apply(env);
    try {
      fn();
    } finally {
      apply(previous);
    }
  }
  it("é ignorado fora do runner de teste", () => {
    withEnv({ DIARIA_SAFE_FETCH_ALLOW_HOSTS: "127.0.0.1", NODE_TEST_CONTEXT: undefined }, () => {
      assert.equal(isForbiddenHost("127.0.0.1"), true);
    });
  });
  it("não libera endereço fora do loopback", () => {
    withEnv({ DIARIA_SAFE_FETCH_ALLOW_HOSTS: "10.0.0.1,169.254.169.254,nas.local" }, () => {
      for (const host of ["10.0.0.1", "169.254.169.254", "nas.local"]) {
        assert.equal(isForbiddenHost(host), true, host);
      }
    });
  });
});

describe("safe-fetch fora do bundle dos Workers (#16379)", () => {
  for (const { workerDir } of discoverWorkers(resolve(ROOT, "workers"))) {
    it(workerDir, () => {
      const { external } = computeWorkerExternalImports(ROOT, workerDir);
      assert.ok(!external.includes("scripts/lib/safe-fetch.ts"), "Worker puxa safe-fetch por import transitivo");
    });
  }
});

describe("teto de corpo (#16380)", () => {
  function endless() {
    const state = { cancelled: false, pulled: 0 };
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        state.pulled += 1;
        c.enqueue(new Uint8Array(64 * 1024).fill(97));
      },
      cancel() {
        state.cancelled = true;
      },
    });
    return { state, res: new Response(body) };
  }
  it("para em 2 MB e cancela o resto", async () => {
    const { state, res } = endless();
    assert.equal((await readTextCapped(res)).length, MAX_HTML_BYTES);
    assert.ok(state.cancelled);
    assert.ok(state.pulled < 40);
  });
  it("feed acima do teto vira erro, não feed cortado", async () => {
    const { state, res } = endless();
    await assert.rejects(readFeedText(res), /teto/);
    assert.ok(state.cancelled && state.pulled * 64 * 1024 >= MAX_FEED_BYTES);
  });
});

describe("varredura: fetcher de URL externa usa o helper (#16379)", () => {
  const FETCHERS = [
    "scripts/fetch-source-text.ts",
    "scripts/enrich-inbox-articles.ts",
    "scripts/expand-inbox-aggregators.ts",
    "scripts/verify-dates.ts",
    "scripts/verify-accessibility.ts",
    "scripts/lib/fetch-sitemap.ts",
    "scripts/fetch-rss.ts",
    "scripts/discover-rss.ts",
    "scripts/lib/extract-og.ts",
    "scripts/lib/consensus-title-resolve.ts",
  ];
  for (const file of FETCHERS) {
    it(file, () => {
      const code = readFileSync(resolve(ROOT, file), "utf8").replace(/\/\*[\s\S]*?\*\/|(?<![:"'])\/\/.*$/gm, "");
      assert.match(code, /from "[./]*(lib\/)?safe-fetch\.ts"/, "não importa safe-fetch");
      assert.doesNotMatch(code, /(?<![\w.])fetch\(/, "chama fetch direto: use safeFetch");
      assert.doesNotMatch(code, /\b(res|get)\.(body\.)?(text|arrayBuffer)\(\)/, "lê o corpo sem teto");
      for (const call of code.matchAll(/(?<![\w.])request\([^{]*\{[^}]*\}/g)) {
        assert.match(call[0], /dispatcher: safeDispatcher/, "undici.request sem o dispatcher seguro");
      }
      if (/\.goto\(/.test(code)) assert.match(code, /guardBrowserPage\(page\)/);
    });
  }
});
