/** #17883 — encerrar o develop com issue pulada só por herança tem de reprovar. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  checkThreadReadFromPlan,
  recordThreadRead,
  type PlanWithThreadReads,
} from "../scripts/lib/develop-thread-read.ts";
import { classifyGate, GATES } from "../scripts/check-round-closing-gates.ts";

const inherited = (number: number) => ({
  number,
  status: "pulada",
  motivo: "nao-destravavel-na-sessao",
  exec_track_painel: "develop",
  source: "inherited-develop",
});

/** Plano em que TODAS as issues foram herdadas. */
const allInherited = (): PlanWithThreadReads => ({
  started_at: "2027-01-05T10:00:00-03:00",
  session_id: "sessao-atual",
  goal: { target_set: [1, 2, 3] },
  issues: [inherited(1), inherited(2), inherited(3)],
});

const readAll = (plan: PlanWithThreadReads) => {
  for (const n of [1, 2, 3]) recordThreadRead(plan, n, undefined, "2027-01-05T11:00:00-03:00");
  return plan;
};

describe("checkThreadReadFromPlan (#17883)", () => {
  it("reprova o plano em que todas as issues foram herdadas", () => {
    assert.deepEqual(checkThreadReadFromPlan(allInherited()), { status: "missing", issues: ["#1", "#2", "#3"] });
  });

  it("o rótulo fresh-scan não dispensa a leitura", () => {
    const plan = allInherited();
    plan.issues = [{ ...inherited(1), source: "fresh-scan" }];
    assert.equal(checkThreadReadFromPlan(plan).status, "missing");
  });

  it("passa depois de ler cada thread", () => {
    assert.deepEqual(checkThreadReadFromPlan(readAll(allInherited())), { status: "ok" });
  });

  it("leitura de outra sessão (registro copiado) não conta", () => {
    const plan = readAll(allInherited());
    plan.session_id = "outra";
    assert.equal(checkThreadReadFromPlan(plan).status, "missing");
  });

  it("sem session_id, vale a leitura posterior ao started_at", () => {
    const plan = allInherited();
    delete plan.session_id;
    assert.equal(checkThreadReadFromPlan(readAll(plan)).status, "ok");
    plan.started_at = "2027-01-05T12:00:00-03:00";
    assert.equal(checkThreadReadFromPlan(plan).status, "missing");
  });

  it("não cobra track de fora, motivo conferido por outro gate nem issue fora do alvo", () => {
    const plan = allInherited();
    plan.issues = [
      { ...inherited(1), exec_track_painel: "bloqueada" },
      { ...inherited(2), motivo: "pr-em-voo" },
      inherited(9),
      { number: 3, status: "nao-tentada", exec_track_painel: "develop" },
    ];
    assert.deepEqual(checkThreadReadFromPlan(plan), { status: "ok" });
  });

  it("o mesmo número em outro repo não cobre a issue do studio", () => {
    const plan = allInherited();
    plan.issues = [inherited(1)];
    recordThreadRead(plan, 1, "vjpixel/diaria-design", "2027-01-05T11:00:00-03:00");
    assert.equal(checkThreadReadFromPlan(plan).status, "missing");
  });

  it("legado: só o plano anterior à regra e sem threads_lidas", () => {
    const plan = allInherited();
    plan.started_at = "2026-12-29T10:00:00-03:00";
    assert.deepEqual(checkThreadReadFromPlan(plan), { status: "legacy" });
    recordThreadRead(plan, 1, undefined, "2026-12-29T11:00:00-03:00");
    assert.equal(checkThreadReadFromPlan(plan).status, "missing");
    delete plan.threads_lidas;
    delete plan.started_at;
    assert.equal(checkThreadReadFromPlan(plan).status, "missing");
  });
});

describe("CLI e agregador (#17883)", () => {
  const run = (plan: unknown) => {
    const dir = mkdtempSync(join(tmpdir(), "thread-read-17883-"));
    try {
      const path = join(dir, "plan.json");
      writeFileSync(path, JSON.stringify(plan));
      return spawnSync(
        process.execPath,
        ["--import", "tsx", resolve("scripts/check-develop-thread-read.ts"), "--plan", path],
        { encoding: "utf8", timeout: 30_000 },
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const gate = GATES.find((g) => g.id === "thread-lida")!;

  it("plano todo herdado: exit 1 e o agregador lista as issues", () => {
    const r = run(allInherited());
    assert.equal(r.status, 1, r.stderr);
    const result = classifyGate(gate, { status: r.status, stdout: r.stdout, stderr: r.stderr });
    assert.equal(result.status, "falta");
    assert.deepEqual(result.items, ["#1", "#2", "#3"]);
  });

  it("plano legado: exit 0, mas o agregador mostra não verificado", () => {
    const r = run({ ...allInherited(), started_at: "2026-12-29T10:00:00-03:00" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(classifyGate(gate, { status: r.status, stdout: r.stdout, stderr: r.stderr }).status, "não verificado");
  });
});
