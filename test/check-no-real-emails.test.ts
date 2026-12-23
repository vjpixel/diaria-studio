/** Regressão #16383: endereço fora da allowlist reprova em QUALQUER pasta. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findDisallowedEmails, maskEmail, scanTree } from "../scripts/check-no-real-emails.ts";
import { isAllowedEmail } from "../scripts/lib/email-allowlist.mjs";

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

  it("a mensagem não repete o endereço inteiro", () => {
    assert.ok(!maskEmail(REAL).includes("sintetica"));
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
    assert.deepEqual(scanTree(join(import.meta.dirname, "..")).map((f) => `${f.file}:${f.line}`), []);
  });
});

