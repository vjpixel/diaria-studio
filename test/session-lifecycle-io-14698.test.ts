import { it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir, hostname } from "node:os";
import { join } from "node:path";
import { readSessionLifecycleLog } from "../scripts/lib/session-lifecycle-io.ts";
import { logSessionLifecycleEvent, readSessionLifecycleEvents, sessionLifecycleLogPath } from "../scripts/lib/session-registry.ts";
import { main as lifecycleReport } from "../scripts/session-lifecycle-report.ts";
import { parseSessionLifecycleLog } from "../scripts/lib/session-lifecycle-report.ts";

it("#14698: sync de shards independentes preserva ambas máquinas, legado e conflitos", (t) => {
  const root = mkdtempSync(join(tmpdir(), "lifecycle-14698-"));
  try {
    mkdirSync(join(root, "data"));
    // Keep remote fixtures distinct from the actual writer, including host 300.
    const remote300 = `${hostname()}-fixture-300`;
    const remoteNeo = `${hostname()}-fixture-Neo`;
    assert.notEqual(sessionLifecycleLogPath(root, remote300), sessionLifecycleLogPath(root));
    assert.notEqual(sessionLifecycleLogPath(root, remoteNeo), sessionLifecycleLogPath(root));
    const legacy = join(root, "data", "session-lifecycle.jsonl");
    const event = (sessionId: string) => ({ ts: "2026-12-03T10:00:00Z", event: "ended" as const, kind: "continuo" as const, sessionId, machineTag: sessionId, ageMs: 1000 });
    const line = (id: string) => JSON.stringify(event(id)) + "\n";
    writeFileSync(legacy, line("legacy"));
    writeFileSync(sessionLifecycleLogPath(root, remote300), line("300"));
    writeFileSync(sessionLifecycleLogPath(root, remoteNeo), line("Neo"));
    writeFileSync(`${sessionLifecycleLogPath(root, remoteNeo)}.conflict1`, line("Neo") + line("recovered"));
    writeFileSync(join(root, "data", "session-lifecycle.jsonl.conflict1"), line("legacy"));
    logSessionLifecycleEvent(root, event("local"));
    assert.equal(readFileSync(legacy, "utf8"), line("legacy"));
    assert.ok(readFileSync(sessionLifecycleLogPath(root), "utf8").includes(line("local")));
    assert.deepEqual(readSessionLifecycleEvents(root).map(e => e.sessionId).sort(), ["300", "Neo", "legacy", "local", "recovered"]);
    rmSync(legacy);
    writeFileSync(sessionLifecycleLogPath(root, remote300), "invalid\n" + line("300"));
    const parsed = parseSessionLifecycleLog(readSessionLifecycleLog(legacy));
    assert.ok(parsed.some(e => e.sessionId === "Neo"));
    assert.ok(parsed.some(e => e.sessionId === "300"));
    const output: string[] = [];
    t.mock.method(console, "log", (message: string) => output.push(message));
    lifecycleReport(["--root", root]);
    // The conflict copy still preserves legacy after its original is removed.
    assert.deepEqual(parsed.map(e => e.sessionId).sort(), ["300", "Neo", "legacy", "local", "recovered"]);
    assert.ok(output.includes("[session-lifecycle-report] 5 evento(s) no log."));
    assert.notEqual(sessionLifecycleLogPath(root, remote300), sessionLifecycleLogPath(root, remoteNeo));
    assert.equal(readSessionLifecycleLog(join(root, "missing", "session-lifecycle.jsonl")), "");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
