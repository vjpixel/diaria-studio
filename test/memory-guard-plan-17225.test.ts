/** #17225: a medição do guard não pode depender de cópia manual para o `plan.json`. */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runMemoryGuard } from "../scripts/check-memory-guard.ts";

function setup(t: TestContext, content?: string) {
  const dir = mkdtempSync(join(tmpdir(), "mem-plan-17225-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const plan = join(dir, "plan.json");
  if (content !== undefined) writeFileSync(plan, content);
  return plan;
}

function run(args: Record<string, string>, availableGib: number | null, env: Record<string, string> = {}) {
  const logs: string[] = [];
  const warns: string[] = [];
  const code = runMemoryGuard(args, env, {
    readMeminfo: () => {
      if (availableGib === null) throw new Error("ENOENT: /proc/meminfo");
      return `MemTotal: 30408704 kB\nMemAvailable: ${availableGib * 1024 * 1024} kB\n`;
    },
    readHeavyScopes: () => "",
    log: (m) => logs.push(m),
    warn: (m) => warns.push(m),
    now: () => new Date("2026-12-27T12:00:00Z"),
  });
  return { code, logs, warns: warns.join("\n") };
}

const checks = (plan: string) => JSON.parse(readFileSync(plan, "utf8")).memory_checks;

for (const [veredito, gib, inFlight, code] of [
  ["ok", 24, "0", 0],
  ["low", 4, "0", 1],
  ["sem-vaga", 9, "1", 1],
  ["unknown", null, "0", 2],
  ["flag-invalida", 24, "abc", 1],
] as const) {
  test(`--plan grava a medição ${veredito}, sem mudar stdout nem exit code`, (t) => {
    const anterior = { veredito: "ok" };
    const plan = setup(t, JSON.stringify({ issues: [1], memory_checks: [anterior] }));
    const args = { "units-in-flight": inFlight };
    const r = run({ ...args, plan }, gib);
    const semPlan = run(args, gib);
    assert.equal(r.code, code);
    assert.deepEqual(r.logs, semPlan.logs);
    assert.equal(r.warns, semPlan.warns, "gravação ok não avisa nada, nem flag desconhecida");
    const gravado = JSON.parse(readFileSync(plan, "utf8"));
    assert.deepEqual(gravado.issues, [1]);
    assert.deepEqual(gravado.memory_checks, [anterior, { ...JSON.parse(r.logs[0]!), source: "check-memory-guard" }]);
    assert.equal(gravado.memory_checks[1].veredito, veredito);
  });
}

test("--plan cria memory_checks quando falta", (t) => {
  const plan = setup(t, JSON.stringify({ issues: [] }));
  assert.equal(run({ "units-in-flight": "0", plan }, 24).code, 0);
  assert.equal(checks(plan).length, 1);
});

for (const [caso, content] of [
  ["ausente", undefined],
  ["ilegível", "{ truncado"],
  ["com memory_checks que não é array", '{"memory_checks":"x"}'],
  ["com raiz que não é objeto", "[]"],
] as const) {
  test(`--plan com plano ${caso}: avisa, não toca o arquivo e mantém o veredito`, (t) => {
    const plan = setup(t, content);
    for (const [gib, code] of [[24, 0], [4, 1]] as const) {
      const r = run({ "units-in-flight": "0", plan }, gib);
      assert.equal(r.code, code);
      assert.equal(r.logs.length, 1);
      assert.match(r.warns, /medição não gravada no plano/);
    }
    if (content === undefined) assert.equal(existsSync(plan), false);
    else assert.equal(readFileSync(plan, "utf8"), content);
  });
}

test("--plan com plano de overnight encerrado: avisa e não grava", (t) => {
  const rodada = join(dirname(setup(t)), "overnight", "261227");
  mkdirSync(rodada, { recursive: true });
  const plan = join(rodada, "plan.json");
  const content = JSON.stringify({ issues: [], ended_at: "2026-12-27T11:00:00Z" });
  writeFileSync(plan, content);
  for (const [gib, code] of [[24, 0], [4, 1]] as const) {
    const r = run({ "units-in-flight": "0", plan }, gib);
    assert.equal(r.code, code);
    assert.equal(r.logs.length, 1);
    assert.match(r.warns, /medição não gravada no plano: plano encerrado \(ended_at\); não copiar à mão/);
  }
  assert.equal(readFileSync(plan, "utf8"), content);
});

test("--plan sem caminho avisa e mantém o veredito", () => {
  const r = run({ "units-in-flight": "0", plan: "true" }, 24);
  assert.equal(r.code, 0);
  assert.match(r.warns, /--plan sem caminho/);
});

for (const [caso, args, env, grava] of [
  ["de outra sessão pela env", {}, { CLAUDE_CODE_SESSION_ID: "minha" }, false],
  ["de outra sessão por --session-id", { "session-id": "minha" }, {}, false],
  ["desta sessão", {}, { CLAUDE_CODE_SESSION_ID: "dona" }, true],
  ["com dono e sessão desconhecida", {}, {}, true],
] as const) {
  test(`--plan ${caso} (#17287)`, (t) => {
    const original = JSON.stringify({ session_id: "dona", memory_checks: [] });
    const plan = setup(t, original);
    for (const [gib, code] of [[24, 0], [4, 1]] as const) {
      writeFileSync(plan, original);
      const r = run({ "units-in-flight": "0", ...args, plan }, gib, env);
      assert.equal(r.code, code);
      assert.equal(r.logs.length, 1);
      assert.doesNotMatch(r.warns, /flag desconhecida/);
      if (grava) {
        assert.equal(checks(plan).length, 1);
        assert.doesNotMatch(r.warns, /não gravada/);
        assert.equal(/sem conferir o dono/.test(r.warns), Object.keys(env).length === 0);
      } else {
        assert.equal(readFileSync(plan, "utf8"), original);
        assert.match(r.warns, /medição não gravada no plano: .*sessão dona, não desta \(minha\)/);
      }
    }
  });
}
