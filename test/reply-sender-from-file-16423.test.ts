/**
 * test/reply-sender-from-file-16423.test.ts (#16423)
 *
 * Regressão: nome, endereço e apelido do leitor vêm de arquivo, nunca da linha
 * de comando. O teste estático das instruções de agente está em
 * `no-sender-field-in-command-16423.test.ts`.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readCapturedSender, THREAD_ID_RE } from "../scripts/lib/captured-reply-lookup.ts";

const root = resolve(import.meta.dirname, "..");
const ERR = { category: "ortografico", location: "D2", description: "x", correct_value: "OpenAI", wrong_value: "OppenAI" };
/** Aspas, crase e cifrão no nome e no endereço. */
const FROM = "\"O'Neil \\\"Teste\\\" `id` $HOME\" <a$b`c@example.com>";

function setup(from: string = FROM) {
  const dir = mkdtempSync(join(tmpdir(), "reply-16423-"));
  const pass = join(dir, "captured-replies.json");
  writeFileSync(pass, JSON.stringify([{ thread_id: "18fabc", from, date: "2026-12-10T00:00:00Z" }]));
  return { dir, pass };
}

const run = (script: string, args: string[]) =>
  spawnSync(process.execPath, ["--import", "tsx", join(root, "scripts", script), ...args], { cwd: root, encoding: "utf8" });

describe("remetente lido da passada (#16423)", () => {
  it("render: o primeiro nome com apóstrofo chega intacto e crase/cifrão do resto não vazam", () => {
    const { pass } = setup("O'Neil `id` $HOME <a$b`c@example.com>");
    const r = run("render-clarice-quero-reply.ts", ["--in", pass, "--thread-id", "18fabc"]);
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.firstName, "O'Neil");
    assert.match(out.body, /^Olá, O'Neil!/);
    assert.doesNotMatch(out.body, /HOME|`/);
  });

  it("render: nome com aspas duplas internas vira saudação sem nome, sem erro", () => {
    const { pass } = setup();
    const r = run("render-clarice-quero-reply.ts", ["--in", pass, "--thread-id", "18fabc"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(JSON.parse(r.stdout).body, /^Olá!/);
  });

  it("raffle: endereço e apelido com aspas, crase e cifrão chegam intactos ao registro", () => {
    const { dir, pass } = setup();
    mkdirSync(join(dir, "261209", "_internal"), { recursive: true });
    writeFileSync(join(dir, "261209", "_internal", "intentional-error.json"), JSON.stringify(ERR));
    const reply = join(dir, "reply.txt");
    writeFileSync(reply, "O erro é OppenAI, o certo é OpenAI.");
    const nickname = join(dir, "apelido.txt");
    const apelido = "Zé \"$(x)\" `y` 'z'";
    writeFileSync(nickname, `${apelido}\n`);
    const registry = join(dir, "raffle-numbers.json");
    const r = run("raffle-reply-match.ts", [
      "--edition", "261209", "--edition-dir", join(dir, "261209"), "--reply-file", reply,
      "--jsonl", join(dir, "none.jsonl"), "--registry", registry,
      "--allocate", "--in", pass, "--thread-id", "18fabc", "--nickname-file", nickname,
    ]);
    assert.equal(r.status, 0, r.stderr);
    const [entry] = JSON.parse(readFileSync(registry, "utf8"));
    assert.equal(entry.email, "a$b`c@example.com");
    assert.equal(entry.nickname, apelido);
  });

  it("flags antigas saem com erro, nunca ignoradas", () => {
    assert.equal(run("render-clarice-quero-reply.ts", ["--display-from", "Ana <ana@example.com>"]).status, 2);
    assert.equal(
      run("raffle-reply-match.ts", ["--edition", "261209", "--reply-file", "x", "--email", "ana@example.com"]).status,
      2,
    );
  });

  it("thread-id fora do formato é recusado antes de abrir o arquivo", () => {
    for (const id of ["", "-x", "a b", "a;b", "$(x)", "a/b", "`a`"]) assert.equal(THREAD_ID_RE.test(id), false, id);
    assert.throws(() => readCapturedSender("/nao/existe.json", "a;b"), /formato de id de thread/);
    const { pass } = setup();
    assert.equal(run("render-clarice-quero-reply.ts", ["--in", pass, "--thread-id", "a;b"]).status, 2);
  });

  it("thread ausente, remetente sem endereço e endereço alheio no nome de exibição (recusado, #16426)", () => {
    assert.throws(() => readCapturedSender(setup().pass, "outra"), /sem remetente/);
    assert.throws(() => readCapturedSender(setup("Sem Endereço").pass, "18fabc"), /sem endereço/);
    assert.throws(() => readCapturedSender(setup('"<x@example.com>" <Real@Example.com>').pass, "18fabc"), /ambíguo/);
    assert.equal(readCapturedSender(setup('"Ana" <Real@Example.com>').pass, "18fabc").email, "real@example.com");
  });
});
