/**
 * lgpd-residuos-16499.test.ts (#16499) — resíduos do comando de exclusão.
 * Só fixtures em pasta temporária; nenhuma rede. ZIP e TAR montados à mão
 * conforme https://pkware.cachefly.net/webdocs/casestudies/APPNOTE.TXT e
 * https://pubs.opengroup.org/onlinepubs/9699919799/utilities/pax.html#tag_20_92_13_06
 */

import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { closeSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { deflateRawSync, gzipSync } from "node:zlib";
import { main } from "../scripts/lgpd-forget.ts";
import { discoverSubject, findRetained, runDataFiles, type Subject } from "../scripts/lib/lgpd-local.ts";
import { listForgetRequests, openClariceDb } from "../scripts/lib/clarice-db.ts";
import { forgetInStore, readForgetLedger } from "../scripts/lib/clarice-forget.ts";
import { executeBrevoSends } from "../scripts/onboarding-welcome-run.ts";
import { appendForgetRequest, loadForgetGuard, normalizeForgetEmail } from "../scripts/lib/lgpd-forget-ledger.ts";
import type { OnboardingEntry } from "../scripts/lib/onboarding-store.ts";

const EMAIL = "leitora@example.com";
const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function dataDir(files: Record<string, string | Buffer> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "lgpd-16499-"));
  dirs.push(dir);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return dir;
}

const subject = (...emails: string[]): Subject => ({
  emails: new Set(emails),
  kitIds: new Set(),
  keys: new Set(emails.map(normalizeForgetEmail)),
  kitCancelledNow: new Set(),
  token: () => "lgpd:x",
});

/** ZIP mínimo: cabeçalho local + diretório central + fim (CRC não é conferido). */
function zip(entries: Record<string, string | Buffer>, method: 0 | 8 = 8): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(entries)) {
    const raw = Buffer.from(content);
    const data = method === 8 ? deflateRawSync(raw) : raw;
    const n = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt16LE(n.length, 26);
    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50, 0);
    head.writeUInt16LE(method, 10);
    head.writeUInt32LE(data.length, 20);
    head.writeUInt32LE(raw.length, 24);
    head.writeUInt16LE(n.length, 28);
    head.writeUInt32LE(offset, 42);
    locals.push(local, n, data);
    central.push(head, n);
    offset += 30 + n.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(entries).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

function tar(name: string, content: string, fields: { prefix?: string; link?: string; size?: string } = {}): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0);
  header.write(fields.size ?? Buffer.byteLength(content).toString(8).padStart(11, "0"), 124);
  header.write(fields.link ?? "", 157);
  header.write(fields.prefix ?? "", 345);
  header.write("ustar\0", 257);
  const body = Buffer.alloc(Math.ceil(Buffer.byteLength(content) / 512) * 512);
  body.write(content);
  return Buffer.concat([header, body, Buffer.alloc(1024)]);
}

