/**
 * #17931 — cópias `plan.json.conflictN` reconhecidas por script: a que não tem
 * nada além do plano vivo é apontada sem comparação à mão; a que tem, lista os
 * campos e nunca é movida.
 */
import { describe, it, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main, renderComparison } from "../scripts/compare-plan-copies.ts";
import {
  comparePlanCopies,
  describePlanSafeBackupRecovery,
  isRedundantPlanCopy,
  planCopyExtras,
  recoverPlanFromSafeBackup,
} from "../scripts/lib/plan-safe-backup.ts";
import { brtStampAAMMDD } from "../scripts/lib/sync-conflict-copy.ts";

const NOW = Date.UTC(2026, 11, 30, 12);

interface FakePlan {
  [key: string]: unknown;
  rescans_done: number;
  waves: unknown[];
  issues: Array<Record<string, unknown>>;
}

function livePlan(): FakePlan {
  return {
    session_id: "s1",
    rescans_done: 4,
    waves: [{ wave: 1, issues: [1], ended_at: "2026-12-30T01:00:00Z" }, { wave: 2, issues: [2] }],
    issues: [
      { number: 1, status: "mergeada", pr: 10, timeline: { dispatched: "a", merged: "b" } },
      { number: 2, status: "pulada", motivo: "sem-resposta" },
    ],
  };
}

/** Versão anterior: menos ondas e marcos, issues ainda em voo ou na fila. */
function oldCopy(): FakePlan {
  return {
    session_id: "s1",
    rescans_done: 2,
    waves: [{ wave: 1, issues: [1] }],
    issues: [
      { number: 1, status: "pr-aberta", pr: 10, timeline: { dispatched: "a" } },
      { number: 2, status: "elegivel" },
    ],
  };
}

function setup(t: TestContext, copy: unknown): { plan: string; copyPath: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "plan-copies-17931-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const plan = join(dir, "plan.json");
  const copyPath = join(dir, "plan.json.conflict1");
  writeFileSync(plan, JSON.stringify(livePlan()));
  writeFileSync(copyPath, typeof copy === "string" ? copy : JSON.stringify(copy));
  return { plan, copyPath, dir };
}

function run(argv: string[]): { code: number; out: string } {
  const lines: string[] = [];
  const { log, error } = console;
  console.log = console.error = (...a: unknown[]) => void lines.push(a.join(" "));
  try {
    return { code: main(argv, NOW), out: lines.join("\n") };
  } finally {
    console.log = log;
    console.error = error;
  }
}

