import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import {
  checkBackgroundProcesses, describeCommand, findSessionClaudePid,findStaleBackground, parsePsRows, type ProcRow,
} from "../scripts/check-session-background-processes.ts";
import { applyBackgroundCheck, type CloseReport } from "../scripts/session-close-check.ts";

const SHELL = "/bin/bash -c source /h/.claude/shell-snapshots/snapshot-bash-x.sh && eval 'until grep ok f; do sleep 5; done'";
const row = (pid: number, ppid: number, ageSeconds: number, args: string, comm = "bash"): ProcRow =>
  ({ pid, ppid, ageSeconds, args, comm });
const tree = [
  row(10, 1, 9000, "claude --model x", "claude"),
  row(11, 10, 9000, "npm exec mcp-server", "npm"),
  row(20, 10, 3600, SHELL),
  row(21, 20, 3500, SHELL),
  row(30, 10, 60, SHELL),
  row(40, 10, 700, SHELL),
  row(41, 40, 1, "node check.ts", "node"),
  row(50, 1, 9000, SHELL),
];

describe("#16795 processos em segundo plano", () => {
  it("lista só o shell antigo da ferramenta, sem MCP, novo, alheio nem o próprio ramo", () => {
    assert.equal(findSessionClaudePid(tree, 41), 10);
    assert.deepEqual(findStaleBackground(tree, 10, 41).map((r) => r.pid), [20]);
  });

  it("bloqueia o encerramento", () => {
    const report = { canClose: true, pending: [], errors: [], warnings: [] } as unknown as CloseReport;
    applyBackgroundCheck(report, { stale: ["PID 20, há 60 min: until grep"] });
    assert.equal(report.canClose, false);
  });

  it("falha do ps bloqueia; fora do Linux ou sem claude só avisa", () => {
    assert.match(checkBackgroundProcesses("linux", () => { throw new Error("x"); }).error ?? "", /ps falhou/);
    assert.ok(checkBackgroundProcesses("win32").unverified);
    assert.ok(checkBackgroundProcesses("linux", () => "", 1, false).unverified);
    assert.ok(checkBackgroundProcesses("linux", () => "", 1, true).error);
  });

  it("mascara segredo na linha de comando, antes de truncar (#16808)", () => {
    const token = `ghp_${"a1B2".repeat(9)}`;
    const out = describeCommand(`bash -c x && eval 'curl -H ${"x".repeat(170)} ${token}'`);
    assert.ok(!out.includes("ghp_a1B2"), out);
    assert.match(out, /REDACTED_GITHUB/);
  });

  it("sem o marcador no próprio ramo, diz que não verificou (#16808)", () => {
    const ps = () => "10 1 9000 claude claude\n40 10 5 bash /bin/bash -c x\n41 40 1 node node check.ts\n";
    assert.match(checkBackgroundProcesses("linux", ps, 41, true).unverified ?? "", /não conferidos/);
  });

  it("acha um processo filho sintético de verdade", { skip: process.platform !== "linux" }, async () => {
    const child = spawn("bash", ["-c", ": shell-snapshots/snapshot-teste; sleep 30; :"], { stdio: "ignore" });
    try {
      let found = false;
      for (let attempt = 0; attempt < 50 && !found; attempt++) {
        const rows = parsePsRows(execFileSync("ps", ["-eo", "pid=,ppid=,etimes=,comm=,args="], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }));
        // O próprio teste faz o papel do `claude`; idade mínima -1 aceita o recém-criado.
        found = findStaleBackground(rows, process.pid, process.pid, -1).some((r) => r.pid === child.pid);
        if (!found) await sleep(100);
      }
      assert.ok(found);
    } finally {
      child.kill("SIGKILL");
    }
  });
});
