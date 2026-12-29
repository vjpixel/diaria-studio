/**
 * test/round-measurement-paths-17819.test.ts (#17819)
 *
 * Scripts de medição da rodada rodados de um worktree (sem `data/`) usam o
 * run-log do checkout principal. Tudo num repo git temporário.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FAKE_GH_SKIP_WIN32, fakeGhEnv, writeFakeGh } from "./_helpers/fake-gh.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TSX = import.meta.resolve("tsx");

let base = "";
let main = "";
let wt = "";
let home = "";

before(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "medicao-17819-")));
  main = join(base, "main");
  wt = join(base, "wt");
  home = join(base, "home");
  mkdirSync(join(main, "data"), { recursive: true });
  mkdirSync(home);
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", main, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { stdio: "ignore" });
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "base");
  git("worktree", "add", "-q", wt, "-b", "x");
});

after(() => {
  rmSync(base, { recursive: true, force: true });
});

function run(script: string, args: string[]) {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home };
  delete env.DIARIA_RUN_LOG_PATH;
  delete env.CLAUDE_CONFIG_DIR;
  return spawnSync(process.execPath, ["--import", TSX, join(ROOT, "scripts", script), ...args], {
    cwd: wt,
    env,
    encoding: "utf8",
  });
}

const runLog = () => join(main, "data", "run-log.jsonl");

function seed(events: object[]): void {
  writeFileSync(runLog(), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
}

describe("medição da rodada a partir de um worktree (#17819)", () => {
  it("check-overnight-token-instrumentation lê o run-log e o plan.json do principal", () => {
    seed([
      { timestamp: "2026-12-29T00:00:00Z", edition: "261229", agent: "overnight", message: "coordinator_tokens_estimate", details: { session_id: "s1", tokens: 5 } },
    ]);
    mkdirSync(join(main, "data", "overnight", "261229"), { recursive: true });
    writeFileSync(join(main, "data", "overnight", "261229", "plan.json"), JSON.stringify({ session_id: "s1" }));

    const fromWt = run("check-overnight-token-instrumentation.ts", ["--plan", "data/overnight/261229/plan.json"]);
    assert.equal(fromWt.status, 0, fromWt.stderr);
    assert.doesNotMatch(fromWt.stdout, /plan\.json ilegível/);
    // com o log vazio a saída muda: a anterior veio mesmo do principal
    seed([]);
    const empty = run("check-overnight-token-instrumentation.ts", ["--plan", "data/overnight/261229/plan.json"]);
    assert.notEqual(fromWt.stdout, empty.stdout);
  });

  it("measure-merge-train-ci-runs conta os eventos merge_train do principal", () => {
    seed([
      { timestamp: "2026-12-29T00:00:00Z", edition: null, agent: "overnight", message: "merge_train_ci_runs", details: { ci_runs_used: 1, ci_runs_without_train: 3, prs_involved_in_batches: 3, issues_involved_in_batches: 3, solo_prs: 0 } },
    ]);
    const r = run("measure-merge-train-ci-runs.ts", ["--json"]);
    assert.equal(r.status, 0, r.stderr);
    const withEvent = r.stdout;
    seed([]);
    assert.notEqual(run("measure-merge-train-ci-runs.ts", ["--json"]).stdout, withEvent);
  });

  it("subagent-usage-metrics grava no run-log do principal, sem criar data/ no worktree", () => {
    seed([]);
    const slug = main.replace(/[^a-zA-Z0-9]/g, "-");
    mkdirSync(join(home, ".claude", "projects", slug), { recursive: true });
    writeFileSync(join(home, ".claude", "projects", slug, "s1.jsonl"), "");
    const r = run("subagent-usage-metrics.ts", ["--edition", "261229", "--agent", "overnight", "--session-id", "s1"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(readFileSync(runLog(), "utf8"), /"edition":"261229"/);
    assert.equal(existsSync(join(wt, "data")), false);
  });

  it("coordinator-usage-estimate grava no run-log do principal", () => {
    seed([]);
    const r = run("coordinator-usage-estimate.ts", ["--edition", "261229", "--agent", "overnight", "--phase", "t", "--session-id", "s1"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(readFileSync(runLog(), "utf8"), /coordinator_tokens_estimate/);
    assert.equal(existsSync(join(wt, "data")), false);
  });

  it("eventos merge_train do run-merge-train vão pro principal", { skip: FAKE_GH_SKIP_WIN32 }, () => {
    seed([]);
    execFileSync("git", ["-C", main, "config", "user.name", "Rodada"]);
    execFileSync("git", ["-C", main, "config", "user.email", "rodada@diar.ia.br"]);
    const bin = join(base, "bin");
    mkdirSync(bin, { recursive: true });
    // Triagem responde PR aberta do studio; a leitura da retenção falha.
    writeFakeGh(
      bin,
      `#!/usr/bin/env bash\ncase "$*" in *baseRefName*) echo '{"number":1,"state":"OPEN","baseRefName":"master","url":"https://github.com/vjpixel/diaria-studio/pull/1","isCrossRepository":false}';; *) exit 1;; esac\n`,
    );
    const env = fakeGhEnv(bin, { HOME: home });
    delete env.DIARIA_RUN_LOG_PATH;
    const r = spawnSync(
      process.execPath,
      ["--import", TSX, join(ROOT, "scripts", "run-merge-train.ts"), "--session-id", "s1", "--kind", "overnight", "--prs", "1"],
      { cwd: wt, env, encoding: "utf8" },
    );
    assert.match(readFileSync(runLog(), "utf8"), /merge_train_pr_retido_excluido/, r.stdout + r.stderr);
    assert.equal(existsSync(join(wt, "data")), false);
  });
});
