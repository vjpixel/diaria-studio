/**
 * #17667: depois que o `fetch` falha por rede, o PUT dos bytes segue por
 * `node:https`. Fetch falso e servidor local; nada sai da máquina. Semântica do
 * resumable (308 + `Range`, `Content-Range: bytes X-Y/N`):
 * https://developers.google.com/youtube/v3/guides/using_resumable_upload_protocol
 */
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  YOUTUBE_UPLOAD_MAX_RESUMES,
  YouTubeUploadError,
  defaultYouTubeUploadDeps,
  isIndeterminateUploadFailure,
  putVideoBytes,
  type FetchLike,
  type YouTubeUploadDeps,
} from "../scripts/lib/diaria/youtube-upload.ts";
import { nodeHttpsFetch } from "../scripts/lib/diaria/node-https-fetch.ts";

const SESSION = "https://www.googleapis.com/upload/youtube/v3/videos?upload_id=segredo";
const VIDEO = Buffer.from("0123456789abcdefghij");

const ok = () => new Response(JSON.stringify({ id: "vid" }), { status: 200 });
const incomplete = (last: number) => new Response(null, { status: 308, headers: { Range: `bytes=0-${last}` } });
const netFail = () => {
  throw new TypeError("fetch failed", { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) });
};

function scripted(script: Array<() => Response>) {
  const calls: Array<{ range: string | undefined; bytes: number }> = [];
  const fetch: FetchLike = async (_url, init) => {
    const body = init?.body as Uint8Array | undefined;
    calls.push({ range: (init?.headers as Record<string, string>)["Content-Range"], bytes: body?.length ?? 0 });
    const next = script.shift();
    if (!next) throw new Error("chamada não prevista no roteiro");
    return next();
  };
  return { fetch, calls };
}

function run(primary: ReturnType<typeof scripted>, fallback: ReturnType<typeof scripted>) {
  const warnings: string[] = [];
  const deps: YouTubeUploadDeps = { now: () => new Date(), fetch: primary.fetch, fallbackFetch: fallback.fetch, warn: (m) => warnings.push(m) };
  return { warnings, result: putVideoBytes(deps, "tok", SESSION, VIDEO, "video/mp4") };
}

describe("#17667 troca de transporte no PUT", () => {
  it("falha de rede do fetch: consulta e envio completo saem pelo alternativo", async () => {
    const primary = scripted([netFail]);
    const fallback = scripted([() => new Response(null, { status: 308 }), ok]);
    const { result, warnings } = run(primary, fallback);
    assert.equal((await result).id, "vid");
    assert.equal(primary.calls.length, 1);
    assert.deepEqual(fallback.calls, [
      { range: "bytes */20", bytes: 0 },
      { range: undefined, bytes: 20 },
    ]);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /UND_ERR_SOCKET other side closed.*node:https/);
    assert.doesNotMatch(warnings[0], /segredo/);
  });

  it("o alternativo retoma do byte confirmado", async () => {
    const fallback = scripted([() => incomplete(7), ok]);
    await run(scripted([netFail]), fallback).result;
    assert.deepEqual(fallback.calls[1], { range: "bytes 8-19/20", bytes: 12 });
  });

  it("falha de rede só na consulta também troca", async () => {
    const primary = scripted([() => new Response("", { status: 503 }), netFail]);
    const fallback = scripted([() => incomplete(9), ok]);
    await run(primary, fallback).result;
    assert.equal(primary.calls.length, 2);
    assert.equal(fallback.calls.length, 2);
  });

  it("503 (resposta HTTP, não rede) continua no fetch", async () => {
    const primary = scripted([() => new Response("", { status: 503 }), () => incomplete(9), ok]);
    const fallback = scripted([]);
    await run(primary, fallback).result;
    assert.equal(fallback.calls.length, 0);
  });

  it("os dois falhando: mesmo teto de retomadas, erro indeterminado e sem upload_id", async () => {
    const boom = () => {
      throw new Error(`socket hang up em /upload/youtube/v3/videos?upload_id=segredo`);
    };
    const fallback = scripted(Array.from({ length: YOUTUBE_UPLOAD_MAX_RESUMES }, () => boom));
    const { result, warnings } = run(scripted([netFail]), fallback);
    await assert.rejects(result, (e: unknown) => {
      assert.ok(e instanceof YouTubeUploadError);
      assert.ok(isIndeterminateUploadFailure(e));
      assert.match(e.message, /upload interrompido após 5 retomadas/);
      assert.match(e.message, /1ª falha de envio: .*UND_ERR_SOCKET/);
      assert.doesNotMatch(e.message, /segredo/);
      return true;
    });
    assert.equal(fallback.calls.length, YOUTUBE_UPLOAD_MAX_RESUMES);
    assert.equal(warnings.length, 1);
  });

  it("as deps de produção têm o transporte alternativo", () => {
    assert.ok(defaultYouTubeUploadDeps.fallbackFetch);
  });
});

