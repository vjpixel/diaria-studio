import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EXIT,
  MAX_TEXT_CHARS,
  loadInputs,
  runAvulso,
  verifyPersonalPost,
  type AvulsoLogEntry,
} from "../scripts/publish-linkedin-personal-avulso.ts";

const NOW = new Date("2026-12-16T12:00:00Z");
const ENV = {
  LINKEDIN_PERSONAL_ACCESS_TOKEN: "tok",
  LINKEDIN_PERSONAL_PERSON_URN: "urn:li:person:abc123",
};
const URN = "urn:li:share:123";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "avulso-15748-"));
}

function setup(text = "Post de teste") {
  const dir = tmp();
  const textFile = join(dir, "t.txt");
  writeFileSync(textFile, text);
  const imagePath = join(dir, "c.png");
  writeFileSync(imagePath, Buffer.from([1, 2, 3]));
  return { dir, textFile, imagePath };
}

type Call = { url: string; method: string };

/** fetch falso: nenhuma chamada real à LinkedIn. */
function fakeFetch(getStatus: number, calls: Call[], postRes: Partial<{ status: number; id: string | null }> = {}) {
  return (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    calls.push({ url, method });
    if (url.includes("initializeUpload")) {
      return new Response(JSON.stringify({ value: { uploadUrl: "https://up.example/x", image: "urn:li:image:1" } }), { status: 200 });
    }
    if (method === "PUT") return new Response("", { status: 201 });
    if (method === "POST") {
      const status = postRes.status ?? 201;
      const headers: Record<string, string> = {};
      if (postRes.id !== null) headers["x-restli-id"] = postRes.id ?? URN;
      return new Response("", { status, headers });
    }
    return new Response("{}", { status: getStatus });
  }) as unknown as typeof fetch;
}

function base(textFile: string, imagePath: string | null, over: Record<string, unknown> = {}) {
  const entries: AvulsoLogEntry[] = [];
  const out: string[] = [];
  const err: string[] = [];
  return {
    entries,
    out,
    err,
    opts: {
      textFile,
      imagePath,
      dryRun: false,
      env: ENV,
      now: NOW,
      logPath: "x.jsonl",
      appendLog: (_p: string, e: AvulsoLogEntry) => entries.push(e),
      out: (l: string) => out.push(l),
      err: (l: string) => err.push(l),
      ...over,
    },
  };
}

describe("publish-linkedin-personal-avulso (#15748)", () => {
  it("dry-run não faz nenhuma chamada de rede nem grava log", async () => {
    const { textFile, imagePath } = setup();
    const calls: Call[] = [];
    const b = base(textFile, imagePath, { dryRun: true, fetchFn: fakeFetch(200, calls) });
    const code = await runAvulso(b.opts as never);
    assert.equal(code, EXIT.ok);
    assert.equal(calls.length, 0);
    assert.equal(b.entries.length, 0);
    assert.match(b.out.join("\n"), /dry-run/);
  });

  it("publica texto + imagem e loga URN/URL; 403 na leitura vira unverifiable, não falha", async () => {
    const { textFile, imagePath } = setup();
    const calls: Call[] = [];
    const b = base(textFile, imagePath, { fetchFn: fakeFetch(403, calls) });
    const code = await runAvulso(b.opts as never);
    assert.equal(code, EXIT.ok);
    assert.equal(b.entries.length, 1);
    const e = b.entries[0];
    assert.equal(e.outcome, "published");
    assert.equal(e.post_urn, URN);
    assert.equal(e.post_url, `https://www.linkedin.com/feed/update/${URN}/`);
    assert.equal(e.image_used, true);
    assert.equal(e.verify?.state, "unverifiable");
    assert.match(b.err.join("\n"), /NÃO relido/);
    assert.ok(calls.some((c) => c.method === "GET" && c.url.endsWith(encodeURIComponent(URN))));
  });

  it("leitura 200 marca verified", async () => {
    const { textFile } = setup();
    const b = base(textFile, null, { fetchFn: fakeFetch(200, []) });
    assert.equal(await runAvulso(b.opts as never), EXIT.ok);
    assert.equal(b.entries[0].verify?.state, "verified");
    assert.equal(b.entries[0].image_used, false);
  });

  it("5xx no POST é ambíguo (exit 5) e fica no log", async () => {
    const { textFile } = setup();
    const b = base(textFile, null, { fetchFn: fakeFetch(200, [], { status: 502 }) });
    assert.equal(await runAvulso(b.opts as never), EXIT.ambiguous);
    assert.equal(b.entries[0].outcome, "send_unknown");
  });

  it("4xx no POST falha antes do envio (exit 4)", async () => {
    const { textFile } = setup();
    const b = base(textFile, null, { fetchFn: fakeFetch(200, [], { status: 422 }) });
    assert.equal(await runAvulso(b.opts as never), EXIT.beforeSend);
    assert.equal(b.entries[0].outcome, "failed_before_send");
  });

  it("sem token: exit 3 e nenhuma rede", async () => {
    const { textFile } = setup();
    const calls: Call[] = [];
    const b = base(textFile, null, { env: {}, fetchFn: fakeFetch(200, calls) });
    assert.equal(await runAvulso(b.opts as never), EXIT.unavailable);
    assert.equal(calls.length, 0);
  });

  it("entrada inválida: texto vazio, longo, imagem inexistente ou extensão errada", () => {
    const { dir, textFile, imagePath } = setup();
    const empty = join(dir, "e.txt");
    writeFileSync(empty, "  \n");
    assert.equal(loadInputs(empty, null).ok, false);
    const long = join(dir, "l.txt");
    writeFileSync(long, "a".repeat(MAX_TEXT_CHARS + 1));
    assert.equal(loadInputs(long, null).ok, false);
    assert.equal(loadInputs(textFile, join(dir, "nao.png")).ok, false);
    const bad = join(dir, "x.bmp");
    writeFileSync(bad, "x");
    assert.equal(loadInputs(textFile, bad).ok, false);
    assert.equal(loadInputs(textFile, imagePath).ok, true);
  });

  it("verifyPersonalPost: 404 é unknown e erro de rede não lança", async () => {
    const a = { accessToken: "t", apiVersion: "202610", postUrn: URN };
    const r404 = await verifyPersonalPost({ ...a, fetchFn: fakeFetch(404, []) as never });
    assert.equal(r404.state, "unknown");
    const rNet = await verifyPersonalPost({ ...a, fetchFn: (async () => { throw new Error("boom"); }) as never });
    assert.equal(rNet.state, "unknown");
  });
});
