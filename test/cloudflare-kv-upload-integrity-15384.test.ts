/**
 * #15384 — upload ao KV gravou slide do carrossel truncado em 8192 bytes sem
 * acusar erro. `uploadImageToWorkerKV` agora (a) só sobe o arquivo lido
 * inteiro (tamanho do stat + marcador de fim FFD9/IEND/%%EOF) e (b) lê a chave
 * de volta e compara tamanho + sha256 com o enviado. Sem rede: `put`,
 * `fetchImpl`, `readFile`, `fileSize` e `sleep` injetados.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  uploadImageToWorkerKV,
  checkMediaCompleteness,
  readCompleteMediaFile,
} from "../scripts/lib/cloudflare-kv-upload.ts";

const CFG = { kvNamespaceId: "ns", accountId: "acc", token: "tok", workerUrl: "https://w.example" };

/** JPEG sintético: SOI + corpo + EOI, com `size` bytes no total. */
function fakeJpeg(size = 20_000): Buffer {
  const buf = Buffer.alloc(size, 0x41);
  buf[0] = 0xff; buf[1] = 0xd8; buf[2] = 0xff;
  buf[size - 2] = 0xff; buf[size - 1] = 0xd9;
  return buf;
}

const noSleep = async () => {};

function kvFetch(responder: (call: number) => Response) {
  let calls = 0;
  const fetchImpl = (async () => responder(calls++)) as unknown as typeof fetch;
  return { fetchImpl, count: () => calls };
}

describe("checkMediaCompleteness (#15384)", () => {
  it("JPEG íntegro passa; truncado em 8192 bytes (o incidente 26w50) falha", () => {
    const full = fakeJpeg();
    assert.equal(checkMediaCompleteness(full), null);
    assert.match(checkMediaCompleteness(full.subarray(0, 8192)) ?? "", /JPEG truncado: 8192 bytes/);
  });

  it("JPEG com padding de zeros depois do EOI passa", () => {
    assert.equal(checkMediaCompleteness(Buffer.concat([fakeJpeg(), Buffer.alloc(4)])), null);
  });

  it("PNG precisa terminar em IEND", () => {
    const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const iend = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
    const full = Buffer.concat([sig, Buffer.alloc(100, 1), iend]);
    assert.equal(checkMediaCompleteness(full), null);
    assert.match(checkMediaCompleteness(full.subarray(0, 60)) ?? "", /PNG truncado/);
  });

  it("PDF precisa de %%EOF no fim; vazio e formato desconhecido", () => {
    assert.equal(checkMediaCompleteness(Buffer.from("%PDF-1.7\n...\n%%EOF\n")), null);
    assert.match(checkMediaCompleteness(Buffer.from("%PDF-1.7\n...")) ?? "", /PDF truncado/);
    assert.match(checkMediaCompleteness(Buffer.alloc(0)) ?? "", /vazio/);
    assert.equal(checkMediaCompleteness(Buffer.from("GIF89a....")), null);
  });
});

describe("readCompleteMediaFile (#15384)", () => {
  it("leitura parcial que se resolve na 2ª tentativa devolve o arquivo inteiro", async () => {
    const full = fakeJpeg();
    let reads = 0;
    const buf = await readCompleteMediaFile("x.jpg", {
      readFile: () => (reads++ === 0 ? full.subarray(0, 8192) : full),
      fileSize: () => full.length,
      sleep: noSleep,
    });
    assert.equal(buf.length, full.length);
    assert.equal(reads, 2);
  });

  it("arquivo que segue truncado lança e nunca devolve bytes parciais", async () => {
    const trunc = fakeJpeg().subarray(0, 8192);
    await assert.rejects(
      readCompleteMediaFile("x.jpg", { readFile: () => trunc, fileSize: () => trunc.length, sleep: noSleep }),
      /não está íntegro.*JPEG truncado/,
    );
  });
});

