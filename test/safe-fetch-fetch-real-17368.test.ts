/**
 * #17368: o `fetch` global do Node recebe o `safeDispatcher`, um `Agent` do
 * undici instalado, que não é o undici embutido no Node. Versão incompatível
 * (undici 8 no Node 24: "invalid onRequestStart method") quebra toda busca de
 * URL, e os testes com `fetch` dublê não veem. Aqui não há dublê.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { ForbiddenUrlError, safeDispatcher, safeFetch } from "../scripts/lib/safe-fetch.ts";

describe("safeDispatcher com o fetch global real (#17368)", () => {
  let server: Server;
  let base = "";
  const hits: string[] = [];
  const previous = process.env.DIARIA_SAFE_FETCH_ALLOW_HOSTS;

  before(async () => {
    server = createServer((req, res) => {
      hits.push(req.url ?? "");
      if (req.url === "/302") {
        res.writeHead(302, { location: "/ok" });
        return res.end();
      }
      res.end("ok");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    // Nome, não IP literal: só nome passa pelo `lookup` do dispatcher.
    base = `http://localhost:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    if (previous === undefined) delete process.env.DIARIA_SAFE_FETCH_ALLOW_HOSTS;
    else process.env.DIARIA_SAFE_FETCH_ALLOW_HOSTS = previous;
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });

  // Vem antes dos demais: com conexão já aberta no pool o `lookup` não roda.
  it("o fetch global usa o lookup do dispatcher: sem o override, localhost é recusado na conexão", async () => {
    delete process.env.DIARIA_SAFE_FETCH_ALLOW_HOSTS;
    await assert.rejects(
      fetch(`${base}/ok`, { dispatcher: safeDispatcher } as unknown as RequestInit),
      (e: Error) => e.cause instanceof ForbiddenUrlError,
    );
    assert.deepEqual(hits, []);
  });

  it("safeFetch sem fetchImpl busca e segue o redirect pelo dispatcher", async () => {
    process.env.DIARIA_SAFE_FETCH_ALLOW_HOSTS = "localhost";
    const res = await safeFetch(`${base}/302`, {}, { hopTimeoutMs: 5000 });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "ok");
    assert.deepEqual(hits, ["/302", "/ok"]);
  });
});
