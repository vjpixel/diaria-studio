/**
 * #18113 — gravadores de fim de rodada rodando de um worktree vinculado gravam
 * no `data/` do checkout principal. Tudo num repo git temporário com HOME
 * próprio: nada toca o `data/` real.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { resolveReportArg } from "../scripts/cleanup-merged-worktrees.ts";
import { resolveRegistryRoot } from "../.claude/hooks/subagent-review-registry-start.mjs";

const REPO = resolve(import.meta.dirname, "..");
const TSX = join(REPO, "node_modules", "tsx", "dist", "cli.mjs");

let tmp: string;
let main: string;
let wt: string;
let home: string;

/** Copia o script e o fecho dos imports relativos: a raiz do register-report sai do lugar do arquivo. */
function copyWithImports(entry: string, dest: string, seen = new Set<string>()): void {
  if (seen.has(entry)) return;
  seen.add(entry);
  const target = join(dest, relative(REPO, entry));
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(entry, target);
  for (const m of readFileSync(entry, "utf8").matchAll(/(?:from\s+|import\s*\(\s*|^import\s+)["'](\.{1,2}\/[^"']+)["']/gm)) {
    const next = resolve(dirname(entry), m[1]);
    if (existsSync(next)) copyWithImports(next, dest, seen);
  }
}

function run(script: string, args: string[]) {
  return spawnSync(process.execPath, [TSX, script, ...args], {
    cwd: wt,
    encoding: "utf8",
    env: { ...process.env, HOME: home, USERPROFILE: home },
    timeout: 60_000,
  });
}

function inMain(rel: string): string {
  return join(main, rel);
}

function seed(rel: string, content: string): void {
  mkdirSync(dirname(inMain(rel)), { recursive: true });
  writeFileSync(inMain(rel), content, "utf8");
}

before(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "writers-18113-")));
  main = join(tmp, "main");
  wt = join(tmp, "linked");
  home = join(tmp, "home");
  mkdirSync(main);
  mkdirSync(home);
  const git = (...a: string[]) => execFileSync("git", a, { cwd: main, stdio: "ignore" });
  git("init", "-q");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "i");
  git("worktree", "add", "-q", "-b", "wt", wt);
});

after(() => rmSync(tmp, { recursive: true, force: true }));

describe("gravadores de data/ a partir de worktree vinculado (#18113)", () => {
  it("register-report grava o índice no checkout principal", () => {
    copyWithImports(join(REPO, "scripts", "register-report.ts"), wt);
    writeFileSync(join(wt, "package.json"), '{"type":"module"}\n');
    symlinkSync(join(REPO, "node_modules"), join(wt, "node_modules"), "junction");
    seed("data/reports/avulso/261231-x.md", "# x\n");
    const r = run(join(wt, "scripts", "register-report.ts"), [
      "--kind", "avulso", "--id", "261231-x", "--title", "x", "--html-path", "data/reports/avulso/261231-x.md",
    ]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /registrado/);
    assert.ok(readdirSync(inMain("data/reports")).some((f) => /^index.*\.jsonl$/.test(f)), r.stderr);
    assert.equal(existsSync(join(wt, "data")), false, r.stderr);
  });

  it("sonda de modelo grava o veredito no principal e o marker o enxerga", () => {
    const sid = "sess-18113";
    const projects = join(home, ".claude", "projects", "p");
    mkdirSync(projects, { recursive: true });
    writeFileSync(
      join(projects, `${sid}.jsonl`),
      JSON.stringify({ type: "assistant", perTurnEffort: "medium", message: { model: "claude-sonnet-5-6" } }) + "\n",
    );
    const probe = run(join(REPO, "scripts", "lib", "effective-model-probe.ts"), ["--session-id", sid]);
    assert.equal(probe.status, 0, probe.stderr);
    assert.ok(existsSync(inMain(`data/overnight/.model-probe-${sid}.json`)));

    const marker = join(REPO, "scripts", "overnight-session-marker.ts");
    for (const args of [["--start"], ["--phase", "autonomous"]]) {
      const r = run(marker, [...args, "--session-id", sid]);
      assert.equal(r.status, 0, r.stderr);
    }
    assert.equal(existsSync(join(wt, "data")), false);
  });

  it("reconcile-overnight-report lê e grava o relatório do principal", () => {
    seed("data/overnight/261231/report.md", "# r\n");
    seed("data/overnight/261231/plan.json", JSON.stringify({ issues: [] }));
    const r = run(join(REPO, "scripts", "reconcile-overnight-report.ts"), [
      "--report", "data/overnight/261231/report.md", "--no-discover",
    ]);
    assert.equal(r.status, 0, r.stderr);
    assert.notEqual(readFileSync(inMain("data/overnight/261231/report.md"), "utf8"), "# r\n");
    assert.equal(existsSync(join(wt, "data")), false);
  });

  it("cleanup-round-tmp --report grava no relatório do principal", () => {
    seed("data/overnight/261231b/report.md", "# r\n");
    const r = run(join(REPO, "scripts", "cleanup-round-tmp.ts"), [
      "--round", "261231b", "--report", "data/overnight/261231b/report.md",
    ]);
    assert.equal(r.status, 0, r.stderr);
    assert.notEqual(readFileSync(inMain("data/overnight/261231b/report.md"), "utf8"), "# r\n");
    assert.equal(existsSync(join(wt, "data")), false);
  });

  it("hooks de recibo de review gravam no principal, com o head_sha do worktree", () => {
    for (const hook of ["start", "stop"]) {
      copyWithImports(join(REPO, ".claude", "hooks", `subagent-review-registry-${hook}.mjs`), wt);
    }
    execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "wt"], { cwd: wt });
    const head = (cwd: string) => execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
    assert.notEqual(head(wt), head(main));
    const hookRun = (hook: string, cwd: string, payload: object) =>
      spawnSync(process.execPath, [join(wt, ".claude", "hooks", `subagent-review-registry-${hook}.mjs`)], {
        cwd,
        encoding: "utf8",
        input: JSON.stringify(payload),
        env: { ...process.env, HOME: home, USERPROFILE: home },
        timeout: 60_000,
      });

    // Stop no worktree e Stop no principal: os dois acham o mesmo recibo.
    for (const [id, stopCwd] of [["agent-18113-wt", wt], ["agent-18113-main", main]]) {
      const payload = { agent_id: id, agent_type: "dev-revisor" };
      const start = hookRun("start", wt, payload);
      assert.equal(start.status, 0, start.stderr);
      const stop = hookRun("stop", stopCwd, { ...payload, last_assistant_message: "ok" });
      assert.equal(stop.status, 0, stop.stderr);
      const path = inMain(`data/sessions/subagent-reviews/${id}.json`);
      assert.ok(existsSync(path), start.stderr);
      const record = JSON.parse(readFileSync(path, "utf8"));
      assert.equal(record.status, "completed", stop.stderr);
      assert.equal(record.head_sha, head(wt));
    }
    assert.equal(existsSync(join(wt, "data", "sessions")), false);
  });

  it("fora de repo git, o recibo fica na própria raiz", () => {
    const loose = join(tmp, "loose");
    mkdirSync(loose);
    assert.equal(resolveRegistryRoot(loose), loose);
  });

  it("cleanup-merged-worktrees --report resolve no principal", () => {
    assert.equal(resolveReportArg("data/overnight/261231/report.md", wt), inMain("data/overnight/261231/report.md"));
  });
});
