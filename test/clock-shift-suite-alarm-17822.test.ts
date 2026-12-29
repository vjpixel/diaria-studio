/**
 * #17822 — alarme da suíte com relógio adiantado: falha plantada vira issue,
 * falha de infraestrutura não, e o workflow só adianta o passo dos testes.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse } from "yaml";
import { spawnSync } from "node:child_process";
import {
  buildFinding,
  buildIncompleteFinding,
  parseShardLog,
  PLANTED_FILE,
  raiseAlarm,
} from "../scripts/clock-shift-suite-alarm.ts";
import { formatAggregateSummary, suiteChildEnv } from "../scripts/run-tests.ts";
import { CLOCK_OFFSET_ENV, parseClockOffsetMs } from "../scripts/lib/test-suite-preload.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const summary = (fail: number) => formatAggregateSummary({ totalPass: 10, totalFail: fail, failedBatches: [] }, 1);

/** Log de shard com a saída REAL do `node:test` sobre o teste plantado. */
function plantedLog(): string {
  const realNow = Date.now() - parseClockOffsetMs(process.env[CLOCK_OFFSET_ENV]);
  const res = spawnSync(process.execPath, ["--import", "tsx", "--test", "--test-reporter=spec", PLANTED_FILE], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...suiteChildEnv(), [CLOCK_OFFSET_ENV]: "30", DIARIA_CLOCK_PLANT_BEFORE: String(realNow + 7 * 86_400_000) },
  });
  return `${res.stdout}\n${summary(1)}\n`;
}

describe("#17822 alarme do relógio adiantado", () => {
  it("a falha plantada é lida do log real e vira issue com prioridade", () => {
    const shard = parseShardLog(plantedLog());
    assert.equal(shard.fail, 1);
    assert.equal(shard.tests.length, 1, JSON.stringify(shard));
    assert.ok(shard.tests[0].startsWith(`${PLANTED_FILE}: falha plantada`), shard.tests[0]);
    const finding = buildFinding([shard, { fail: null, tests: [] }], "30", "http://run");
    assert.ok(finding);
    assert.match(finding.title, /Ensaio/);

    const calls: string[][] = [];
    const code = raiseAlarm(finding, ROOT, (args) => {
      calls.push(args);
      if (args[0] === "issue" && args[1] === "create") return { status: 0, stdout: "https://github.com/o/r/issues/7\n", stderr: "" };
      return { status: 0, stdout: "[]", stderr: "" };
    });
    assert.equal(code, 0);
    const create = calls.find((a) => a[1] === "create");
    assert.ok(create);
    const labels = create[create.indexOf("--label") + 1].split(",");
    for (const l of ["alarm", "alarm-acao", "bug", "P2"]) assert.ok(labels.includes(l), `${l} em ${labels}`);
  });

  it("falha real tem chave própria, distinta do ensaio", () => {
    const finding = buildFinding([{ fail: 1, tests: ["test/a.test.ts: x"] }], "30", "u");
    assert.match(finding!.fingerprint, /:falha$/);
    assert.match(finding!.body, /test\/a\.test\.ts: x/);
  });

  it("infraestrutura (sem resumo) e suíte verde não viram teste vencido", () => {
    const infra = parseShardLog("npm error code ECONNRESET\ntest at test/a.test.ts:1:1\n✖ x (1ms)\n");
    assert.equal(infra.fail, null);
    assert.equal(buildFinding([infra, parseShardLog(summary(0))], "30", "u"), null);
    assert.equal(buildFinding([], "30", "u"), null);
  });

  it("suíte que não terminou abre issue própria", () => {
    const green = parseShardLog(`ℹ cancelled 0\n${summary(0)}`);
    assert.equal(buildIncompleteFinding([green, green, green, green], 4, "u"), null);
    const cancelled = parseShardLog(`ℹ cancelled 1\n${summary(0)}`);
    const killed = parseShardLog(
      formatAggregateSummary({ totalPass: 1, totalFail: 0, failedBatches: ["batch 2/3"] }, 3),
    );
    const noSummary = parseShardLog("npm error\n");
    for (const bad of [cancelled, killed, noSummary]) {
      assert.equal(buildFinding([bad], "30", "u"), null);
      const finding = buildIncompleteFinding([green, green, green, bad], 4, "http://run");
      assert.match(finding!.fingerprint, /:incompleta$/);
      assert.match(finding!.body, /não terminou[\s\S]*http:\/\/run/);
    }
    assert.match(buildIncompleteFinding([green], 4, "u")!.body, /3 shard\(s\) sem log/);
    // falha de teste medida e nada cancelado: só "teste vencido"
    const red = parseShardLog(formatAggregateSummary({ totalPass: 1, totalFail: 1, failedBatches: ["batch 1/1"] }, 1));
    assert.equal(buildIncompleteFinding([red], 1, "u"), null);
  });

  it("offset_days inválido reprova no job `validar`, antes dos shards e sem alarme", { skip: process.platform === "win32" }, () => {
    const wf = parse(readFileSync(resolve(ROOT, ".github/workflows/weekly-clock-shift.yml"), "utf8"));
    const script = wf.jobs.validar.steps[0].run as string;
    const exit = (value: string) =>
      spawnSync("bash", ["-e", "-c", script], { encoding: "utf8", env: { PATH: process.env.PATH, OFFSET_DAYS: value } }).status;
    for (const ok of ["1", "30", "400"]) assert.equal(exit(ok), 0, ok);
    for (const bad of ["", "0", "-5", "1.5", "trinta", "30 "]) assert.equal(exit(bad), 1, JSON.stringify(bad));
    assert.equal(wf.jobs["test-shard"].needs, "validar");
    assert.match(wf.jobs.alarme.if, /needs\.validar\.result == 'success'/);
    assert.doesNotMatch(wf.jobs.validar.steps[0].env.OFFSET_DAYS, /inputs\.offset_days \|\| '30'/);
  });

  it("falha ao registrar a issue sai 1", () => {
    const finding = buildFinding([{ fail: 1, tests: [] }], "30", "u")!;
    assert.equal(raiseAlarm(finding, ROOT, () => ({ status: 1, stdout: "", stderr: "boom" })), 1);
  });

  it("workflow: só o npm test anda adiantado, com os mesmos shards do CI", () => {
    type Wf = {
      permissions: Record<string, string>;
      env?: Record<string, unknown>;
      jobs: Record<string, { env?: Record<string, unknown>; strategy?: { matrix: unknown }; steps: { id?: string; run?: string; env?: unknown }[] }>;
    };
    const load = (f: string) => parse(readFileSync(resolve(ROOT, ".github/workflows", f), "utf8")) as Wf;
    const wf = load("weekly-clock-shift.yml");
    assert.deepEqual(wf.jobs["test-shard"].strategy?.matrix, load("ci.yml").jobs["test-shard"].strategy?.matrix);
    const shifted = wf.jobs["test-shard"].steps.filter((s) => s.run?.includes(CLOCK_OFFSET_ENV));
    assert.deepEqual(shifted.map((s) => s.id), ["tests"]);
    assert.match(shifted[0].run!, /set -o pipefail[\s\S]*npm test 2>&1 \| tee/);
    assert.equal(JSON.stringify([wf.env, wf.jobs["test-shard"].env]).includes(CLOCK_OFFSET_ENV), false);
    // roda a suíte: precisa do Chrome do puppeteer (#9995)
    assert.equal("PUPPETEER_SKIP_DOWNLOAD" in (wf.jobs["test-shard"].env ?? {}), false);
    assert.deepEqual(wf.permissions, { contents: "read" });
  });
});
