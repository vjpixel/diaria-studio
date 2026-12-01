import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scanDataConflicts, groupDataConflicts, dataConflictFindings } from "../scripts/lib/data-conflict-alarm.ts";
import { loadConflictSnapshot } from "../scripts/data-conflict-alarm.ts";
import { planAlarmReconciliation } from "../scripts/lib/alarm-issues.ts";

test("scan includes editions and hidden checkpoints, prunes quarantine and internal symlinks", () => {
  const root = mkdtempSync(join(tmpdir(), "conflict-alarm-"));
  try {
    const data = join(root, "data");
    for (const dir of ["editions/261201/_internal", "_conflitos-old", "other/_conflitos-archive", "other", "../outside"]) mkdirSync(join(data, dir), { recursive: true });
    for (const file of ["editions/261201/_internal/.step-4.json.conflict1", "a.json.conflict22.bak", "_conflitos-old/skip.conflict1", "other/_conflitos-archive/skip.conflict2", "../outside/skip.conflict3", "normal.json", "invalid.conflictX"]) writeFileSync(join(data, file), "");
    symlinkSync(join(root, "outside"), join(data, "drive"), "dir");
    symlinkSync(data, join(data, "loop"), "dir");
    assert.deepEqual(scanDataConflicts(data), ["a.json.conflict22.bak", "editions/261201/_internal/.step-4.json.conflict1"]);
    assert.throws(() => scanDataConflicts(join(root, "absent")));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("groups by full origin and prioritizes stores/checkpoints before volume", () => {
  const copies = ["a.conflict1", "a.conflict2", "a.conflict3", "clarice-subscribers/store.json.conflict1", "sync-checkpoint.json.conflict94", "x.db.conflict28", "brave-credits.jsonl.conflict1", ".credentials.json.conflict1"];
  const groups = groupDataConflicts(copies, ["a.conflict1", "sync-checkpoint.json.conflict94"]);
  assert.equal(groups.at(-1)?.source, "a");
  assert.equal(groups.filter(g => g.control).length, 5);
  assert.deepEqual(groups.find(g => g.source === "a")?.added, ["a.conflict2", "a.conflict3"]);
  assert.equal(groups.find(g => g.source === "sync-checkpoint.json")?.added.length, 0);
});

test("new compares paths with previous scan, independent of numbering; disappearance and return", () => {
  const paths = ["store.db.conflict28"];
  assert.equal(groupDataConflicts(paths, [])[0].added.length, 1);
  assert.equal(groupDataConflicts(paths, paths)[0].added.length, 0);
  assert.deepEqual(groupDataConflicts([], paths), []);
  assert.equal(groupDataConflicts(paths, [])[0].added.length, 1);
  const first = dataConflictFindings(paths, [])[0];
  assert.equal(first.family, "estado");
  assert.equal(first.contentSignature, dataConflictFindings(paths, paths)[0].contentSignature);
  assert.notEqual(first.contentSignature, dataConflictFindings([...paths, "store.db.conflict29"], paths)[0].contentSignature);
  assert.deepEqual(dataConflictFindings([], paths), []);
  assert.equal(planAlarmReconciliation([first], {}, 2)[0].kind, "ensure");
});

test("snapshot absence bootstraps, corrupt snapshot fails rather than resetting baseline", () => {
  const root = mkdtempSync(join(tmpdir(), "conflict-snapshot-"));
  try {
    const path = join(root, "snapshot.json");
    assert.deepEqual(loadConflictSnapshot(path), []);
    writeFileSync(path, '["a.conflict1"]');
    assert.deepEqual(loadConflictSnapshot(path), ["a.conflict1"]);
    writeFileSync(path, '{}');
    assert.throws(() => loadConflictSnapshot(path));
    writeFileSync(path, 'broken');
    assert.throws(() => loadConflictSnapshot(path));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
