import { it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSessionLifecycleLog } from "../scripts/lib/session-lifecycle-io.ts";
import { logSessionLifecycleEvent, readSessionLifecycleEvents, sessionLifecycleLogPath } from "../scripts/lib/session-registry.ts";
import { main as lifecycleReport } from "../scripts/session-lifecycle-report.ts";
import { parseSessionLifecycleLog } from "../scripts/lib/session-lifecycle-report.ts";

it("#14698: sync de shards independentes preserva ambas máquinas, legado e conflitos", (t) => {
  const root = mkdtempSync(join(tmpdir(), "lifecycle-14698-"));
  try {
    mkdirSync(join(root, "data"));
    const legacy = join(root, "data", "session-lifecycle.jsonl");
    const event = (sessionId: string) => ({ ts: "2026-12-03T10:00:00Z", event: "ended" as const, kind: "continuo" as const, sessionId, machineTag: sessionId, ageMs: 1000 });
    const line = (id: string) => JSON.stringify(event(id)) + "\n";
    writeFileSync(legacy, line("legacy"));
    writeFileSync(sessionLifecycleLogPath(root, "300"), line("300"));
    writeFileSync(sessionLifecycleLogPath(root, "Neo"), line("Neo"));
    writeFileSync(join(root, "data", "session-lifecycle.Neo.jsonl.conflict1"), line("Neo") + line("recovered"));
    writeFileSync(join(root, "data", "session-lifecycle.jsonl.conflict1"), line("legacy"));
    logSessionLifecycleEvent(root, event("local"));
    assert.equal(readFileSync(legacy, "utf8"), line("legacy"));
    assert.ok(readFileSync(sessionLifecycleLogPath(root), "utf8").includes(line("local")));
    assert.deepEqual(readSessionLifecycleEvents(root).map(e => e.sessionId).sort(), ["300", "Neo", "legacy", "local", "recovered"]);
    rmSync(legacy);
    writeFileSync(sessionLifecycleLogPath(root, "300"), "invalid\n" + line("300"));
    const parsed = parseSessionLifecycleLog(readSessionLifecycleLog(legacy));
    assert.ok(parsed.some(e => e.sessionId === "Neo"));
    assert.ok(parsed.some(e => e.sessionId === "300"));
    const output: string[] = [];
    t.mock.method(console, "log", (message: string) => output.push(message));
    lifecycleReport(["--root", root]);
    assert.ok(output.includes("[session-lifecycle-report] 4 evento(s) no log."));
    assert.notEqual(sessionLifecycleLogPath(root, "300"), sessionLifecycleLogPath(root, "Neo"));
    assert.equal(readSessionLifecycleLog(join(root, "missing", "session-lifecycle.jsonl")), "");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
