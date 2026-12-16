import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXIT, findDuplicates, runAvulso, type AvulsoLogEntry } from "../scripts/publish-linkedin-personal-avulso.ts";

const NOW = new Date("2026-12-16T12:00:00Z");
const ENV = { LINKEDIN_PERSONAL_ACCESS_TOKEN: "tok", LINKEDIN_PERSONAL_PERSON_URN: "urn:li:person:abc123" };
const URN = "urn:li:share:123";

/** Dublê de fetch: nenhuma chamada real à LinkedIn. Conta os POSTs de criação. */
function fakeFetch(posts: { n: number }, postStatus = 201) {
  return (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    if (url.includes("initializeUpload")) {
      return new Response(JSON.stringify({ value: { uploadUrl: "https://up.example/x", image: "urn:li:image:1" } }), { status: 200 });
    }
    if (method === "PUT") return new Response("", { status: 201 });
    if (method === "POST") {
      posts.n++;
      return new Response("", { status: postStatus, headers: { "x-restli-id": URN } });
    }
    return new Response("{}", { status: 403 });
  }) as unknown as typeof fetch;
}

function setup(text = "Post de teste") {
  const dir = mkdtempSync(join(tmpdir(), "avulso-15812-"));
  const textFile = join(dir, "t.txt");
  writeFileSync(textFile, text);
  return { dir, textFile, logPath: join(dir, "log.jsonl") };
}

function opts(textFile: string, logPath: string, posts: { n: number }, over: Record<string, unknown> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    o: {
      textFile,
      imagePath: null,
      dryRun: false,
      env: ENV,
      now: NOW,
      fetchFn: fakeFetch(posts),
      logPath,
      out: (l: string) => out.push(l),
      err: (l: string) => err.push(l),
      ...over,
    } as never,
  };
}

describe("avulso: repetição de --publish (#15812)", () => {
  it("2º --publish com o mesmo texto, log real em disco: recusa com exit 6 e não cria post", async () => {
    const { textFile, logPath } = setup();
    const posts = { n: 0 };
    assert.equal(await runAvulso(opts(textFile, logPath, posts).o), EXIT.ok);
    assert.equal(posts.n, 1);
    const b = opts(textFile, logPath, posts);
    assert.equal(await runAvulso(b.o), EXIT.duplicate);
    assert.equal(posts.n, 1, "nenhum segundo POST");
    assert.match(b.err.join("\n"), /--repetir/);
  });

  it("--repetir libera o segundo envio", async () => {
    const { textFile, logPath } = setup();
    const posts = { n: 0 };
    await runAvulso(opts(textFile, logPath, posts).o);
    assert.equal(await runAvulso(opts(textFile, logPath, posts, { repeat: true }).o), EXIT.ok);
    assert.equal(posts.n, 2);
  });

  it("send_unknown (exit 5) também bloqueia o retry", async () => {
    const { textFile, logPath } = setup();
    const posts = { n: 0 };
    const first = opts(textFile, logPath, posts, { fetchFn: fakeFetch(posts, 502) });
    assert.equal(await runAvulso(first.o), EXIT.ambiguous);
    assert.equal(await runAvulso(opts(textFile, logPath, posts).o), EXIT.duplicate);
    assert.equal(posts.n, 1);
  });

  it("failed_before_send não bloqueia: nada foi criado", async () => {
    const { textFile, logPath } = setup();
    const posts = { n: 0 };
    assert.equal(await runAvulso(opts(textFile, logPath, posts, { fetchFn: fakeFetch(posts, 422) }).o), EXIT.beforeSend);
    assert.equal(await runAvulso(opts(textFile, logPath, posts).o), EXIT.ok);
  });

  it("imagem diferente não é repetição; mesma imagem é; texto diferente publica", async () => {
    const { dir, textFile, logPath } = setup("A");
    const img1 = join(dir, "1.png");
    const img2 = join(dir, "2.png");
    writeFileSync(img1, Buffer.from([1]));
    writeFileSync(img2, Buffer.from([2]));
    const posts = { n: 0 };
    await runAvulso(opts(textFile, logPath, posts, { imagePath: img1 }).o);
    assert.equal(await runAvulso(opts(textFile, logPath, posts, { imagePath: img2 }).o), EXIT.ok);
    assert.equal(await runAvulso(opts(textFile, logPath, posts, { imagePath: img2 }).o), EXIT.duplicate);
    const other = join(dir, "o.txt");
    writeFileSync(other, "B");
    assert.equal(await runAvulso(opts(other, logPath, posts).o), EXIT.ok);
  });

  it("dry-run avisa da repetição mas sai 0 e não toca a rede", async () => {
    const { textFile, logPath } = setup();
    const posts = { n: 0 };
    await runAvulso(opts(textFile, logPath, posts).o);
    const d = opts(textFile, logPath, posts, { dryRun: true });
    assert.equal(await runAvulso(d.o), EXIT.ok);
    assert.match(d.out.join("\n"), /seria recusado/);
    assert.equal(posts.n, 1);
  });

  it("log ilegível é fail-closed (exit 6), liberado por --repetir; linha corrompida é ignorada", async () => {
    const { textFile, logPath } = setup();
    const posts = { n: 0 };
    const boom = () => {
      throw new Error("EACCES");
    };
    assert.equal(await runAvulso(opts(textFile, logPath, posts, { readLog: boom }).o), EXIT.duplicate);
    assert.equal(posts.n, 0);
    assert.equal(await runAvulso(opts(textFile, logPath, posts, { readLog: boom, repeat: true }).o), EXIT.ok);
    appendFileSync(logPath, "{linha cortada\n");
    assert.equal(await runAvulso(opts(textFile, logPath, posts).o), EXIT.duplicate);
  });

  it("findDuplicates: entrada antiga sem image_sha256 casa só pelo texto", () => {
    const e = { text_sha256: "h", outcome: "published" } as AvulsoLogEntry;
    assert.equal(findDuplicates([e], "h", "img").length, 1);
    assert.equal(findDuplicates([e], "x", null).length, 0);
  });
});
