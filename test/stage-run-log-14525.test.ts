import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realExec as stage0 } from "../scripts/stage-0-run.ts";
import { realExec as stage1 } from "../scripts/stage-1-run.ts";
import { realExec as stage2 } from "../scripts/stage-2-run.ts";
import { tryStageRunLog } from "../scripts/lib/stage-run-log.ts";

for (const [stage, factory] of [stage0, stage1, stage2].entries()) {
  test(`stage ${stage} logs without a child script or tsx in its root (#14525)`, (t) => {
    const root = mkdtempSync(join(tmpdir(), "stage-log-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const result = factory(root)("scripts/log-event.ts", ["--edition", "261201", "--stage", String(stage),
      "--agent", stage === 2 ? "stage-2-run" : "orchestrator", "--level", "warn", "--message", "test",
      "--details", '{"count":2}', "--informational"]);
    assert.equal(result.code, 0);
    const event = JSON.parse(readFileSync(join(root, "data/run-log.jsonl"), "utf8"));
    assert.equal(event.stage, stage);
    assert.equal(event.message, "test");
    assert.deepEqual(event.details, { count: 2, informational: true });
  });
}
test("keeps timeline and unknown CLI contracts on the subprocess path", () => {
  assert.equal(tryStageRunLog("scripts/log-event.ts", ["--agent", "overnight", "--message", "start"], "/unused"), undefined);
  assert.equal(tryStageRunLog("other.ts", [], "/unused"), undefined);
  assert.equal(tryStageRunLog("scripts/log-event.ts", ["--agent", "orchestrator", "--message", "test", "--future"], "/unused"), undefined);
});
