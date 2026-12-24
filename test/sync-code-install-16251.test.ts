/**
 * #16251 — no Neo, lockfile que não bate com o node_modules dispara a
 * instalação; falha vira resultado `failed` (aviso), nunca exceção.
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installDependenciesIfStale, resolveNpmCli, type DependencyInstallDeps } from "../scripts/lib/sync-code-install.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const lockOf = (names: string[]) =>
  JSON.stringify({ packages: Object.fromEntries(names.map((n) => [`node_modules/${n}`, { link: true }])) });

function checkout(wanted: string[], installed: string[]): string {
  const root = mkdtempSync(join(tmpdir(), "sync-install-16251-"));
  dirs.push(root);
  mkdirSync(join(root, ".git"));
  mkdirSync(join(root, "node_modules"));
  writeFileSync(join(root, "package-lock.json"), lockOf(wanted));
  writeFileSync(join(root, "node_modules", ".package-lock.json"), lockOf(installed));
  return root;
}

function deps(status: number | null = 0, effect?: (root: string) => void) {
  const calls: string[] = [];
  const d: DependencyInstallDeps = {
    isNeo: () => true,
    runInstall: (root) => {
      calls.push(root);
      effect?.(root);
      return { status, detail: `exit ${status}` };
    },
  };
  return { d, calls };
}

const installs = (names: string[]) => (root: string) =>
  writeFileSync(join(root, "node_modules", ".package-lock.json"), lockOf(names));

describe("installDependenciesIfStale (#16251)", () => {
  it("lockfile igual: não instala", () => {
    const { d, calls } = deps();
    assert.equal(installDependenciesIfStale(checkout(["a"], ["a"]), d).status, "up_to_date");
    assert.equal(calls.length, 0);
  });

  it("lockfile diferente (worker novo): instala e solta o lock", () => {
    const root = checkout(["a", "b"], ["a"]);
    const { d, calls } = deps(0, installs(["a", "b"]));
    assert.equal(installDependenciesIfStale(root, d).status, "installed");
    assert.deepEqual(calls, [root]);
    // Lock solto: uma segunda defasagem instala de novo.
    writeFileSync(join(root, "package-lock.json"), lockOf(["a", "b", "c"]));
    installDependenciesIfStale(root, d);
    assert.equal(calls.length, 2);
  });

  it("instalação falha: vira `failed`, sem lançar", () => {
    const r = installDependenciesIfStale(checkout(["a", "b"], ["a"]), deps(1).d);
    assert.equal(r.status, "failed");
    assert.match(r.detail, /exit 1/);
  });

  it("instalação lança: vira `failed`", () => {
    const r = installDependenciesIfStale(checkout(["a", "b"], ["a"]), {
      isNeo: () => true,
      runInstall: () => {
        throw new Error("EPERM");
      },
    });
    assert.equal(r.status, "failed");
    assert.match(r.detail, /EPERM/);
  });

  it("npm sai 0 mas segue defasado: `failed`", () => {
    assert.equal(installDependenciesIfStale(checkout(["a", "b"], ["a"]), deps(0).d).status, "failed");
  });

  it("fora do Neo: não instala", () => {
    const { d, calls } = deps();
    const r = installDependenciesIfStale(checkout(["a", "b"], ["a"]), { ...d, isNeo: () => false });
    assert.equal(r.status, "skipped");
    assert.equal(calls.length, 0);
  });

  it("#16658: `anyMachine` instala fora do Neo", () => {
    const { d, calls } = deps();
    installDependenciesIfStale(checkout(["a", "b"], ["a"]), { ...d, isNeo: () => false, anyMachine: true });
    assert.equal(calls.length, 1);
  });

  it("worktree vinculado (.git arquivo): não instala", () => {
    const root = checkout(["a", "b"], ["a"]);
    rmSync(join(root, ".git"), { recursive: true });
    writeFileSync(join(root, ".git"), "gitdir: /x\n");
    const { d, calls } = deps();
    assert.equal(installDependenciesIfStale(root, d).status, "skipped");
    assert.equal(calls.length, 0);
  });

  it("node_modules por junction/symlink: não instala", () => {
    const main = checkout(["a"], ["a"]);
    const root = checkout(["a", "b"], ["a"]);
    rmSync(join(root, "node_modules"), { recursive: true });
    symlinkSync(join(main, "node_modules"), join(root, "node_modules"), "junction");
    const { d, calls } = deps();
    assert.equal(installDependenciesIfStale(root, d).status, "skipped");
    assert.equal(calls.length, 0);
  });

  it("outra instalação em curso: não instala", () => {
    const { d, calls } = deps();
    const r = installDependenciesIfStale(checkout(["a", "b"], ["a"]), {
      ...d,
      lock: { path: "x", acquire: () => false, release: () => {} },
    });
    assert.equal(r.status, "skipped");
    // #16418: o skip por lock é marcado e diz o que está defasado.
    assert.equal(r.blockedByLock, true);
    assert.match(r.detail, /lock de instalação ocupado \(x\); /);
    assert.equal(calls.length, 0);
  });

  it("#16418: os outros skips não são marcados como lock, e lockfile igual nem consulta o lock", () => {
    const lock = { path: "x", acquire: () => false, release: () => {} };
    const fora = installDependenciesIfStale(checkout(["a", "b"], ["a"]), { isNeo: () => false, lock });
    assert.equal(fora.blockedByLock, undefined);
    assert.equal(installDependenciesIfStale(checkout(["a"], ["a"]), { isNeo: () => true, lock }).status, "up_to_date");
  });

  it("sync consumiu o orçamento de tempo: não começa a instalar", () => {
    const { d, calls } = deps();
    const r = installDependenciesIfStale(checkout(["a", "b"], ["a"]), { ...d, elapsedMs: 500_000 });
    assert.equal(r.status, "failed");
    assert.equal(calls.length, 0);
  });
});

describe("resolveNpmCli (#16658)", () => {
  const tail = ["node_modules", "npm", "bin", "npm-cli.js"];
  const win = join("/nodejs", ...tail);
  const posix = join("/usr/local", "lib", ...tail);

  it("layout Windows: ao lado do node", () => {
    assert.equal(resolveNpmCli(join("/nodejs", "node.exe"), (p) => p === win).cli, win);
  });

  it("layout Linux/Mac: <prefix>/lib/node_modules", () => {
    assert.equal(resolveNpmCli(join("/usr/local", "bin", "node"), (p) => p === posix).cli, posix);
  });

  it("nenhum dos dois: null, com os caminhos tentados", () => {
    const r = resolveNpmCli(join("/usr/local", "bin", "node"), () => false);
    assert.equal(r.cli, null);
    assert.equal(r.tried.length, 2);
  });
});
