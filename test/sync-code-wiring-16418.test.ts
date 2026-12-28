/**
 * #16418 — ligação em `sync-code.ts`: campo `dependencies` no JSON e aviso.
 * `sync` e `install` injetados: nenhum git, nenhum npm.
 */
import { describe, it, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { main } from "../scripts/sync-code.ts";
import type { GitSyncOutcome, GitSyncResult } from "../scripts/lib/git-sync.ts";
import type { DependencyInstallResult } from "../scripts/lib/sync-code-install.ts";

function syncResult(outcome: GitSyncOutcome): GitSyncResult {
  return {
    outcome,
    message: "fake",
    branch_before: "master",
    warnings: [],
    proceed: true,
    up_to_date: true,
    commits_behind: 0,
    preserved_stash: null,
    stale_autostash_count: 0,
  };
}

function run(
  t: TestContext,
  dependencies: DependencyInstallResult,
  outcome: GitSyncOutcome = "synced",
  argv: string[] = [],
) {
  const out: string[] = [];
  const err: string[] = [];
  const roots: string[] = [];
  const log = t.mock.method(console, "log", (s: string) => void out.push(s));
  const stderr = t.mock.method(process.stderr, "write", (s: string) => (err.push(s), true));
  try {
    main({
      argv,
      sync: () => syncResult(outcome),
      install: (root) => {
        roots.push(root);
        return dependencies;
      },
    });
  } finally {
    log.mock.restore();
    stderr.mock.restore();
  }
  return { json: JSON.parse(out.join("\n")), stderr: err.join(""), roots };
}

describe("sync-code.ts: ligação da instalação de dependências (#16418)", () => {
  it("#16658: `--install-deps` liga `anyMachine`; sem a flag fica desligado", (t) => {
    const seen: (boolean | undefined)[] = [];
    t.mock.method(console, "log", () => {});
    for (const argv of [["--install-deps"], []]) {
      main({
        argv,
        sync: () => syncResult("synced"),
        install: (_root, d) => {
          seen.push(d?.anyMachine);
          return { status: "up_to_date", detail: "ok" };
        },
      });
    }
    assert.deepEqual(seen, [true, false]);
  });

  for (const dep of [
    { status: "failed", detail: "exit 1" },
    { status: "skipped", blockedByLock: true, detail: "lock ocupado" },
  ] as DependencyInstallResult[]) {
    it(`#16658: aviso (${dep.status}) fala em rodada com --install-deps e em edição sem a flag`, (t) => {
      const comFlag = run(t, dep, "synced", ["--install-deps"]).json.warnings.join();
      assert.match(comFlag, /A rodada segue/);
      assert.doesNotMatch(comFlag, /A edição segue/);
      assert.match(run(t, dep).json.warnings.join(), /A edição segue/);
    });
  }

  it("instalou: campo `dependencies` no JSON, sem aviso", (t) => {
    const dep: DependencyInstallResult = { status: "installed", detail: "ok" };
    const r = run(t, dep);
    assert.deepEqual(r.json.dependencies, dep);
    assert.deepEqual(r.json.warnings, []);
    assert.equal(r.roots.length, 1);
  });

  it("falhou: aviso no JSON e no stderr", (t) => {
    const r = run(t, { status: "failed", detail: "exit 1" });
    assert.equal(r.json.dependencies.status, "failed");
    assert.match(r.json.warnings.join(), /#16251.*exit 1/);
    assert.match(r.stderr, /dependências não instaladas — exit 1/);
  });

  it("skip por lock: aviso no JSON e no stderr", (t) => {
    const r = run(t, { status: "skipped", blockedByLock: true, lockPath: "/x/l", detail: "lock de instalação ocupado (/x/l)" });
    assert.match(r.json.warnings.join(), /#16418.*\/x\/l/);
    assert.match(r.stderr, /apague o diretório de lock \/x\/l e/);
  });

  it("skip comum (fora do Neo): sem aviso", (t) => {
    const r = run(t, { status: "skipped", detail: "só roda no Neo" });
    assert.deepEqual(r.json.warnings, []);
  });

  for (const outcome of ["worktree_refused", "sync_in_progress"] as const) {
    it(`${outcome}: não instala nem cria o campo`, (t) => {
      const r = run(t, { status: "installed", detail: "x" }, outcome);
      assert.equal(r.roots.length, 0);
      assert.equal("dependencies" in r.json, false);
    });
  }
});
