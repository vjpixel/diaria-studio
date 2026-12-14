/**
 * test/pull-master-audience-snapshot-15573.test.ts (#15573, regressão #633)
 *
 * Rodada 261213b (Neo): o snapshot de audiência de 13/12 ficou no checkout
 * principal (`context/audience-profile.md` modificado +
 * `docs/audience-history/2026-12-13.md` untracked), idêntico ao que a PR
 * #15550 levou ao master. O `git pull` cru da Fase 0 do `/diaria-develop`
 * recusou ("would be overwritten") e o checkout ficou atrás do master.
 *
 * `scripts/pull-master.ts` é o pull que esses passos passam a usar. Os testes
 * rodam o CLI de verdade contra um par origin/clone com git REAL, sem rede:
 * com `git pull --ff-only` no lugar do script, o primeiro caso falha.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(REPO, "scripts", "pull-master.ts");

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function write(root: string, rel: string, content: string): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), content);
}

function setup(): { base: string; origin: string; local: string } {
  const base = mkdtempSync(join(tmpdir(), "pull-master-15573-"));
  const origin = join(base, "origin");
  const local = join(base, "local");
  mkdirSync(origin);
  git(origin, "init", "-q", "-b", "master");
  git(origin, "config", "core.autocrlf", "false");
  git(origin, "config", "user.email", "t@example.com");
  git(origin, "config", "user.name", "t");
  write(origin, "context/audience-profile.md", "profile 12-12\n");
  write(origin, "docs/audience-history/2026-12-12.md", "snap 12\n");
  git(origin, "add", "-A");
  git(origin, "commit", "-q", "-m", "init");
  git(base, "clone", "-q", "-c", "core.autocrlf=false", origin, "local");
  git(local, "config", "user.email", "t@example.com");
  git(local, "config", "user.name", "t");
  return { base, origin, local };
}

/** O 0i gera no checkout local; a PR de snapshot é mergeada com `profile` no master. */
function snapshotMergedUpstream(origin: string, local: string, profile = "profile 12-13\n"): void {
  write(local, "context/audience-profile.md", "profile 12-13\n");
  write(local, "docs/audience-history/2026-12-13.md", "snap 13\n");
  write(origin, "context/audience-profile.md", profile);
  write(origin, "docs/audience-history/2026-12-13.md", "snap 13\n");
  write(origin, "scripts/novo.ts", "export {};\n");
  git(origin, "add", "-A");
  git(origin, "commit", "-q", "-m", "chore: snapshot de audiência 2026-12-13");
}

function runCli(root: string): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, ["--import", "tsx", SCRIPT, "--root", root], { cwd: REPO, encoding: "utf8" });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

describe("pull-master.ts — snapshot de audiência no checkout principal (#15573)", () => {
  it("cópias idênticas ao master não travam o pull: checkout chega ao master e fica limpo", () => {
    const { base, origin, local } = setup();
    try {
      snapshotMergedUpstream(origin, local);
      // pré-condição: o pull cru recusa (é o sintoma da issue)
      const raw = spawnSync("git", ["pull", "--ff-only", "origin", "master"], { cwd: local, encoding: "utf8" });
      assert.notEqual(raw.status, 0, "o pull cru deveria recusar com as cópias locais");

      const r = runCli(local);
      assert.equal(r.status, 0, `stderr: ${r.stderr}`);
      assert.match(r.stdout, /^pull-master: ok \(HEAD [0-9a-f]{40}\)/);
      assert.equal(git(local, "rev-parse", "HEAD"), git(origin, "rev-parse", "HEAD"));
      assert.equal(git(local, "status", "--porcelain=v1", "--untracked-files=all"), "");
      assert.ok(existsSync(join(local, "scripts/novo.ts")));
      assert.equal(readFileSync(join(local, "docs/audience-history/2026-12-13.md"), "utf8"), "snap 13\n");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("profile local diferente do master não é descartado: exit 1 e nada some", () => {
    const { base, origin, local } = setup();
    try {
      snapshotMergedUpstream(origin, local, "profile 12-13 (outra máquina)\n");
      const headBefore = git(local, "rev-parse", "HEAD");
      const r = runCli(local);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /pull-master: git pull local falhou: /);
      assert.equal(git(local, "rev-parse", "HEAD"), headBefore);
      assert.equal(readFileSync(join(local, "context/audience-profile.md"), "utf8"), "profile 12-13\n");
      assert.ok(existsSync(join(local, "docs/audience-history/2026-12-13.md")));
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("fora de master não faz pull nem checkout: exit 1 com o aviso", () => {
    const { base, origin, local } = setup();
    try {
      git(local, "checkout", "-q", "-b", "outra");
      snapshotMergedUpstream(origin, local);
      const r = runCli(local);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /checkout local em outra, não em master/);
      assert.equal(git(local, "rev-parse", "--abbrev-ref", "HEAD").trim(), "outra");
      assert.ok(existsSync(join(local, "docs/audience-history/2026-12-13.md")));
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
