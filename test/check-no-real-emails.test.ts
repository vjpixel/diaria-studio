/** Regressão #16383: endereço fora da allowlist reprova em QUALQUER pasta. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeAtSigns, findDisallowedEmails, runCheck, scanFiles, scanTree } from "../scripts/check-no-real-emails.ts";
import { isAllowedEmail } from "../scripts/lib/email-allowlist.mjs";
import { findPublicIps } from "../scripts/lib/public-ip-scan.ts";

// montados em runtime para não reprovar o próprio check
const at = String.fromCharCode(64);
const REAL = ["pessoa.sintetica", "provedor-qualquer.com.br"].join(at);
const GMAIL = ["pessoa.sintetica.16383", "gmail.com"].join(at);
const OK = ["leitor", "example.com"].join(at);

describe("check-no-real-emails (#16383)", () => {
  it("allowlist: fictício passa, desconhecido não", () => {
    assert.equal(isAllowedEmail(OK), true);
    assert.equal(isAllowedEmail(["leitor", "exemplo.com"].join(at)), true);
    // #16383: "exemplo..." só vale nos domínios listados, não como prefixo
    assert.equal(isAllowedEmail(["pessoa", "exemplo-empresa-qualquer.com.br"].join(at)), false);
    assert.equal(isAllowedEmail(REAL), false);
    assert.equal(isAllowedEmail(GMAIL), false); // provedor de consumo: só endereço exato
  });

  it("reprova em test/, fixtures, scripts/, docs/ e na raiz", () => {
    for (const file of ["test/a.test.ts", "test/fixtures/x.json", "scripts/a.ts", "docs/a.md", "x.json"]) {
      assert.deepEqual(findDisallowedEmails(file, `ok ${OK}\nruim ${REAL}`), [{ file, line: 2, email: REAL }]);
    }
  });

  it("#16513: endereço codificado em URL, escape ou entidade reprova", () => {
    const [local, domain] = REAL.split(at);
    const bs = String.fromCharCode(92);
    const pct = String.fromCharCode(37);
    const forms = [`${pct}40`, `${pct}2540`, `${bs}u0040`, `${bs}${bs}u0040`, `${bs}u{40}`, `${bs}x40`, "&#64;", "&#x40;", "&commat;"];
    for (const form of forms) {
      const found = findDisallowedEmails("x.json", `ok\nruim ${local}${form}${domain}`);
      assert.deepEqual(found, [{ file: "x.json", line: 2, email: REAL }], form);
    }
    assert.equal(decodeAtSigns(`${pct}41 ${bs}u0041 &#65;`), `${pct}41 ${bs}u0041 &#65;`);
    assert.deepEqual(findDisallowedEmails("x.json", `leitor${pct}40example.com`), []);
  });

  it("#16513: a saída traz só arquivo e linha", () => {
    const dir = mkdtempSync(join(tmpdir(), "emails-16513-"));
    try {
      writeFileSync(join(dir, "a.txt"), `x\n${REAL}\n`);
      const out: string[] = [];
      assert.equal(runCheck(dir, ["a.txt"], (m) => out.push(m)), 1);
      const text = out.join("\n");
      assert.match(text, /^  a\.txt:2$/m);
      for (const part of REAL.split(at)) assert.ok(!text.includes(part), part);
      assert.ok(!text.includes("pe***"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("scanTree lê os arquivos do disco", () => {
    const dir = mkdtempSync(join(tmpdir(), "emails-16383-"));
    try {
      mkdirSync(join(dir, "test"));
      writeFileSync(join(dir, "test", "a.ts"), `const x = "${GMAIL}";\n`);
      assert.equal(scanTree(dir, ["test/a.ts", "apagado.ts"]).length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a árvore do próprio repo passa", () => {
    const scan = scanFiles(join(import.meta.dirname, ".."));
    assert.deepEqual([...scan.findings, ...scan.ips].map((f) => `${f.file}:${f.line}`), []);
  });
});


describe("check-no-real-emails (#16432)", () => {
  it("lê arquivo com NUL e UTF-16, pula só binário conhecido", () => {
    const dir = mkdtempSync(join(tmpdir(), "emails-16432-"));
    try {
      writeFileSync(join(dir, "nul.ts"), `\u0000\nconst x = "${REAL}";\n`);
      writeFileSync(join(dir, "le.csv"), Buffer.from(`\ufeff${REAL}\n`, "utf16le"));
      writeFileSync(join(dir, "be.csv"), Buffer.from(`\ufeff${REAL}\n`, "utf16le").swap16());
      writeFileSync(join(dir, "sem-bom.csv"), Buffer.from(`${REAL}\n`, "utf16le"));
      writeFileSync(join(dir, "a.png"), REAL);
      const scan = scanFiles(dir, ["nul.ts", "le.csv", "be.csv", "sem-bom.csv", "a.png"]);
      assert.deepEqual(scan.findings.map((f) => f.file), ["nul.ts", "le.csv", "be.csv", "sem-bom.csv"]);
      assert.equal(scan.read, 4);
      assert.ok(scan.nulFiles.includes("nul.ts"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("imprime quantos leu e falha com zero", () => {
    const msgs: string[] = [];
    assert.equal(runCheck(tmpdir(), [], (m) => msgs.push(m)), 1);
    assert.match(msgs.join("\n"), /0 arquivo\(s\) lido/);
  });
  it("domínio registrável libera só o endereço exato", () => {
    for (const domain of ["email.com", "webmail.com", "clinica.med.br", "x.com"]) {
      assert.equal(isAllowedEmail(["pessoa.sintetica.16432", domain].join(at)), false, domain);
    }
    assert.equal(isAllowedEmail(["medico", "clinica.med.br"].join(at)), true);
  });
});

describe("IP público em test/ e scripts/ (#16383)", () => {
  // montados em runtime para não reprovar o próprio check
  const v4 = [45, 67, 89, 10].join(".");
  const v6 = ["2a00", "1450", "4001", "", "200e"].join(":");

  it("reprova IPv4 e IPv6 públicos", () => {
    for (const ip of [v4, v6]) {
      assert.deepEqual(findPublicIps("test/a.ts", `x\nIP ${ip}. Fim`), [{ file: "test/a.ts", line: 2, ip }]);
    }
    assert.equal(findPublicIps("scripts/a.ts", `http://${v4}/x`).length, 1);
  });

  it("aceita documentação, privado, exceção, versão e outras pastas", () => {
    const ok = "192.0.2.1 198.51.100.7 203.0.113.9 2001:db8::1 10.0.0.1 192.168.1.5 127.0.0.1 8.8.8.8";
    assert.deepEqual(findPublicIps("test/a.ts", ok), []);
    assert.deepEqual(findPublicIps("test/a.ts", `Chrome/${v4} pacote-x==${v4} 2026-09-07T10:13:27Z`), []);
    assert.deepEqual(findPublicIps("docs/a.md", v4), []);
  });

  const v6End = ["2a00", "1450", "", ""].join(":");
  for (const [nome, linha, ip] of [
    ["pontos escapados", `/${v4.replaceAll(".", "\\.")}/`, v4],
    ["caminho de URL", `https://example.com/ip/${v4}`, v4],
    ["depois de ==", `ip==${v4}`, v4],
    ["depois de _", `host_${v4}`, v4],
    ["IPv6 terminado em ::", `rede ${v6End}`, v6End],
    ["IPv6 colado a ip:", `ip:${v6}`, v6],
  ]) {
    it(`reprova: ${nome}`, () => {
      assert.deepEqual(findPublicIps("test/a.ts", linha).map((f) => f.ip), [ip]);
    });
  }

  for (const antes of ["version ", "versão ", "v ", "v. "]) {
    it(`aceita versão de quatro partes depois de "${antes}"`, () => {
      assert.deepEqual(findPublicIps("test/a.ts", `${antes}${v4}`), []);
    });
  }

  it("runCheck reprova sem repetir o IP", () => {
    const dir = mkdtempSync(join(tmpdir(), "ips-16383-"));
    try {
      mkdirSync(join(dir, "test"));
      writeFileSync(join(dir, "test", "a.ts"), `const ip = "${v4}";\n`);
      const msgs: string[] = [];
      assert.equal(runCheck(dir, ["test/a.ts"], (m) => msgs.push(m)), 1);
      assert.match(msgs.join("\n"), /test\/a\.ts:1/);
      assert.ok(!msgs.join("\n").includes(v4));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