describe("compare-plan-copies (#17931)", () => {
  it("cópia antiga: nada além do vivo; --archive move sem apagar", (t) => {
    const { plan, copyPath, dir } = setup(t, oldCopy());
    assert.deepEqual(planCopyExtras(livePlan(), oldCopy()), []);
    const dry = run(["--plan", plan]);
    assert.equal(dry.code, 0);
    assert.match(dry.out, /nada além do plano vivo/);
    assert.ok(existsSync(copyPath), "sem --archive nada é movido");
    assert.equal(run(["--plan", plan, "--archive"]).code, 0);
    assert.ok(!existsSync(copyPath));
    const archived = join(dir, `_conflitos-${brtStampAAMMDD(NOW)}`, "plan.json.conflict1");
    assert.ok(existsSync(archived));
    // O sync recria a cópia de mesmo nome: a arquivada não é sobrescrita.
    writeFileSync(copyPath, JSON.stringify(oldCopy()));
    run(["--plan", plan, "--archive"]);
    assert.ok(existsSync(archived));
    assert.ok(existsSync(join(dir, `_conflitos-${brtStampAAMMDD(NOW)}`, "2-plan.json.conflict1")));
  });

  it("cópia com campo a mais: lista por issue e onda, e --archive não a toca", (t) => {
    const copy = oldCopy();
    Object.assign(copy.issues[0], { review: "done" });
    Object.assign(copy.issues[1], { pr: 11 });
    copy.waves.push({ wave: 2, issues: [2] }, { wave: 3, issues: [3] });
    const { plan, copyPath } = setup(t, copy);
    const r = run(["--plan", plan, "--archive"]);
    assert.equal(r.code, 1);
    assert.match(r.out, /issues\[#1\]\.review \[ausente\]/);
    assert.match(r.out, /issues\[#2\]\.pr \[ausente\]/);
    assert.match(r.out, /waves\[2\] \[ausente\]/);
    assert.ok(existsSync(copyPath), "cópia com algo a mais nunca sai do lugar");
  });

  it("cópia mais nova: status, contador e marco à frente são listados", (t) => {
    const copy = livePlan();
    copy.rescans_done = 5;
    copy.issues[1] = { number: 2, status: "mergeada", motivo: "sem-resposta", pr: 11, timeline: { merged: "c" } };
    const paths = planCopyExtras(livePlan(), copy).map((e) => e.path);
    assert.deepEqual(paths.sort(), ["issues[#2].pr", "issues[#2].status", "issues[#2].timeline", "rescans_done"]);
    const { plan, copyPath } = setup(t, copy);
    assert.equal(run(["--plan", plan, "--archive"]).code, 1);
    assert.ok(existsSync(copyPath));
  });

  it("cópia ilegível nunca é redundante; plano vivo ausente sai 2", (t) => {
    const { plan, copyPath, dir } = setup(t, "{truncado");
    assert.equal(run(["--plan", plan, "--archive"]).code, 1);
    assert.ok(existsSync(copyPath));
    assert.equal(run(["--plan", join(dir, "outro", "plan.json")]).code, 2);
  });

  it("plano vivo ilegível: o aviso culpa o vivo, não a cópia, e nada é redundante", (t) => {
    const { plan, copyPath } = setup(t, oldCopy());
    writeFileSync(plan, "{truncado");
    const [c] = comparePlanCopies(plan, [copyPath]);
    assert.equal(c.liveUnreadable, true);
    assert.equal(c.copyUnreadable, false);
    assert.equal(isRedundantPlanCopy(c), false);
    const msg = describePlanSafeBackupRecovery(plan, recoverPlanFromSafeBackup(plan)) ?? "";
    assert.match(msg, /o plano vivo está ilegível/);
    assert.match(msg, /nenhuma cópia conta como redundante/);
    assert.doesNotMatch(msg, /cópia ilegível|também ilegível/);
    assert.match(renderComparison([c]), /não comparada \(plano vivo ilegível\)/);
    const r = run(["--plan", plan, "--archive"]);
    assert.equal(r.code, 2);
    assert.ok(existsSync(copyPath));
    // Os dois lados ilegíveis: o aviso diz os dois.
    writeFileSync(copyPath, "{truncado");
    const both = describePlanSafeBackupRecovery(plan, recoverPlanFromSafeBackup(plan)) ?? "";
    assert.match(both, /também ilegível\(is\): plan\.json\.conflict1/);
  });

  it("cópia ilegível com o vivo bom: o aviso culpa a cópia", (t) => {
    const { plan, copyPath } = setup(t, "{truncado");
    const [c] = comparePlanCopies(plan, [copyPath]);
    assert.equal(c.liveUnreadable, false);
    assert.equal(c.copyUnreadable, true);
    assert.equal(isRedundantPlanCopy(c), false);
    const msg = describePlanSafeBackupRecovery(plan, recoverPlanFromSafeBackup(plan)) ?? "";
    assert.match(msg, /plan\.json\.conflict1: cópia ilegível/);
    assert.doesNotMatch(msg, /plano vivo está ilegível/);
  });

  it("o aviso do plan-safe-backup já diz se há algo além do vivo", (t) => {
    const { plan } = setup(t, oldCopy());
    const msg = describePlanSafeBackupRecovery(plan, recoverPlanFromSafeBackup(plan));
    assert.match(msg ?? "", /nenhuma tem nada além dele/);
    const extra = setup(t, { ...oldCopy(), nota: "só aqui" });
    const msg2 = describePlanSafeBackupRecovery(extra.plan, recoverPlanFromSafeBackup(extra.plan));
    assert.match(msg2 ?? "", /plan\.json\.conflict1: 1 campo\(s\) \(nota\)/);
  });
});
