import { it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { writeSentinel, readSentinel } from "../scripts/lib/pipeline-state.ts";
import { checkStage5Freshness } from "../scripts/lib/stage5-freshness.ts";
import { EDITION_REQUIRED_FILES } from "../scripts/lib/invariant-checks/stage-4.ts";

it("refresh explícito preserva gate e ignora apenas conflitos de status derivados (#14551)", () => {
  const dir = mkdtempSync(join(tmpdir(), "refresh-14551-"));
  const path = join(dir, "_internal/.step-4-done.json");
  const run = (step = "4", reason = "ajuste confirmado") => spawnSync(process.execPath,
    ["--import", "tsx", "scripts/pipeline-sentinel.ts", "refresh-hashes", "--edition", "261201", "--dir", dir, "--step", step, "--reason", reason], { encoding: "utf8" });
  try {
    for (const rel of [...EDITION_REQUIRED_FILES, "03-social.md", "stage-status.md.conflict1", "_internal/stage-status.json.conflict1"]) {
      mkdirSync(join(dir, rel, ".."), { recursive: true });
      writeFileSync(join(dir, rel), "original");
    }
    assert.equal(run().status, 1); // never manufactures approval
    writeSentinel(dir, 4, ["02-reviewed.md", "03-social.md"], { sessionId: "gate-original" });
    const before = readSentinel(dir, 4)!;
    writeFileSync(join(dir, "02-reviewed.md"), "ajuste editorial");
    assert.equal(checkStage5Freshness(dir).ok, false);
    assert.equal(run("5").status, 1);
    assert.equal(run("4", "").status, 1);
    assert.equal(run().status, 0);
    const after = readSentinel(dir, 4)!;
    assert.equal(after.session_id, before.session_id);
    assert.equal(after.completed_at, before.completed_at);
    assert.deepEqual(after.outputs, before.outputs);
    assert.equal(checkStage5Freshness(dir).ok, true);
    assert.equal(JSON.parse(readFileSync(path, "utf8")).hash_refresh.reason, "ajuste confirmado");
    const unchanged = readFileSync(path, "utf8");
    writeFileSync(join(dir, "02-reviewed.md.conflict2"), "conflito real");
    assert.equal(run().status, 1);
    assert.equal(readFileSync(path, "utf8"), unchanged);
    rmSync(join(dir, "02-reviewed.md.conflict2"));
    writeFileSync(join(dir, "03-social.md"), "");
    assert.equal(run().status, 1);
    assert.equal(readFileSync(path, "utf8"), unchanged);
    writeFileSync(path, "{}");
    assert.equal(run().status, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
