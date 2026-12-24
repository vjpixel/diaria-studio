/**
 * test/memory-guard-16803.test.ts (#16803, passo 3)
 *
 * Regressão da queda de 24/12/2026: nada lia `/proc/meminfo` antes de abrir
 * onda no `/diaria-overnight`. Roda igual em Windows e Linux (leitura
 * injetada; só o smoke do CLI depende da plataforma).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_MIN_AVAILABLE_GB,
  ENV_MIN_AVAILABLE_GB,
  evaluateMemory,
  parseMeminfo,
  resolveMinAvailableBytes,
} from "../scripts/lib/memory-guard.ts";
import { runMemoryGuard } from "../scripts/check-memory-guard.ts";

const GIB = 1024 * 1024 * 1024;
const KIB_PER_GIB = 1024 * 1024;

const meminfo = (availableGib: number, eol = "\n") =>
  [
    `MemTotal:       ${29 * KIB_PER_GIB} kB`,
    `MemFree:          ${KIB_PER_GIB / 4} kB`,
    `MemAvailable:   ${availableGib * KIB_PER_GIB} kB`,
    "SwapFree:              0 kB",
    "",
  ].join(eol);

function run(source: string | Error, args: Record<string, string> = {}, env: Record<string, string> = {}) {
  const logs: string[] = [];
  const warns: string[] = [];
  const code = runMemoryGuard(args, env, {
    readMeminfo: () => {
      if (source instanceof Error) throw source;
      return source;
    },
    log: (m) => logs.push(m),
    warn: (m) => warns.push(m),
  });
  return { code, logs, warns };
}

test("parseMeminfo: MemAvailable (não MemFree) e MemTotal em bytes, com LF ou CRLF", () => {
  for (const eol of ["\n", "\r\n"]) {
    assert.deepEqual(parseMeminfo(meminfo(9, eol)), { availableBytes: 9 * GIB, totalBytes: 29 * GIB });
  }
});

test("parseMeminfo: sem MemAvailable legível é null, nunca zero", () => {
  for (const text of ["", "MemTotal: 100 kB\nMemFree: 50 kB\n", "MemAvailable: abc kB\n", "MemAvailable: 100\n"]) {
    assert.equal(parseMeminfo(text), null);
  }
});

test("parseMeminfo: MemTotal ausente não invalida a leitura", () => {
  assert.deepEqual(parseMeminfo("MemAvailable: 1024 kB\n"), { availableBytes: 1024 * 1024, totalBytes: null });
});

test("evaluateMemory: no limiar é ok, um byte abaixo é low, leitura inválida é unknown", () => {
  const at = (availableBytes: number) => evaluateMemory({ availableBytes, totalBytes: null }, 8 * GIB);
  assert.equal(at(8 * GIB), "ok");
  assert.equal(at(8 * GIB - 1), "low");
  assert.equal(at(NaN), "unknown");
  assert.equal(at(-1), "unknown");
  assert.equal(evaluateMemory(null, 8 * GIB), "unknown");
});

test("resolveMinAvailableBytes: default 8, env vence default, flag vence env", () => {
  assert.equal(DEFAULT_MIN_AVAILABLE_GB, 8);
  assert.equal(resolveMinAvailableBytes({}, {}).minAvailableBytes, 8 * GIB);
  const env = { [ENV_MIN_AVAILABLE_GB]: "12" };
  assert.equal(resolveMinAvailableBytes({}, env).minAvailableBytes, 12 * GIB);
  assert.equal(resolveMinAvailableBytes({ "min-available-gb": "4" }, env).minAvailableBytes, 4 * GIB);
  assert.equal(resolveMinAvailableBytes({ "min-available-gb": "0" }, env).minAvailableBytes, 0);
});

test("resolveMinAvailableBytes: valor inválido avisa e cai no próximo nível", () => {
  for (const bad of ["abc", "-1", "", "true", "Infinity"]) {
    const r = resolveMinAvailableBytes({ "min-available-gb": bad }, { [ENV_MIN_AVAILABLE_GB]: "12" });
    assert.equal(r.minAvailableBytes, 12 * GIB, `flag ${JSON.stringify(bad)}`);
    assert.equal(r.warnings.length, 1);
  }
  const both = resolveMinAvailableBytes({ "min-available-gb": "x" }, { [ENV_MIN_AVAILABLE_GB]: "y" });
  assert.equal(both.minAvailableBytes, 8 * GIB);
  assert.equal(both.warnings.length, 2);
});

test("runMemoryGuard: 0 com folga, 1 abaixo do limiar, sempre mostrando MemAvailable", () => {
  const ok = run(meminfo(9));
  assert.equal(ok.code, 0);
  assert.match(ok.logs.join(), /MemAvailable 9\.0 GiB/);
  const low = run(meminfo(2));
  assert.equal(low.code, 1);
  assert.match(low.warns.join(), /MemAvailable 2\.0 GiB.*medir de novo/);
  assert.equal(run(meminfo(9), { "min-available-gb": "999" }).code, 1);
  assert.equal(run(meminfo(9), {}, { [ENV_MIN_AVAILABLE_GB]: "12" }).code, 1);
});

test("runMemoryGuard: plataforma sem /proc ou leitura sem MemAvailable sai 2", () => {
  const noProc = run(Object.assign(new Error("ENOENT: /proc/meminfo"), { code: "ENOENT" }));
  assert.equal(noProc.code, 2);
  assert.match(noProc.warns.join(), /ENOENT/);
  assert.equal(run("MemTotal: 100 kB\n").code, 2);
});

test("CLI: --min-available-gb 999999 recusa onde há /proc/meminfo e sai 2 onde não há", () => {
  const script = fileURLToPath(new URL("../scripts/check-memory-guard.ts", import.meta.url));
  const r = spawnSync(process.execPath, ["--import", "tsx", script, "--min-available-gb", "999999"], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    encoding: "utf8",
  });
  assert.equal(r.status, existsSync("/proc/meminfo") ? 1 : 2, r.stderr);
  assert.match(r.stderr, /\[mem-guard\]/);
});

test("SKILL do overnight chama o guard de memória junto do de disco", () => {
  const skill = readFileSync(new URL("../.claude/skills/diaria-overnight/SKILL.md", import.meta.url), "utf8");
  const line = skill.split("\n").find((l) => l.includes("scripts/check-memory-guard.ts"));
  assert.ok(line, "SKILL.md não cita o guard de memória");
  assert.match(line, /memory_checks/);
  assert.match(line, /units_in_flight/);
});
