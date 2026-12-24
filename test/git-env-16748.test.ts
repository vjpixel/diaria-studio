/**
 * #16748 — no Git for Windows, `GIT_REDIRECT_STDERR=2>&1` joga o erro do git no
 * stdout: o preflight do `gh pr create` avisava em vez de negar. Fora do Windows
 * o git ignora a variável, então o que prova o conserto no CI é o ambiente que o
 * filho recebe.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { gitEnv } from "../scripts/lib/git-env.ts";
import { git as preflightGit, runPreflight } from "../scripts/check-pr-create-preflight.ts";
import { getDiffLineStats } from "../scripts/lib/diff-line-stats.ts";
import { defaultSpawn } from "../scripts/lib/git-sync.ts";
import { createRealTrainRunner } from "../scripts/lib/merge-train-live.ts";

const VARS = ["GIT_REDIRECT_STDIN", "GIT_REDIRECT_STDOUT", "GIT_REDIRECT_STDERR"];
const PROBE = ["-e", "process.stdout.write(String(process.env.GIT_REDIRECT_STDERR))"];

describe("ambiente dos processos git (#16748)", () => {
  const saved = process.env.GIT_REDIRECT_STDERR;
  const root = mkdtempSync(join(tmpdir(), "git-env-16748-"));

  before(() => {
    process.env.GIT_REDIRECT_STDERR = "2>&1";
    const git = (...args: string[]) => {
      const r = spawnSync("git", args, { cwd: root, encoding: "utf8", env: gitEnv() });
      assert.equal(r.status, 0, r.stderr);
    };
    git("init", "-q");
    git("config", "user.email", "teste@example.com");
    git("config", "user.name", "teste");
    git("config", "commit.gpgsign", "false");
    writeFileSync(join(root, "a.txt"), "a\n");
    git("add", "a.txt");
    git("commit", "-q", "-m", "base");
    git("branch", "base");
  });

  after(() => {
    if (saved === undefined) delete process.env.GIT_REDIRECT_STDERR;
    else process.env.GIT_REDIRECT_STDERR = saved;
    rmSync(root, { recursive: true, force: true });
  });

  it("gitEnv tira as três variáveis, em qualquer caixa, sem alterar a origem", () => {
    const source: NodeJS.ProcessEnv = { PATH: "p", Git_Redirect_Stderr: "2>&1" };
    for (const name of VARS) source[name] = "x";
    assert.deepEqual(gitEnv(source), { PATH: "p" });
    assert.equal(source.GIT_REDIRECT_STDERR, "x");
  });

  it("o filho do preflight, do sync e do trem não recebe a variável", () => {
    const alias = preflightGit(["-c", "alias.probe=!echo x${GIT_REDIRECT_STDERR}x", "probe"], root);
    assert.equal(alias.stdout.trim(), "xx", alias.stderr);
    assert.equal(defaultSpawn(process.execPath, PROBE).stdout, "undefined");
    assert.equal(createRealTrainRunner(root).exec(process.execPath, PROBE).stdout, "undefined");
  });

  it("getDiffLineStats não repassa a variável ao git", () => {
    let env: NodeJS.ProcessEnv | undefined;
    const spawnFn = ((_cmd: string, _args: string[], options: { env?: NodeJS.ProcessEnv }) => {
      env = options.env;
      return { status: 0, stdout: "", stderr: "" };
    }) as unknown as typeof spawnSync;
    getDiffLineStats("base", "HEAD", { spawnFn });
    assert.ok(env, "sem env o filho herda o ambiente inteiro");
    assert.equal(env.GIT_REDIRECT_STDERR, undefined);
  });

  // As chamadas destes dois não passam por ponto injetável: confere o texto.
  it("todo spawn de git da limpeza e da triagem de worktrees passa env: gitEnv()", () => {
    for (const file of ["cleanup-merged-worktrees.ts", "triage-preserved-worktrees.ts"]) {
      const source = readFileSync(join(import.meta.dirname, "..", "scripts", file), "utf8");
      const calls = [...source.matchAll(/spawnSync\((?:"git"|cmd), [\s\S]*?\);/g)].map((m) => m[0]);
      assert.ok(calls.length > 0, file);
      for (const call of calls) assert.match(call, /env: gitEnv\(\)/, `${file}: ${call}`);
    }
  });

  it("preflight com a variável ligada ainda nega o documento fora do commit", async () => {
    const { code, result } = await runPreflight(["--base", "base", "--body-stdin"], root, {
      readStdin: () => "x",
      bodyUnknownFromEnv: () => undefined,
    });
    assert.equal(code, 1, JSON.stringify(result));
    assert.match(result.deny.join(), /não existe/);
  });
});
