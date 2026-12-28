/**
 * #17524: registro de exclusões ausente com o sinal presente (sync do Drive que
 * não chegou) interrompe, em vez de valer como "ninguém pediu exclusão".
 */
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendForgetRequest,
  forgetSignalPath,
  hasForgetRequest,
  loadForgetGuard,
  removeForgetRequest,
  splitForgotten,
} from "../scripts/lib/lgpd-forget-ledger.ts";

const EMAIL = "pessoa@example.com";
const KEY = "chave-de-teste";
const AT = "2026-12-28T00:00:00.000Z";

describe("sinal de existência do registro de exclusões (#17524)", () => {
  let dir: string;
  let ledger: string;
  let previousKey: string | undefined;
  beforeEach(() => {
    previousKey = process.env.LGPD_FORGET_KEY;
    process.env.LGPD_FORGET_KEY = KEY;
    dir = mkdtempSync(join(tmpdir(), "lgpd-signal-17524-"));
    ledger = join(dir, "lgpd", "forget-ledger.jsonl");
  });
  afterEach(() => {
    if (previousKey === undefined) delete process.env.LGPD_FORGET_KEY;
    else process.env.LGPD_FORGET_KEY = previousKey;
    rmSync(dir, { recursive: true, force: true });
  });

  it("sem registro e sem sinal, nada muda", () => {
    assert.equal(loadForgetGuard(ledger).size, 0);
    assert.equal(hasForgetRequest(ledger, EMAIL, KEY), false);
    assert.equal(existsSync(forgetSignalPath(ledger)), false);
  });

  it("o 1º pedido grava o sinal fora da pasta do registro, sem dado pessoal", () => {
    appendForgetRequest(ledger, EMAIL, KEY, AT, "teste");
    assert.equal(forgetSignalPath(ledger), join(dir, "lgpd-forget-ledger-existe.json"));
    assert.ok(!readFileSync(forgetSignalPath(ledger), "utf8").includes("@"));
  });

  it("pedido repetido repõe o sinal que faltava", () => {
    appendForgetRequest(ledger, EMAIL, KEY, AT, "teste");
    rmSync(forgetSignalPath(ledger));
    assert.equal(appendForgetRequest(ledger, EMAIL, KEY, AT, "teste"), false);
    assert.ok(existsSync(forgetSignalPath(ledger)));
  });

  it("sinal presente e registro ausente: o envio para com mensagem clara", () => {
    appendForgetRequest(ledger, EMAIL, KEY, AT, "teste");
    rmSync(join(dir, "lgpd"), { recursive: true });
    const missing = /registro de exclusões \(LGPD\) sumiu[\s\S]*sincroniz/;
    assert.throws(() => loadForgetGuard(ledger), missing);
    assert.throws(() => splitForgotten([EMAIL], (e) => e, () => loadForgetGuard(ledger)), missing);
    assert.throws(() => hasForgetRequest(ledger, EMAIL, KEY), missing);
    assert.throws(() => removeForgetRequest(ledger, EMAIL, KEY), missing);
    // Acrescentar criaria um registro novo, só com este pedido, e calaria o guard.
    assert.throws(() => appendForgetRequest(ledger, "outra@example.com", KEY, AT, "teste"), missing);
    assert.equal(existsSync(ledger), false);
  });

  it("registro que só existe como cópia de conflito do sync continua valendo", () => {
    appendForgetRequest(ledger, EMAIL, KEY, AT, "teste");
    renameSync(ledger, `${ledger}.conflict1`);
    assert.ok(loadForgetGuard(ledger).isForgotten(EMAIL));
  });

  it("sinal só como cópia de conflito e registro ausente: lança", () => {
    appendForgetRequest(ledger, EMAIL, KEY, AT, "teste");
    renameSync(forgetSignalPath(ledger), `${forgetSignalPath(ledger)}.conflict1`);
    rmSync(join(dir, "lgpd"), { recursive: true });
    assert.throws(() => loadForgetGuard(ledger), /sumiu/);
  });

  it("o conteúdo do sinal não depende de quando ou onde foi gravado", () => {
    appendForgetRequest(ledger, EMAIL, KEY, AT, "teste");
    assert.equal(readFileSync(forgetSignalPath(ledger), "utf8"), '{"v":1}\n');
  });

  it("registro esvaziado por retirada do pedido continua valendo", () => {
    appendForgetRequest(ledger, EMAIL, KEY, AT, "teste");
    assert.equal(removeForgetRequest(ledger, EMAIL, KEY), 1);
    assert.equal(loadForgetGuard(ledger).size, 0);
  });
});
