/**
 * verify-accessibility-body-length-17976.test.ts (#17976)
 *
 * Regressão: no limite de 500 caracteres, `>` dentro de atributo
 * (`media="(width >= 40rem)"`) fechava a tag e o resto dela contava como texto,
 * então uma página quase vazia saía `accessible`.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { verify } from "../scripts/verify-accessibility.ts";
import { stripTags } from "../scripts/lib/html-linear.ts";

// #16379: o servidor local deste teste é loopback, que a busca segura recusa.
process.env.DIARIA_SAFE_FETCH_ALLOW_HOSTS = "127.0.0.1";

const LINKS = '<link rel="stylesheet" media="(width >= 40rem)" href="/assets/estilos-da-pagina.css">'.repeat(20);
const NEARLY_EMPTY = `<!DOCTYPE html><html><head><title>Vazia</title>${LINKS}</head><body><p>Carregando.</p></body></html>`;

describe("verify() (#17976): atributo com > não conta como texto", () => {
  let server: Server;
  let base = "";

  before(async () => {
    server = createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(req.method === "HEAD" ? undefined : NEARLY_EMPTY);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  });

  after(() => new Promise<void>((r) => server.close(() => r())));

  it("página com pouco texto e atributos com > sai uncertain", async () => {
    // Pré-condição: a contagem antiga passava do limite.
    assert.ok(stripTags(NEARLY_EMPTY, " ").replace(/\s+/g, " ").length >= 500);
    const r = await verify(`${base}/vazia`, { timeoutMs: 5000 });
    assert.equal(r.verdict, "uncertain", JSON.stringify(r));
    assert.equal(r.note, "body < 500 chars");
  });
});
