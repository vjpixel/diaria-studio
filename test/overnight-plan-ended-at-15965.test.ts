import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, utimesSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeOvernightPlan } from "../scripts/lib/overnight-plan-close.ts";
import { registerReport } from "../scripts/lib/reports-registry.ts";
import { writePlanJsonAtomic } from "../scripts/lib/plan-local-shadow.ts";
import { recordTrainMergedTimeline } from "../scripts/lib/overnight-unit-timeline.ts";

test("report registration closes the matching round and rejects late train/stale writes", () => {
  const root = mkdtempSync(join(tmpdir(), "overnight-close-"));
  try {
    const dir = join(root, "data/overnight/261218b");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "plan.json");
    const original = { started_at: "2026-12-18T00:00:00.000Z", issues: [{ number: 15965, pr: 42 }] };
    writeFileSync(path, JSON.stringify(original));
    const report = join(dir, "report.md");
    closeOvernightPlan(report);
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), original);
    writeFileSync(report, "Report");
    const end = new Date("2026-12-18T01:30:00.000Z");
    utimesSync(report, end, end);
    const input = { kind: "overnight" as const, sessionId: "261218b", title: "Report", htmlPath: "data/overnight/261218b/report.md" };
    assert.equal(registerReport(root, input).ok, true);
    const closed = readFileSync(path, "utf8");
    assert.equal(JSON.parse(closed).ended_at, end.toISOString());
    assert.equal(JSON.parse(closed).duration_minutes, 90);
    recordTrainMergedTimeline(path, [42], "2026-12-18T02:00:00.000Z");
    writePlanJsonAtomic(path, JSON.stringify(original));
    utimesSync(report, new Date("2026-12-18T03:00:00Z"), new Date("2026-12-18T03:00:00Z"));
    assert.equal(registerReport(root, input).ok, true);
    assert.equal(readFileSync(path, "utf8"), closed);
    const active = join(root, "data/overnight/261218c/plan.json");
    mkdirSync(join(active, ".."), { recursive: true });
    writePlanJsonAtomic(active, JSON.stringify(original));
    assert.deepEqual(JSON.parse(readFileSync(active, "utf8")), original);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// #15974: falha ao fechar o plano não pode impedir o registro do relatório.
for (const [nome, planBody] of [
  ["sem started_at", JSON.stringify({ issues: [] })],
  ["started_at no formato AAMMDD (#3841)", JSON.stringify({ started_at: "261218", issues: [] })],
  ["plan.json truncado", '{"started_at": "2026-12-1'],
] as const) {
  test(`registerReport registra o relatório mesmo com plano ${nome} (#15974)`, () => {
    const root = mkdtempSync(join(tmpdir(), "overnight-close-15974-"));
    const origErr = console.error;
    const msgs: string[] = [];
    console.error = (...a: unknown[]) => { msgs.push(a.join(" ")); };
    try {
      const dir = join(root, "data/overnight/261218d");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "plan.json"), planBody);
      writeFileSync(join(dir, "report.md"), "Report");
      const r = registerReport(root, { kind: "overnight", sessionId: "261218d", title: "Report", htmlPath: "data/overnight/261218d/report.md" });
      assert.equal(r.ok, true);
      assert.notEqual(r.entry, null);
      assert.ok(msgs.some((m) => m.includes("closeOvernightPlan falhou")));
    } finally {
      console.error = origErr;
      rmSync(root, { recursive: true, force: true });
    }
  });
}