const servers: http.Server[] = [];
after(() => {
  for (const s of servers) {
    s.closeAllConnections();
    s.close();
  }
});

async function listen(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/upload?upload_id=segredo`;
}

describe("#17667 nodeHttpsFetch contra servidor local", () => {
  it("vídeo de ~11 MB com queda no meio: retoma do Range e os bytes chegam iguais", async () => {
    const video = Buffer.alloc(11_397_721);
    for (let i = 0; i < video.length; i++) video[i] = i % 251;
    const stored: Buffer[] = [];
    const size = () => stored.reduce((n, c) => n + c.length, 0);
    let cut = false;
    const url = await listen((req, res) => {
      if (req.headers["content-range"]?.startsWith("bytes */")) {
        req.resume();
        res.writeHead(308, { location: "/nao-seguir", ...(size() > 0 ? { range: `bytes=0-${size() - 1}` } : {}) });
        res.end();
        return;
      }
      assert.equal(req.httpVersion, "1.1");
      req.on("data", (d: Buffer) => {
        stored.push(d);
        if (!cut && size() > 4_000_000) {
          cut = true;
          req.socket.destroy();
        }
      });
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "vid" }));
      });
    });
    const deps: YouTubeUploadDeps = { now: () => new Date(), fetch: async () => netFail(), fallbackFetch: (u, i) => nodeHttpsFetch(u, i) };
    // 1ª falha no fetch; o envio pelo alternativo é cortado e retomado nele.
    assert.equal((await putVideoBytes(deps, "tok", url, video, "video/mp4")).id, "vid");
    assert.ok(cut);
    assert.ok(Buffer.concat(stored).equals(video));
  });

  it("resposta de erro antes de ler o corpo chega como resposta", async () => {
    const url = await listen((_req, res) => {
      res.writeHead(403, { "content-type": "text/plain" });
      res.end("forbidden");
    });
    const res = await nodeHttpsFetch(url, { method: "PUT", body: "x" });
    assert.equal(res.status, 403);
    assert.equal(await res.text(), "forbidden");
  });

  it("envio lento e contínuo, mais longo que o teto de inatividade, completa", async () => {
    const size = 32 * 1024 * 1024;
    const rate = 10 * 1024 * 1024; // ~3 s no total, com teto de 1 s
    let got = 0;
    let started = 0;
    let lengthHeader: string | undefined;
    let encoding: string | undefined;
    const url = await listen((req, res) => {
      lengthHeader = req.headers["content-length"];
      encoding = req.headers["transfer-encoding"];
      started = Date.now();
      req.on("data", (d: Buffer) => {
        got += d.length;
        const ahead = (got / rate) * 1000 - (Date.now() - started);
        if (ahead > 20) {
          req.pause();
          setTimeout(() => req.resume(), ahead);
        }
      });
      req.on("end", () => res.end("ok"));
      req.on("error", () => {});
    });
    const res = await nodeHttpsFetch(url, { method: "PUT", body: new Uint8Array(size) }, 1000);
    assert.equal(res.status, 200);
    assert.equal(got, size);
    assert.equal(lengthHeader, String(size));
    assert.equal(encoding, undefined);
    assert.ok(Date.now() - started > 2000, "o envio precisa durar mais que o teto");
  });

  it("403 antecipado com corpo grande chega como resposta e o envio para", async () => {
    const size = 32 * 1024 * 1024;
    let got = 0;
    const url = await listen((req, res) => {
      req.on("data", (d: Buffer) => (got += d.length));
      req.on("error", () => {});
      // Sem `end`: fechar com o corpo por ler vira RST no Windows.
      res.writeHead(403, { "content-length": "9" });
      res.write("forbidden");
    });
    const res = await nodeHttpsFetch(url, { method: "PUT", body: new Uint8Array(size) }, 5000);
    assert.equal(res.status, 403);
    assert.equal(await res.text(), "forbidden");
    assert.ok(got < size);
  });

  it("servidor mudo estoura o tempo de inatividade", async () => {
    const url = await listen(() => {});
    await assert.rejects(nodeHttpsFetch(url, { method: "PUT" }, 100), /ETIMEDOUT/);
  });

  it("conexão derrubada no meio da resposta rejeita", async () => {
    const url = await listen((_req, res) => {
      res.writeHead(200, { "content-length": "100" });
      res.write("abc", () => res.socket?.destroy());
    });
    await assert.rejects(nodeHttpsFetch(url));
  });
});
