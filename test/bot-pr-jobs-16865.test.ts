/**
 * test/bot-pr-jobs-16865.test.ts (#16865)
 *
 * Os dois workflows do App `diaria-ci-pr`: o job com o token não roda npm, o
 * patch vindo do job sem segredo só entra nos caminhos esperados, e PR antiga
 * da home é fechada.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve, dirname, delimiter } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

interface Step { uses?: string; run?: string }
interface Job { environment?: string; needs?: string; steps: Step[] }

describe("#16865: token do App fora do job que roda npm", () => {
  for (const file of ["regen-home.yml", "weekly-bug-heatmap.yml"]) {
    it(file, () => {
      const jobs = Object.values(
        (parse(readFileSync(join(ROOT, ".github", "workflows", file), "utf8")) as { jobs: Record<string, Job> }).jobs,
      );
      assert.equal(jobs.length, 2);
      const [build, publish] = jobs;
      assert.equal(build.environment, undefined);
      assert.doesNotMatch(JSON.stringify(build), /secrets\.|create-github-app-token/);
      assert.equal(publish.environment, "bot-pr");
      assert.equal(publish.needs, "build");
      const runs = publish.steps.map((s) => s.run ?? "").join("\n");
      assert.doesNotMatch(runs, /\b(npm|npx|node|tsx)\b +\S/);
      assert.doesNotMatch(JSON.stringify(publish), /setup-node/);
      assert.match(runs, /git apply --index --include=/);
    });
  }

  it("git apply --include deixa de fora arquivo fora dos caminhos publicados", () => {
    const dir = mkdtempSync(join(tmpdir(), "apply-16865-"));
    try {
      const git = (...a: string[]) =>
        execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: dir, encoding: "utf8" });
      git("init", "-q");
      writeFileSync(join(dir, "seed"), "x\n");
      git("add", "seed");
      git("commit", "-qm", "base");
      mkdirSync(join(dir, "workers/site/public/archive/2"), { recursive: true });
      mkdirSync(join(dir, ".github"), { recursive: true });
      writeFileSync(join(dir, "workers/site/public/archive/2/index.html"), "novo\n");
      writeFileSync(join(dir, ".github/evil.sh"), "echo\n");
      git("add", "-A");
      writeFileSync(join(dir, "p.patch"), git("diff", "--cached", "--binary"));
      git("reset", "-q", "--hard");
      git("apply", "--index", "--include=workers/site/public/*", "p.patch");
      assert.ok(existsSync(join(dir, "workers/site/public/archive/2/index.html")));
      assert.ok(!existsSync(join(dir, ".github/evil.sh")));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("#16865: close-stale-regen-prs.sh", { skip: process.platform === "win32" }, () => {
  /** Roda o script com um `gh` falso; `list` ecoa o que o --jq devolveria. */
  function run(keep: string, listRc = 0): { closed: string[]; args: string } {
    const dir = mkdtempSync(join(tmpdir(), "stale-16865-"));
    try {
      writeFileSync(
        join(dir, "gh"),
        `#!/usr/bin/env bash\nif [ "$2" = list ]; then echo "$*" > "${dir}/args"; printf '10\\n11\\n'; exit ${listRc}; fi\necho "$3" >> "${dir}/closed"\n`,
      );
      chmodSync(join(dir, "gh"), 0o755);
      writeFileSync(join(dir, "closed"), "");
      execFileSync("bash", [join(ROOT, ".github/scripts/close-stale-regen-prs.sh")], {
        env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}`, KEEP: keep },
      });
      return {
        closed: readFileSync(join(dir, "closed"), "utf8").split("\n").filter(Boolean),
        args: readFileSync(join(dir, "args"), "utf8"),
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("fecha as outras e mantém a PR desta run", () => {
    const r = run("11");
    assert.deepEqual(r.closed, ["10"]);
    assert.match(r.args, /isCrossRepository \| not/);
    assert.match(r.args, /\^regen-home\//);
  });

  it("sem KEEP (master já tem o conteúdo) fecha todas", () => {
    assert.deepEqual(run("").closed, ["10", "11"]);
  });

  it("falha ao listar não derruba a run nem fecha nada", () => {
    assert.deepEqual(run("", 1).closed, []);
  });
});