describe("uploadImageToWorkerKV — integridade (#15384)", () => {
  it("cenário do incidente: leitura parcial de 8192 bytes nunca chega ao PUT", async () => {
    const full = fakeJpeg(323_000);
    let puts = 0;
    await assert.rejects(
      uploadImageToWorkerKV("slide.jpg", "img-k", CFG, {
        readFile: () => full.subarray(0, 8192),
        fileSize: () => full.length,
        put: async () => { puts++; },
        fetchImpl: kvFetch(() => new Response(new Uint8Array(full))).fetchImpl,
        sleep: noSleep,
      }),
      /leitura parcial: 8192 bytes lidos, 323000 no disco/,
    );
    assert.equal(puts, 0);
  });

  it("KV devolve bytes diferentes do enviado → lança com os tamanhos", async () => {
    const full = fakeJpeg();
    const { fetchImpl, count } = kvFetch(() => new Response(new Uint8Array(full.subarray(0, 8192))));
    await assert.rejects(
      uploadImageToWorkerKV("slide.jpg", "img-k", CFG, {
        readFile: () => full,
        fileSize: () => full.length,
        put: async () => {},
        fetchImpl,
        sleep: noSleep,
      }),
      /não confere na leitura de volta: KV devolveu 8192 bytes.*enviados 20000/,
    );
    assert.equal(count(), 4, "retenta antes de desistir");
  });

  it("404 seguido do valor certo (consistência eventual) passa e devolve a URL", async () => {
    const full = fakeJpeg();
    let sent: Buffer | null = null;
    const { fetchImpl } = kvFetch((n) => (n === 0 ? new Response("", { status: 404 }) : new Response(new Uint8Array(sent!))));
    const url = await uploadImageToWorkerKV("slide.jpg", "img-k", CFG, {
      readFile: () => full,
      fileSize: () => full.length,
      put: async (b) => { sent = b; },
      fetchImpl,
      sleep: noSleep,
    });
    assert.equal(url, "https://w.example/img/img-k");
    assert.equal(sent!.length, full.length);
  });

  for (const persists of [false, true]) {
    it(`404 em cache negativo por ~60 s (devolve só depois de 61 s) ${persists ? "persistente lança" : "seguido do valor certo passa"} (#15683)`, async () => {
      const full = fakeJpeg();
      let elapsed = 0;
      let puts = 0;
      const { fetchImpl, count } = kvFetch(() =>
        persists || elapsed < 61_000
          ? new Response("", { status: 404 })
          : new Response(new Uint8Array(full)),
      );
      const upload = uploadImageToWorkerKV("slide.jpg", "img-new", CFG, {
        readFile: () => full,
        fileSize: () => full.length,
        put: async () => { puts++; },
        fetchImpl,
        sleep: async (ms) => { elapsed += ms; },
      });
      if (persists) {
        await assert.rejects(upload, /não confere na leitura de volta: chave ausente \(404\)/);
      } else {
        assert.equal(await upload, "https://w.example/img/img-new");
      }
      // #15744: lista própria de 70 s; a última leitura cai depois dos 60 s do cache negativo.
      assert.equal(elapsed, 70_000, `janela: ${elapsed} ms`);
      assert.equal(count(), 8);
      assert.equal(puts, 1, "retenta apenas a leitura, sem repetir o PUT");
    });
  }

  it("chave fora da allowlist de /img/ lança antes do PUT, citando img- (#15749)", async () => {
    const full = fakeJpeg();
    let puts = 0;
    let reads = 0;
    for (const key of ["ig-vjpixel-quiz-autoavaliacao-261215-1.jpg", "weekly/cover.jpg", "img-a:b.jpg", ""]) {
      await assert.rejects(
        uploadImageToWorkerKV("slide.jpg", key, CFG, {
          readFile: () => { reads++; return full; },
          fileSize: () => full.length,
          put: async () => { puts++; },
          fetchImpl: kvFetch(() => new Response(new Uint8Array(full))).fetchImpl,
          sleep: noSleep,
        }),
        /fora da allowlist.*img-.*#15749/s,
        `chave '${key}'`,
      );
    }
    assert.equal(puts, 0, "nunca chama o put");
    assert.equal(reads, 0, "nem lê o arquivo");
  });

  it("sobrescrita: KV serve valor antigo ÍNTEGRO e depois o novo → passa com janela estendida (#15412)", async () => {
    const novo = fakeJpeg(20_000);
    const antigo = fakeJpeg(21_000);
    const sleeps: number[] = [];
    const { fetchImpl, count } = kvFetch((n) => new Response(new Uint8Array(n < 6 ? antigo : novo)));
    const url = await uploadImageToWorkerKV("slide.jpg", "img-k", CFG, {
      readFile: () => novo,
      fileSize: () => novo.length,
      put: async () => {},
      fetchImpl,
      sleep: async (ms) => { sleeps.push(ms); },
    });
    assert.equal(url, "https://w.example/img/img-k");
    assert.equal(count(), 7);
    assert.ok(sleeps.some((ms) => ms >= 8000), "passou da janela curta de 7 s");
  });

  it("sobrescrita: valor antigo íntegro que nunca atualiza é aceito com aviso, não lança (#15412)", async () => {
    const novo = fakeJpeg(20_000);
    const antigo = fakeJpeg(21_000);
    const orig = console.warn;
    const warns: string[] = [];
    console.warn = (m: string) => { warns.push(String(m)); };
    try {
      const url = await uploadImageToWorkerKV("slide.jpg", "img-k", CFG, {
        readFile: () => novo,
        fileSize: () => novo.length,
        put: async () => {},
        fetchImpl: kvFetch(() => new Response(new Uint8Array(antigo))).fetchImpl,
        sleep: noSleep,
      });
      assert.equal(url, "https://w.example/img/img-k");
    } finally {
      console.warn = orig;
    }
    assert.equal(warns.length, 1);
    assert.match(warns[0], /ainda serve o valor anterior/);
  });

  it("falha de leitura de volta (5xx) lança, nunca vira sucesso silencioso", async () => {
    const full = fakeJpeg();
    await assert.rejects(
      uploadImageToWorkerKV("slide.jpg", "img-k", CFG, {
        readFile: () => full,
        fileSize: () => full.length,
        put: async () => {},
        fetchImpl: kvFetch(() => new Response("boom", { status: 500 })).fetchImpl,
        sleep: noSleep,
      }),
      /read de 'img-k' falhou \(500\)/,
    );
  });
});
