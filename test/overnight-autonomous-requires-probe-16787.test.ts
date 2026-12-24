/**
 * #16787: `--phase autonomous` recusa sem sonda aprovada da própria sessão, com
 * saída explícita para o par divergente. Tudo em tmpdir.
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { activeSessionPath, startSession } from "../scripts/overnight-session-marker.ts";
import { readModelProbe } from "../scripts/lib/overnight-model-probe-record.ts";
import { probe, recordSessionProbe, reportMidroundDivergence } from "../scripts/lib/effective-model-probe.ts";
import { resolveRunLogPath } from "../scripts/lib/run-log.ts";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const marker = fileURLToPath(new URL("../scripts/overnight-session-marker.ts", import.meta.url));
const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const SID = "sessao-16787";

function freshRoot(): string {
  const root = join(tmpdir(), `probe-gate-16787-${process.pid}-${Math.random().toString(36).slice(2)}`);
  roots.push(root);
  mkdirSync(root, { recursive: true });
  startSession(root, new Date().toISOString(), SID);
  return root;
}

const autonomous = (root: string, ...extra: string[]) =>
  spawnSync(process.execPath, ["--import", tsx, marker, "--phase", "autonomous", "--session-id", SID, ...extra], {
    cwd: root,
    encoding: "utf8",
  });

const read = (root: string) => JSON.parse(readFileSync(activeSessionPath(root, undefined, SID), "utf8"));

const transcript = (model: string) =>
  JSON.stringify({ type: "assistant", message: { model }, perTurnEffort: "medium" });

const record = (root: string, model: string) =>
  recordSessionProbe(["--session-id", SID], probe(transcript(model)), root);

describe("#16787: fase autônoma exige sonda aprovada", () => {
  it("sem sonda recusa, mesmo com --accept-divergent-model", () => {
    const root = freshRoot();
    for (const extra of [[], ["--accept-divergent-model", "editor pediu"]]) {
      const r = autonomous(root, ...extra);
      assert.equal(r.status, 1, r.stderr);
      assert.match(r.stderr, /não há sonda/);
    }
    assert.equal(read(root).phase, "briefing");
  });

  it("sonda aprovada libera, e o --start do resume a preserva", () => {
    const root = freshRoot();
    assert.equal(record(root, "claude-sonnet-5-6"), true);
    startSession(root, new Date().toISOString(), SID);
    const r = autonomous(root);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(read(root).phase, "autonomous");
  });

  it("sonda divergente recusa sem o motivo e registra quando ele vem", () => {
    const root = freshRoot();
    record(root, "claude-opus-5-6");
    assert.equal(autonomous(root).status, 1);
    const r = autonomous(root, "--accept-divergent-model", "editor respondeu manter");
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readModelProbe(root, SID)?.accepted, "editor respondeu manter");
    assert.equal(read(root).phase, "autonomous");
  });

  it("sonda por --transcript ou de outro par não grava", () => {
    const root = freshRoot();
    const ok = probe(transcript("claude-sonnet-5-6"));
    assert.equal(recordSessionProbe(["--session-id", SID, "--transcript", "x"], ok, root), false);
    const other = probe(transcript("claude-opus-5-6"), { model: "claude-opus-5-6", effort: "medium" });
    assert.equal(recordSessionProbe(["--session-id", SID], other, root), false);
  });

  it("no meio da rodada a divergência vai ao run-log", () => {
    const root = freshRoot();
    writeFileSync(join(root, "keep"), "");
    reportMidroundDivergence({ model: "claude-opus-5-6", effort: "low" }, probe(transcript("x")).expected, root);
    assert.match(readFileSync(resolveRunLogPath(root), "utf8"), /coordinator_model_divergence/);
  });
});
