/**
 * raffle-numbers-lookup-14686.test.ts (#14686, item 2)
 *
 * Fixture sintética (nunca dados reais do sorteio): o mesmo número 10 em dois
 * ciclos, que foi o que tornou a busca manual ambígua na edição 261203.
 */

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lookupRaffleNumber, type RaffleEntry } from "../scripts/lib/raffle-numbers.ts";
import { runRaffleLookup } from "../scripts/raffle-numbers.ts";

const ENTRIES: RaffleEntry[] = [
  { cycle: "2610", email: "ana@example.com", nickname: "Ana Teste", number: 10, edition: "261020", issued_at: "2026-10-21T00:00:00Z" },
  { cycle: "2611", email: "bruno@example.com", nickname: "Bruno Teste", number: 10, edition: "261118", issued_at: "2026-11-19T00:00:00Z" },
  { cycle: "2611", email: "carla@example.com", number: 11, edition: "261119", issued_at: "2026-11-20T00:00:00Z" },
];

const dir = mkdtempSync(join(tmpdir(), "raffle-lookup-14686-"));
after(() => rmSync(dir, { recursive: true, force: true }));

function writeRegistry(name: string, content: string): string {
  const p = join(dir, name);
  writeFileSync(p, content);
  return p;
}

const registry = writeRegistry("ok.json", JSON.stringify(ENTRIES));

describe("lookupRaffleNumber (#14686)", () => {
  it("resolve pelo ciclo, não pelo número sozinho", () => {
    const r = lookupRaffleNumber(ENTRIES, "2611", 10);
    assert.equal(r.matches.length, 1);
    assert.equal(r.matches[0]!.email, "bruno@example.com");
    assert.deepEqual(r.otherCycles, ["2610"]);
  });

  it("número ausente no ciclo devolve vazio e aponta os outros ciclos", () => {
    const r = lookupRaffleNumber(ENTRIES, "2612", 10);
    assert.deepEqual(r.matches, []);
    assert.deepEqual(r.otherCycles, ["2610", "2611"]);
  });
});

describe("runRaffleLookup CLI (#14686)", () => {
  it("devolve o nome do dono do número no ciclo pedido", () => {
    const r = runRaffleLookup(["--cycle", "2611", "--number", "10", "--registry", registry]);
    assert.equal(r.code, 0);
    assert.match(r.stdout.join("\n"), /^Bruno Teste — bruno@example\.com \(ciclo 2611, número 10, acerto na edição 261118\)$/);
    assert.match(r.stderr.join("\n"), /também existe nos ciclos 2610/);
  });

  it("o mesmo número em outro ciclo devolve outra pessoa", () => {
    const r = runRaffleLookup(["--cycle", "2610", "--number", "10", "--registry", registry]);
    assert.equal(r.code, 0);
    assert.match(r.stdout[0]!, /^Ana Teste/);
  });

  it("sem apelido, o nome sai como o e-mail", () => {
    const r = runRaffleLookup(["--cycle", "2611", "--number", "11", "--registry", registry]);
    assert.equal(r.code, 0);
    assert.match(r.stdout[0]!, /^carla@example\.com — carla@example\.com/);
  });

  it("exige --cycle (o número se repete entre ciclos)", () => {
    const r = runRaffleLookup(["--number", "10", "--registry", registry]);
    assert.equal(r.code, 2);
    assert.match(r.stderr.join("\n"), /--cycle/);
  });

  it("rejeita ciclo e número malformados", () => {
    assert.equal(runRaffleLookup(["--cycle", "261203", "--number", "10", "--registry", registry]).code, 2);
    assert.equal(runRaffleLookup(["--cycle", "2613", "--number", "10", "--registry", registry]).code, 2);
    assert.equal(runRaffleLookup(["--cycle", "2611", "--number", "0", "--registry", registry]).code, 2);
    assert.equal(runRaffleLookup(["--cycle", "2611", "--number", "abc", "--registry", registry]).code, 2);
    assert.equal(runRaffleLookup(["--cycle", "2611", "--registry", registry]).code, 2);
  });

  it("número inexistente no ciclo sai 1 e lista onde ele existe", () => {
    const r = runRaffleLookup(["--cycle", "2612", "--number", "10", "--registry", registry]);
    assert.equal(r.code, 1);
    assert.match(r.stderr.join("\n"), /não encontrado no ciclo 2612.*ciclos: 2610, 2611/);
  });

  it("colisão no registro sai 1 listando as entradas", () => {
    const dup = writeRegistry(
      "dup.json",
      JSON.stringify([...ENTRIES, { ...ENTRIES[1]!, email: "dup@example.com", nickname: "Dup" }]),
    );
    const r = runRaffleLookup(["--cycle", "2611", "--number", "10", "--registry", dup]);
    assert.equal(r.code, 1);
    assert.match(r.stderr.join("\n"), /colisão: 2 entradas/);
    assert.match(r.stderr.join("\n"), /dup@example\.com/);
  });

  it("registro ausente sai 3", () => {
    const r = runRaffleLookup(["--cycle", "2611", "--number", "10", "--registry", join(dir, "nao-existe.json")]);
    assert.equal(r.code, 3);
  });

  it("registro corrompido sai 3, nunca 'não encontrado'", () => {
    const bad = writeRegistry("bad.json", "{ quebrado");
    assert.equal(runRaffleLookup(["--cycle", "2611", "--number", "10", "--registry", bad]).code, 3);
    const notArray = writeRegistry("obj.json", JSON.stringify({ foo: 1 }));
    assert.equal(runRaffleLookup(["--cycle", "2611", "--number", "10", "--registry", notArray]).code, 3);
  });

  it("--json emite o resultado estruturado", () => {
    const r = runRaffleLookup(["--cycle", "2611", "--number", "10", "--registry", registry, "--json"]);
    assert.equal(r.code, 0);
    const parsed = JSON.parse(r.stdout.join("\n"));
    assert.equal(parsed.matches[0].nickname, "Bruno Teste");
    assert.deepEqual(parsed.other_cycles, ["2610"]);
  });
});
