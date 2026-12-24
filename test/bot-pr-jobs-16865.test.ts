/**
 * test/bot-pr-jobs-16865.test.ts (#16865)
 *
 * Os dois workflows do App `diaria-ci-pr`: o job com o token não roda npm, o
 * patch vindo do job sem segredo só entra nos caminhos esperados, e PR antiga
 * da home é fechada.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, renameSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve, dirname, delimiter } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

interface Step { uses?: string; run?: string; with?: { ref?: string } }
interface Job { if?: string; environment?: string; needs?: string; outputs?: object; steps: Step[] }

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
      assert.match(runs, /bash \.github\/scripts\/apply-bot-patch\.sh/);
      assert.doesNotMatch(runs, /git apply/);
      // O build não escolhe o código que roda com o token.
      assert.equal(build.if, "github.ref == 'refs/heads/master'");
      assert.deepEqual(Object.keys(build.outputs ?? {}), ["changed"]);
      const checkout = publish.steps.find((s) => s.uses?.startsWith("actions/checkout@"));
      assert.equal(checkout?.with?.ref, "${{ github.sha }}");
    });
  }

});

describe("#16865: apply-bot-patch.sh", { skip: process.platform === "win32" }, () => {
  /** Gera o patch de `mudar` sobre uma base com `alvo.sh` e o aplica. */
  function apply(mudar: (dir: string) => void, allowed: string[]) {
    const dir = mkdtempSync(join(tmpdir(), "apply-16865-"));
    try {
      const git = (...a: string[]) =>
        execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: dir, encoding: "utf8" });
      git("init", "-q");
      writeFileSync(join(dir, "alvo.sh"), "linha 1\nlinha 2\nlinha 3\n");
      git("add", "alvo.sh");
      git("commit", "-qm", "base");
      mkdirSync(join(dir, "pub/archive/2"), { recursive: true });
      mudar(dir);
      git("add", "-A");
      writeFileSync(join(dir, ".git/p.patch"), git("diff", "--cached", "--binary", "-M"));
      git("reset", "-q", "--hard");
      const r = spawnSync("bash", [join(ROOT, ".github/scripts/apply-bot-patch.sh"), ".git/p.patch", ...allowed], {
        cwd: dir,
        encoding: "utf8",
      });
      return { status: r.status, staged: git("diff", "--cached", "--name-only", "--no-renames").trim().split("\n") };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("aplica o que está no escopo e deixa de fora o resto", () => {
    const r = apply((dir) => {
      writeFileSync(join(dir, "pub/archive/2/index.html"), "novo\n");
      writeFileSync(join(dir, "evil.sh"), "echo\n");
    }, ["pub/archive", "pub/index.html"]);
    assert.equal(r.status, 0);
    assert.deepEqual(r.staged, ["pub/archive/2/index.html"]);
  });

  it("rename de fora para dentro do escopo (apagaria o original) falha", () => {
    const r = apply((dir) => renameSync(join(dir, "alvo.sh"), join(dir, "pub/archive/alvo.sh")), ["pub/archive"]);
    assert.notEqual(r.status, 0);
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
