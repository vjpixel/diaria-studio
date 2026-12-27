/** #17213: `memory_checks` não pode depender de o coordenador copiar a linha do guard. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { withWaveMemoryCheck } from "../scripts/record-overnight-wave.ts";

const deps = (kb: number) => ({
  readMeminfo: () => `MemTotal: 33554432 kB\nMemAvailable: ${kb} kB\n`,
  readHeavyScopes: () => "",
  log: () => {},
  warn: () => {},
});

test("record-overnight-wave grava a medição em memory_checks, uma por onda", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "wave-mem-17213-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const plan = join(dir, "plan.json");
  writeFileSync(plan, JSON.stringify({ issues: [], memory_checks: [] }));
  const go = (units: string) =>
    spawnSync(
      process.execPath,
      ["--import", "tsx", "scripts/record-overnight-wave.ts", "--plan", plan, "--units", units],
      { cwd: fileURLToPath(new URL("..", import.meta.url)), encoding: "utf8" },
    );
  const read = () => JSON.parse(readFileSync(plan, "utf8")).memory_checks;

  assert.equal(go("1;2").status, 0);
  assert.equal(read().length, 1);
  assert.equal(read()[0].source, "record-overnight-wave");
  assert.ok(read()[0].veredito);

  assert.equal(go("1;2").status, 0, "onda repetida é no-op");
  assert.equal(read().length, 1);
  const third = go("3");
  assert.equal(third.status, 0);
  assert.match(third.stderr, /medição de memória: veredito=/);
  assert.doesNotMatch(third.stderr, /vagas:|mem-guard/);
  assert.equal(read().length, 2);
});

test("withWaveMemoryCheck: preserva as anteriores e não inventa vagas", () => {
  const next = withWaveMemoryCheck({ memory_checks: [{ veredito: "ok" }] }, deps(4 * 1024 * 1024));
  const [anterior, nova] = next.memory_checks as Record<string, unknown>[];
  assert.deepEqual(anterior, { veredito: "ok" });
  assert.equal(nova.veredito, "low");
  assert.equal(nova.mem_available_gib, 4);
  assert.equal(nova.units_in_flight, null);
  assert.equal(nova.vagas, null);
});

test("withWaveMemoryCheck: memory_checks malformado fica como está", () => {
  const plan = { memory_checks: "x" };
  assert.equal(withWaveMemoryCheck(plan, deps(1)), plan);
});

test("withWaveMemoryCheck: cria o array em plano sem a chave e grava unknown sem /proc", () => {
  const next = withWaveMemoryCheck(
    {},
    {
      ...deps(1),
      readMeminfo: () => {
        throw new Error("ENOENT");
      },
    },
  );
  const [nova] = next.memory_checks as Record<string, unknown>[];
  assert.equal(nova.veredito, "unknown");
  assert.equal(nova.mem_available_gib, null);
});
