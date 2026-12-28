/**
 * test/memory-guard-16803.test.ts (#16803, passo 3)
 *
 * Regressão da queda de 24/12/2026: nada lia `/proc/meminfo` antes de abrir
 * onda no `/diaria-overnight`, e uma medição boa liberaria a onda inteira (cada
 * unidade rodava um `tsc` de quase 4 GiB). Roda igual em Windows e Linux (leitura
 * injetada; só o smoke do CLI depende da plataforma).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  computeSlots,
  DEFAULT_MIN_AVAILABLE_GB,
  ENV_MIN_AVAILABLE_GB,
  evaluateMemory,
  heavyPendingBytes,
  parseMeminfo,
  resolveMinAvailableBytes,
  resolveUnitsInFlight,
} from "../scripts/lib/memory-guard.ts";
import { runMemoryGuard } from "../scripts/check-memory-guard.ts";

const GIB = 1024 * 1024 * 1024;
const KIB_PER_GIB = 1024 * 1024;

const meminfo = (availableGib: number, eol = "\n") =>
  [
    `MemTotal:       ${29 * KIB_PER_GIB} kB`,
    `MemFree:          ${KIB_PER_GIB / 4} kB`,
    `MemAvailable:   ${Math.round(availableGib * KIB_PER_GIB)} kB`,
    "SwapFree:              0 kB",
    "",
  ].join(eol);

function run(source: string | Error, args: Record<string, string> = {}, env: Record<string, string> = {}, scopes: string | Error = "") {
  const logs: string[] = [];
  const warns: string[] = [];
  const code = runMemoryGuard(args, env, {
    readMeminfo: () => {
      if (source instanceof Error) throw source;
      return source;
    },
    readHeavyScopes: () => {
      if (scopes instanceof Error) throw scopes;
      return scopes;
    },
    log: (m) => logs.push(m),
    warn: (m) => warns.push(m),
    now: () => new Date("2026-12-24T14:40:00Z"),
  });
  assert.equal(logs.length, 1, "stdout é sempre uma linha JSON");
  return { code, record: JSON.parse(logs[0]!), warns: warns.join("\n") };
}

test("parseMeminfo: MemAvailable (não MemFree), MemTotal e SwapFree em bytes, com LF ou CRLF", () => {
  for (const eol of ["\n", "\r\n"]) {
    assert.deepEqual(parseMeminfo(meminfo(9, eol)), {
      availableBytes: 9 * GIB,
      totalBytes: 29 * GIB,
      swapFreeBytes: 0,
    });
  }
});

test("parseMeminfo: sem MemAvailable legível é null, nunca zero", () => {
  for (const text of ["", "MemTotal: 100 kB\nMemFree: 50 kB\n", "MemAvailable: abc kB\n", "MemAvailable: 100\n"]) {
    assert.equal(parseMeminfo(text), null);
  }
});

test("parseMeminfo: MemTotal e SwapFree ausentes não invalidam a leitura", () => {
  assert.deepEqual(parseMeminfo("MemAvailable: 1024 kB\n"), {
    availableBytes: 1024 * 1024,
    totalBytes: null,
    swapFreeBytes: null,
  });
});

test("computeSlots: reserva de 4 GiB, 4 GiB por unidade, desconta as em voo, mínimo 0", () => {
  assert.equal(computeSlots(7.4 * GIB, 0), 0);
  assert.equal(computeSlots(8 * GIB, 0), 1);
  assert.equal(computeSlots(12 * GIB - 1, 0), 1);
  assert.equal(computeSlots(24 * GIB, 0), 5);
  assert.equal(computeSlots(24 * GIB, 3), 2);
  assert.equal(computeSlots(24 * GIB, 8), 0);
  assert.equal(computeSlots(1 * GIB, 0), 0);
});

test("evaluateMemory: no limiar é ok, um byte abaixo é low, sem vaga é sem-vaga", () => {
  const at = (availableBytes: number, inFlight = 0) =>
    evaluateMemory({ availableBytes, totalBytes: null, swapFreeBytes: null }, 8 * GIB, inFlight);
  assert.equal(at(8 * GIB), "ok");
  assert.equal(at(8 * GIB - 1), "low");
  assert.equal(at(9 * GIB, 1), "sem-vaga");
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

test("resolveUnitsInFlight: ausente é null com aviso; inválido é erro, nunca 0", () => {
  const none = resolveUnitsInFlight({});
  assert.equal(none.unitsInFlight, null);
  assert.equal(none.warnings.length, 1);
  assert.equal(none.error, undefined);
  assert.deepEqual(resolveUnitsInFlight({ "units-in-flight": "3" }), { unitsInFlight: 3, warnings: [] });
  for (const bad of ["-1", "1.5", "abc", "", "true"]) {
    const r = resolveUnitsInFlight({ "units-in-flight": bad });
    assert.equal(r.unitsInFlight, null);
    assert.match(r.error ?? "", /inválido/, JSON.stringify(bad));
  }
});

test("runMemoryGuard: sem --units-in-flight avisa e grava null", () => {
  const r = run(meminfo(24));
  assert.equal(r.code, 0);
  assert.equal(r.record.units_in_flight, null);
  assert.equal(r.record.vagas, 5);
  assert.match(r.warns, /sem --units-in-flight/);
});

test("runMemoryGuard: --units-in-flight inválido recusa com 1 e motivo na linha JSON", () => {
  const r = run(meminfo(24), { "units-in-flight": "abc" });
  assert.equal(r.code, 1);
  assert.equal(r.record.veredito, "flag-invalida");
  assert.equal(r.record.vagas, null);
  assert.match(r.record.motivo, /units-in-flight=abc inválido/);
});

test("runMemoryGuard: nome de flag desconhecido avisa", () => {
  const r = run(meminfo(24), { "unit-in-flight": "3", "units-in-flight": "0" });
  assert.match(r.warns, /flag desconhecida --unit-in-flight/);
  assert.doesNotMatch(run(meminfo(24), { "units-in-flight": "0" }).warns, /desconhecida/);
});

test("runMemoryGuard: 0 com folga, com registro completo para o memory_checks", () => {
  const ok = run(meminfo(24), { "units-in-flight": "2" });
  assert.equal(ok.code, 0);
  assert.deepEqual(ok.record, {
    at: "2026-12-24T14:40:00.000Z",
    veredito: "ok",
    mem_available_gib: 24,
    swap_free_gib: 0,
    min_available_gib: 8,
    units_in_flight: 2,
    heavy_pending_gib: 0,
    vagas: 3,
  });
  assert.match(ok.warns, /MemAvailable 24\.00 GiB.*SwapFree 0\.00 GiB.*vagas: 3/);
});

test("runMemoryGuard: 1 abaixo do limiar, duas casas para não parecer no limite", () => {
  const low = run(meminfo(7.96));
  assert.equal(low.code, 1);
  assert.equal(low.record.veredito, "low");
  assert.match(low.warns, /memória BAIXA: MemAvailable 7\.96 GiB.*medir de novo/);
  assert.equal(run(meminfo(9), { "min-available-gb": "999" }).code, 1);
  assert.equal(run(meminfo(9), {}, { [ENV_MIN_AVAILABLE_GB]: "12" }).code, 1);
});

test("runMemoryGuard: acima do limiar e sem vaga também é 1, com mensagem própria", () => {
  const r = run(meminfo(9), { "units-in-flight": "1" });
  assert.equal(r.code, 1);
  assert.equal(r.record.veredito, "sem-vaga");
  assert.equal(r.record.vagas, 0);
  assert.match(r.warns, /sem vaga para outra unidade \(1 em voo\)/);
  assert.doesNotMatch(r.warns, /memória BAIXA/);
});

test("runMemoryGuard: limiar >= MemTotal avisa, sem trocar o valor", () => {
  const r = run(meminfo(9), { "min-available-gb": "999" });
  assert.equal(r.code, 1);
  assert.equal(r.record.min_available_gib, 999);
  assert.match(r.warns, /limiar >= MemTotal/);
  assert.doesNotMatch(run(meminfo(9)).warns, /MemTotal/);
});

test("runMemoryGuard: plataforma sem /proc ou leitura sem MemAvailable sai 2", () => {
  const noProc = run(Object.assign(new Error("ENOENT: /proc/meminfo"), { code: "ENOENT" }));
  assert.equal(noProc.code, 2);
  assert.match(noProc.warns, /ENOENT/);
  assert.equal(noProc.record.veredito, "unknown");
  assert.equal(noProc.record.vagas, null);
  assert.equal(run("MemTotal: 100 kB\n").code, 2);
});

function cli(minGb: string) {
  const script = fileURLToPath(new URL("../scripts/check-memory-guard.ts", import.meta.url));
  return spawnSync(process.execPath, ["--import", "tsx", script, "--min-available-gb", minGb], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    encoding: "utf8",
  });
}
const hasProc = existsSync("/proc/meminfo");

test("CLI: --min-available-gb 999999 recusa onde há /proc/meminfo e sai 2 onde não há", () => {
  const r = cli("999999");
  assert.equal(r.status, hasProc ? 1 : 2, r.stderr);
  assert.equal(JSON.parse(r.stdout).veredito, hasProc ? "low" : "unknown");
});

test("CLI: --min-available-gb 0 lê o /proc/meminfo real e decide pelas vagas", { skip: !hasProc }, () => {
  const r = cli("0");
  const record = JSON.parse(r.stdout);
  assert.ok(record.mem_available_gib > 0);
  assert.equal(r.status, record.vagas > 0 ? 0 : 1, r.stderr);
});

test("SKILL do overnight: exit 1 é esperar, com teto, e conta todo despacho", () => {
  const skill = readFileSync(new URL("../.claude/skills/diaria-overnight/SKILL.md", import.meta.url), "utf8");
  const line = skill.split("\n").find((l) => l.includes("scripts/check-memory-guard.ts"));
  assert.ok(line, "SKILL.md não cita o guard de memória");
  for (const trecho of [
    "--units-in-flight N",
    "fixer, retomada e re-despacho",
    "`exit 1` = esperar e medir de novo antes de despachar; sozinho não encerra a rodada",
    "`exit 137` (falta de memória) é tratado como `exit 1`",
    "conta para o teto de 6",
    'sem a linha, entra em `memory_checks` como `{at, veredito: "exit-137"}`',
    "`exit 1` sem ela",
    "6 medições baixas seguidas",
    'preempted_by: "memoria"',
    "memory_checks",
    "vagas",
  ]) {
    assert.ok(line.includes(trecho), `SKILL.md sem: ${trecho}`);
  }
  assert.match(skill, /"memory_checks": \[\]/);
});

for (const nome of ["diaria-develop", "diaria-continuo"]) {
  test(`SKILL ${nome}: cita o guard de memória no despacho, com o exit 2 do Windows`, () => {
    const skill = readFileSync(new URL(`../.claude/skills/${nome}/SKILL.md`, import.meta.url), "utf8").replace(/\s+/g, " ");
    const inicio = skill.indexOf("**Guard de memória antes de todo despacho (#16803):**");
    assert.ok(inicio >= 0, "SKILL.md não cita o guard de memória");
    const trecho = skill.slice(inicio, inicio + 1500);
    for (const s of [
      "scripts/check-memory-guard.ts --units-in-flight N",
      "`memory_checks`",
      "`exit 1` (ou 137) = não despachar agora",
      "`exit 2` (`unknown`, o normal no Windows",
      "não mede e não barra",
      "`.claude/skills/diaria-overnight/SKILL.md`",
    ]) {
      assert.ok(trecho.includes(s), `SKILL.md sem: ${s}`);
    }
    assert.ok(
      skill.slice(inicio, inicio + 2000).includes("sem nenhuma em voo, após `sleep 600` em `run_in_background: true`"),
      "sem unidade em voo, a nova medição precisa de um gatilho",
    );
  });
}

test("SKILL diaria-continuo: a espera por memória não passa pelo corte de 4h do wake ocioso", () => {
  const skill = readFileSync(new URL("../.claude/skills/diaria-continuo/SKILL.md", import.meta.url), "utf8").replace(/\s+/g, " ");
  assert.ok(
    skill.includes(
      "dormir como no passo 6, mas o corte de 4h do wake ocioso NÃO vale para esta espera: ao acordar, checar a colisão editorial, medir de novo e, com `exit 0`, voltar ao passo 1.",
    ),
  );
});

const scope = (state: string, max: number | string, current: number | string) =>
  `MemoryCurrent=${current}\nMemoryMax=${max}\nActiveState=${state}\n`;

test("heavyPendingBytes: o que falta até o teto, o maior entre os scopes e nunca a soma (#16847)", () => {
  assert.equal(heavyPendingBytes(""), 0);
  assert.equal(heavyPendingBytes(scope("active", 10 * GIB, 3 * GIB)), 7 * GIB);
  assert.equal(heavyPendingBytes(`${scope("active", 10 * GIB, 9 * GIB)}\n${scope("active", 6 * GIB, 4096)}`), 6 * GIB - 4096);
  assert.equal(heavyPendingBytes(scope("active", 10 * GIB, "[not set]")), 10 * GIB);
  assert.equal(heavyPendingBytes(scope("active", 2 * GIB, 3 * GIB)), 0);
  assert.equal(heavyPendingBytes(scope("inactive", 10 * GIB, 0)), 0);
  assert.equal(heavyPendingBytes(scope("active", "infinity", 0)), 0);
});

test("runMemoryGuard: recorte que ainda vai subir tira vagas (cenário da #16847)", () => {
  const sem = run(meminfo(23), { "units-in-flight": "0" });
  assert.equal(sem.record.vagas, 4);
  const com = run(meminfo(23), { "units-in-flight": "0" }, {}, scope("active", 10 * GIB, GIB / 2));
  assert.equal(com.record.vagas, 2);
  assert.equal(com.record.heavy_pending_gib, 9.5);
  const cheio = run(meminfo(14), { "units-in-flight": "0" }, {}, scope("active", 10 * GIB, 0));
  assert.equal(cheio.code, 1);
  assert.equal(cheio.record.veredito, "sem-vaga");
  assert.match(cheio.warns, /run-heavy ainda pode pedir 10 GiB/);
});

test("runMemoryGuard: systemctl que falha avisa e não barra", () => {
  const r = run(meminfo(23), { "units-in-flight": "0" }, {}, new Error("Failed to connect to bus"));
  assert.equal(r.code, 0);
  assert.equal(r.record.vagas, 4);
  assert.match(r.warns, /não li os scopes do run-heavy.*bus/);
  assert.equal(r.record.heavy_pending_gib, null); // não mediu, diferente de 0 (#16960)
});

test("worker do contínuo confere o typecheck pelo run-heavy antes do gh pr create (#16960)", () => {
  const skill = readFileSync(new URL("../hermes/skills/hermes-diaria-continuo/SKILL.md", import.meta.url), "utf8");
  for (const trecho of [
    "-- npx tsx scripts/check-pr-create-typecheck.ts",
    "-- é npx tsx scripts/typecheck-ratchet.ts",
    "exit 69, 75 ou timeout",
    "`exit 1` com a linha JSON, ou `137`",
    "`1` sem a linha\nJSON (não mediu) → seguir",
  ]) {
    assert.ok(skill.includes(trecho), `SKILL.md sem: ${trecho}`);
  }
});

for (const [nome, dir] of [
  ["diaria-overnight", "overnight"],
  ["diaria-develop", "develop"],
  ["diaria-continuo", "continuo"],
] as const) {
  test(`SKILL ${nome}: guard roda com --plan e explica a contagem (#17225)`, () => {
    const skill = readFileSync(new URL(`../.claude/skills/${nome}/SKILL.md`, import.meta.url), "utf8").replace(/\s+/g, " ");
    assert.ok(skill.includes(`scripts/check-memory-guard.ts --units-in-flight N --plan data/${dir}/{AAMMDD}{sufixo}/plan.json`));
    assert.ok(!skill.includes("A linha JSON do stdout vai inteira para"), "ainda manda copiar à mão");
    assert.ok(skill.includes('`source: "record-overnight-wave"`'));
  });
}