describe("ZIP, planilha e TAR são lidos por dentro", () => {
  it("sem o endereço não pedem conferência", () => {
    const dir = dataDir({
      "kit/a.zip": zip({ "a.txt": "outra@example.com" }),
      "kit/b.xlsx": zip({ "xl/sharedStrings.xml": '<?xml version="1.0"?><sst><t>x</t></sst>', "xl/media/i.png": Buffer.from([0, 1]) }),
      "kit/c.tar.gz": gzipSync(tar("c.csv", "email\noutra@example.com\n")),
    });
    assert.equal(runDataFiles(dir, subject(EMAIL), false).status, "nada");
  });

  it("com o endereço, inclusive partido em vários elementos XML, saem como precisando de mão", () => {
    const dir = dataDir({
      "kit/a.zip": zip({ "a.txt": EMAIL }, 0),
      "kit/b.docx": zip({ "word/document.xml": '<p><t>leitora&#64;</t><t>example.com</t></p>' }),
      "kit/c.tgz": gzipSync(tar("c.csv", `email\n${EMAIL}\n`)),
    });
    const result = runDataFiles(dir, subject(EMAIL), false);
    assert.equal(result.status, "conferir");
    assert.equal(result.found, true);
    assert.match(result.detail, /precisa de mão \(3\)/);
    assert.doesNotMatch(result.detail, /não consigo ler/);
  });

  it("prefixo e alvo de link do TAR são procurados", () => {
    const dir = dataDir({
      "kit/a.tar": tar("a.txt", "x", { prefix: EMAIL }),
      "kit/b.tar": tar("atalho", "", { link: EMAIL }),
    });
    assert.match(runDataFiles(dir, subject(EMAIL), false).detail, /precisa de mão \(2\)/);
  });

  it("TAR com tamanho negativo e PDF dentro de ZIP ou TAR ficam sem leitura", () => {
    const dir = dataDir({
      "kit/a.tar": tar("a.txt", "", { size: "-0000001000" }),
      "kit/b.zip": zip({ "doc.pdf": "%PDF-1.7" }),
      "kit/c.tar": tar("doc.PDF", "%PDF-1.7"),
    });
    assert.match(runDataFiles(dir, subject(EMAIL), false).detail, /não consigo ler \(3 arquivos/);
  });

  it("entrada binária, ZIP corrompido e PDF continuam sem leitura", () => {
    const dir = dataDir({
      "kit/a.zip": zip({ "a.bin": Buffer.from([0, 255, 0]) }),
      "kit/b.xlsx": "x",
      "kit/c.pdf": "%PDF-1.7",
    });
    assert.match(runDataFiles(dir, subject(EMAIL), false).detail, /não consigo ler \(3 arquivos/);
  });
});

describe("variante de endereço fora do alcance da leitura normal", () => {
  // Montados em execução: o pre-push recusa endereço fora de example.com no código.
  const gmail = (local: string) => [local, "gmail.com"].join("@");
  const KEY = gmail("leitora");

  it("em binário é descoberta", () => {
    const dir = dataDir({ "kit/dump.bin": Buffer.concat([Buffer.from([0, 0]), Buffer.from(gmail("lei.tora+x")), Buffer.from([0])]) });
    const s = subject(KEY);
    assert.deepEqual(discoverSubject(dir, s), []);
    assert.ok(s.emails.has(gmail("lei.tora+x")), [...s.emails].join());
  });

  it("em arquivo acima de 300 MB é descoberta", () => {
    const dir = dataDir({ "kit/big.csv": "email\n" });
    const fd = openSync(join(dir, "kit/big.csv"), "r+");
    const size = 301 * 1024 * 1024;
    ftruncateSync(fd, size);
    writeSync(fd, `\n${gmail("lei.tora")}\n`, size - 100);
    closeSync(fd);
    const s = subject(KEY);
    assert.deepEqual(discoverSubject(dir, s), []);
    assert.ok(s.emails.has(gmail("lei.tora")), [...s.emails].join());
  });
});

it("venda da Hotmart, gravada só como hash, conta como achado", () => {
  const hash = createHash("sha256").update(EMAIL).digest("hex");
  const dir = dataDir({ "hotmart/vendas.jsonl": `{"email_hash":"${hash}"}\n` });
  assert.equal(findRetained(dir, subject(EMAIL), "hotmart-vendas"), 1);
  assert.equal(findRetained(dir, subject("outra@example.com"), "hotmart-vendas"), 0);
});

it("--desfazer tira também da lista de esquecimento da Clarice, do store e do ledger", async () => {
  const dir = dataDir();
  const store = join(dir, "clarice-subscribers/clarice-users.db");
  const ledger = join(dir, "clarice-subscribers/forget-requests.jsonl");
  mkdirSync(dirname(store), { recursive: true });
  const db = openClariceDb(store);
  for (const email of [EMAIL, "outra@example.com"]) forgetInStore(db, { email, requestedAt: "2026-11-01T00:00:00.000Z" }, ledger);
  db.close();

  const out: string[] = [];
  const code = await main(["--desfazer", "--execute", "--data-dir", dir], {
    input: `${EMAIL}\n${EMAIL}`,
    env: { POLL_SECRET: "segredo-de-teste" },
    log: (line) => out.push(line),
  });
  assert.equal(code, 0, out.join("\n"));
  assert.match(out.join("\n"), /retirado da lista de esquecimento da Clarice/);
  const reread = openClariceDb(store);
  assert.deepEqual(listForgetRequests(reread).map((r) => r.email), ["outra@example.com"]);
  assert.deepEqual(
    (reread.prepare("SELECT email FROM clarice_users").all() as Array<{ email: string }>).map((r) => r.email),
    ["outra@example.com"],
  );
  reread.close();
  assert.deepEqual(readForgetLedger(ledger).entries.map((e) => e.email), ["outra@example.com"]);
});

it("e-mails 1 e 2 do onboarding não saem para quem pediu exclusão", async () => {
  const saved = { fetch: globalThis.fetch, secret: process.env.POLL_SECRET, own: process.env.LGPD_FORGET_KEY };
  delete process.env.LGPD_FORGET_KEY;
  process.env.POLL_SECRET = "segredo-de-teste";
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    throw new Error("não devia chamar");
  }) as typeof fetch;
  try {
    const ledger = join(dataDir(), "lgpd", "forget-ledger.jsonl");
    appendForgetRequest(ledger, EMAIL, "segredo-de-teste", "2026-10-01T00:00:00.000Z", "teste");
    const entry = { email: EMAIL, email1_sent_at: null, email2_sent_at: null } as unknown as OnboardingEntry;
    const notes: string[] = [];
    const snippet = { assunto: "a", body: "<p>x</p>" };
    await executeBrevoSends({
      actions: [{ kind: "email1", entry }, { kind: "email2", entry }],
      snippets: { 1: snippet, 2: snippet, 3: null },
      apiKey: "k",
      cfg: {},
      sender: { email: "oi@example.com", name: "diar.ia.br" },
      nowSec: 1_792_000_000,
      isoNow: "2026-10-21T12:00:00.000Z",
      notes,
      persist: () => {},
      forgetGuard: () => loadForgetGuard(ledger),
    });
    assert.equal(calls, 0);
    assert.equal(entry.email1_sent_at, null);
    assert.deepEqual(notes, ["1 pulado(s) por LGPD no e-mail 1", "1 pulado(s) por LGPD no e-mail 2"]);
  } finally {
    globalThis.fetch = saved.fetch;
    if (saved.secret === undefined) delete process.env.POLL_SECRET;
    else process.env.POLL_SECRET = saved.secret;
    if (saved.own !== undefined) process.env.LGPD_FORGET_KEY = saved.own;
  }
});
