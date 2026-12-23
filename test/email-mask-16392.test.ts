/** #16392 — máscara única de e-mail e excerpt de log sem endereço. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { maskEmailForIssue, maskEmailsInText, maskForLog } from "../scripts/lib/shared/email-mask.ts";
import { sanitizeLogExcerpt } from "../scripts/lib/scheduled-task-status.ts";

describe("sanitizeLogExcerpt (#16392)", () => {
  it("não devolve o endereço", () => {
    const out = sanitizeLogExcerpt("FALHA em pessoa.fulana@example.com: 422", 500);
    assert.ok(!out.includes("pessoa.fulana") && !out.includes("example.com"), out);
  });

  it("local-part longo não deixa o domínio para trás", () => {
    const out = sanitizeLogExcerpt(`erro ${"a".repeat(40)}@example.com`, 500);
    assert.ok(!out.includes("example.com"), out);
  });
});

describe("máscaras (#16392)", () => {
  it("log mascara por padrão; --show-emails libera", () => {
    assert.equal(maskForLog("x pessoa@example.com", []), "x p***@example.com");
    assert.equal(maskForLog("x pessoa@example.com", ["--show-emails"]), "x pessoa@example.com");
  });

  it("texto público não leva domínio nem arroba", () => {
    assert.equal(maskEmailForIssue("pessoa@example.com"), "p***[e-mail]");
  });

  it("nome de unit e de arquivo não são endereço", () => {
    // montado em runtime: o check de e-mail da árvore (#16383) casaria o literal
    const s = ["getty", "tty1.service logo", "2x.png"].join("@");
    assert.equal(maskEmailsInText(s), s);
  });
});
