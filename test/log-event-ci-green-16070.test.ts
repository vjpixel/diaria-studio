import { it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { fakeGhEnv, writeFakeGh, FAKE_GH_SKIP_WIN32 } from "./_helpers/fake-gh.ts";

const script = resolve("scripts/log-event.ts");
const sha = "a".repeat(40);
const old = "2026-12-20T02:26:11Z";
function fixture(mode: string, run: (call: (message: string, details?: object, agent?: string) => ReturnType<typeof spawnSync>, plan: () => any, log: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "ci-green-16070-"));
  try {
    mkdirSync(join(dir, "bin"));
    mkdirSync(join(dir, "data/overnight/261220"), { recursive: true });
    const path = join(dir, "data/overnight/261220/plan.json");
    writeFileSync(path, JSON.stringify({ session_id: "test", issues: [{ number: 16070, timeline: { ci_green: old } }] }));
    writeFileSync(join(dir, "platform.config.json"), JSON.stringify({ logging: { path: "events.jsonl" } }));
    // Real gate CLI, fake GitHub only: validates its exit codes end to end.
    // Fonte dos fixtures (#15868): `gh pr view N --json headRefOid --jq .headRefOid` devolve o SHA
    // de 40 hex; `gh pr view N --json mergeable,mergeStateStatus,commits,statusCheckRollup` devolve
    // os campos acima, com os itens de statusCheckRollup (`__typename: CheckRun`, `status`,
    // `conclusion`) no formato de https://cli.github.com/manual/gh_pr_view (JSON fields) e da
    // CheckRun API do GitHub (https://docs.github.com/en/rest/checks/runs).
    writeFakeGh(join(dir, "bin"), `#!/usr/bin/env node
const fs = require('node:fs');
if (process.argv.includes('headRefOid')) {
 const p = ${JSON.stringify(join(dir, "reads"))};
 const n = fs.existsSync(p) ? Number(fs.readFileSync(p, 'utf8')) : 0;
 fs.writeFileSync(p, String(n+1));
 console.log(${JSON.stringify(mode)} === 'changed' && n > 0 ? 'b'.repeat(40) : 'a'.repeat(40));
} else {
 const mode = ${JSON.stringify(mode)};
 if (mode === 'error') process.exit(1);
 console.log(JSON.stringify({mergeable:'MERGEABLE', mergeStateStatus:'CLEAN', commits:[], statusCheckRollup: mode === 'pending' ? [] : [{__typename:'CheckRun', name:'tests', status:'COMPLETED', conclusion:mode === 'fail' ? 'FAILURE' : 'SUCCESS'}]}));
}
`);
    const env = fakeGhEnv(join(dir, "bin"));
    const call = (message: string, details: object = { issues: [16070], pr: 123 }, agent = "overnight") => spawnSync(process.execPath,
      ["--import", import.meta.resolve("tsx"), script, "--edition", "261220", "--agent", agent, "--session-id", "test", "--message", message, "--details", JSON.stringify(details)],
      { cwd: dir, encoding: "utf8", env });
    run(call, () => JSON.parse(readFileSync(path, "utf8")), join(dir, "events.jsonl"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
for (const mode of ["fail", "pending", "error", "changed"]) {
  it(`ci_green refuses ${mode} without persisting an event or changing the plan`, { skip: FAKE_GH_SKIP_WIN32 }, () => fixture(mode, (call, plan, log) => {
    const r = call("ci_green");
    assert.equal(r.status, 1, String(r.stderr));
    assert.match(String(r.stderr), /ci_green recusado/);
    assert.equal(plan().issues[0].timeline.ci_green, old);
    assert.equal(existsSync(log), false);
  }));
}
it("requires a PR and rejects a stale supplied HEAD", { skip: FAKE_GH_SKIP_WIN32 }, () => fixture("pass", (call) => {
  assert.equal(call("ci_green", { issues: [16070] }).status, 1);
  assert.equal(call("ci_green", { issues: [16070], pr: 123, head_sha: "b".repeat(40) }).status, 1);
}));
it("retracts in plan.json, keeps history, then records the verified green", { skip: FAKE_GH_SKIP_WIN32 }, () => fixture("pass", (call, plan, log) => {
  assert.equal(call("ci_green_retratado").status, 0);
  let tl = plan().issues[0].timeline;
  assert.equal(tl.ci_green, undefined);
  assert.equal(tl.ci_green_retratado, old);
  assert.equal(tl.ci_green_retractions[0].timestamp, old);
  assert.equal(call("ci_green_retratado").status, 0);
  assert.equal(plan().issues[0].timeline.ci_green_retractions.length, 1);
  const r = call("ci_green");
  assert.equal(r.status, 0, String(r.stderr));
  tl = plan().issues[0].timeline;
  assert.ok(Date.parse(tl.ci_green) > Date.parse(old));
  const first = tl.ci_green;
  assert.equal(call("ci_green").status, 0);
  assert.equal(plan().issues[0].timeline.ci_green, first);
  const events = readFileSync(log, "utf8").trim().split("\n").map(l => JSON.parse(l));
  assert.equal(events.at(-1).details.head_sha, sha);
}));

for (const [name, agent, details] of [
  ["sem details.issues", "overnight", { pr: 123 }],
  ["agent fora de overnight/develop", "orchestrator", { issues: [16070] }],
  ["unidade que não casa no plano", "overnight", { issues: [99999] }],
] as const) {
  it(`ci_green_retratado sai 1 e não toca o plano: ${name} (#16089)`, { skip: FAKE_GH_SKIP_WIN32 }, () => fixture("pass", (call, plan) => {
    const r = call("ci_green_retratado", details, agent);
    assert.equal(r.status, 1, String(r.stderr));
    assert.match(String(r.stderr), /retratação não persistida/);
    assert.equal(plan().issues[0].timeline.ci_green, old);
  }));
}
it("ci_green_retratado repetido segue no-op idempotente com exit 0 (#16089)", { skip: FAKE_GH_SKIP_WIN32 }, () => fixture("pass", (call, plan) => {
  assert.equal(call("ci_green_retratado").status, 0);
  const r = call("ci_green_retratado");
  assert.equal(r.status, 0, String(r.stderr));
  assert.equal(plan().issues[0].timeline.ci_green_retractions.length, 1);
}));

function setPlan(log: string, issues: object[]) {
  writeFileSync(join(dirname(log), "data/overnight/261220/plan.json"), JSON.stringify({ session_id: "test", issues }));
}
it("lote misto com unidade ausente: exit 1, plano intocado e a unidade faltante nomeada (#16095)", { skip: FAKE_GH_SKIP_WIN32 }, () => fixture("pass", (call, plan, log) => {
  setPlan(log, [{ number: 1, timeline: { ci_green: old } }, { number: 2, timeline: {} }]);
  const before = JSON.stringify(plan());
  const r = call("ci_green_retratado", { issues: [1, 2] });
  assert.equal(r.status, 1, String(r.stderr));
  assert.match(String(r.stderr), /#2/);
  assert.doesNotMatch(String(r.stderr), /#1\b/);
  assert.equal(JSON.stringify(plan()), before);
  assert.equal(existsSync(log), false);
}));
it("lote em que parte já foi retratada antes e o resto agora: exit 0 (#16095)", { skip: FAKE_GH_SKIP_WIN32 }, () => fixture("pass", (call, plan, log) => {
  setPlan(log, [
    { number: 1, timeline: { ci_green_retratado: old, ci_green_retractions: [{ timestamp: old, retracted_at: old }] } },
    { number: 2, timeline: { ci_green: old } },
  ]);
  const r = call("ci_green_retratado", { issues: [1, 2] });
  assert.equal(r.status, 0, String(r.stderr));
  assert.equal(plan().issues[1].timeline.ci_green, undefined);
  assert.equal(plan().issues[0].timeline.ci_green_retractions.length, 1);
}));
it("lote misto com unidade TOTALMENTE ausente do plano: exit 1, plano intocado e a ausente nomeada (#16108)", { skip: FAKE_GH_SKIP_WIN32 }, () => fixture("pass", (call, plan, log) => {
  setPlan(log, [{ number: 1, timeline: { ci_green: old } }]);
  const before = JSON.stringify(plan());
  const r = call("ci_green_retratado", { issues: [1, 3] });
  assert.equal(r.status, 1, String(r.stderr));
  assert.match(String(r.stderr), /#3/);
  assert.doesNotMatch(String(r.stderr), /#1\b/);
  assert.equal(JSON.stringify(plan()), before);
  assert.equal(existsSync(log), false);
}));
