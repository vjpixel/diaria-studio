/**
 * #17555 — `ln -s` repetido cria `node_modules/node_modules` apontando para o
 * próprio `node_modules`, e o `npm install` seguinte prevê remover os pacotes.
 * Os casos do hook ficam em `worktree-node-modules-guard.test.ts`.
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkNestedNodeModules } from "../scripts/lib/worktree-node-modules-guard.ts";
import { installDependenciesIfStale, type DependencyInstallDeps } from "../scripts/lib/sync-code-install.ts";
import { main } from "../scripts/sync-code.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const lockOf = (names: string[]) =>
  JSON.stringify({ packages: Object.fromEntries(names.map((n) => [`node_modules/${n}`, { link: true }])) });

/** Checkout defasado (o lock pede `a` e `b`, só `a` instalado). */
function checkout(): string {
  const root = mkdtempSync(join(tmpdir(), "self-link-17555-"));
  dirs.push(root);
  mkdirSync(join(root, ".git"));
  mkdirSync(join(root, "node_modules", "a"), { recursive: true });
  writeFileSync(join(root, "package-lock.json"), lockOf(["a", "b"]));
  writeFileSync(join(root, "node_modules", ".package-lock.json"), lockOf(["a"]));
  return root;
}

const nestedOf = (root: string) => join(root, "node_modules", "node_modules");
const link = (target: string, path: string) => symlinkSync(target, path, "junction");
const present = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

function install(root: string) {
  const seen: boolean[] = [];
  const result = installDependenciesIfStale(root, {
    anyMachine: true,
    runInstall: () => {
      seen.push(present(nestedOf(root)));
      writeFileSync(join(root, "node_modules", ".package-lock.json"), lockOf(["a", "b"]));
      return { status: 0, detail: "exit 0" };
    },
  });
  return { result, seen };
}

/** Roda o `main` do sync com o git de mentira e devolve o que a instalação e os avisos disseram. */
function sync(root: string, anyMachine = false, lock?: DependencyInstallDeps["lock"]) {
  const warnings: string[] = [];
  let result: ReturnType<typeof installDependenciesIfStale> | undefined;
  main({
    sync: () =>
      ({
        outcome: "already_up_to_date",
        proceed: true,
        branch_before: "master",
        up_to_date: true,
        commits_behind: 0,
        warnings,
        stale_autostash_count: 0,
        preserved_stash: null,
      }) as never,
    install: (_root, deps) =>
      (result = installDependenciesIfStale(root, {
        ...deps,
        anyMachine,
        lock,
        isNeo: () => false,
        runInstall: () => assert.fail("não instala"),
      })),
    argv: ["node", "sync-code.ts"],
  });
  return { result, warnings };
}

describe("#17555: link de node_modules para si mesmo", () => {
  it("é removido antes de instalar, com aviso no detail, sem tocar nos pacotes", () => {
    const root = checkout();
    link(join(root, "node_modules"), nestedOf(root));
    assert.equal(checkNestedNodeModules(root).kind, "self-link");

    const { result, seen } = install(root);
    assert.equal(result.status, "installed");
    assert.match(result.detail, /removido o link para si mesmo/);
    assert.deepEqual(seen, [false], "o npm só roda depois do unlink");
    assert.ok(existsSync(join(root, "node_modules", "a")));
  });

  it("diretório real aninhado: recusa e não remove", () => {
    const root = checkout();
    mkdirSync(join(nestedOf(root), "dentro"), { recursive: true });

    const { result, seen } = install(root);
    assert.equal(result.status, "failed");
    assert.match(result.detail, /não instala: .*não é link/);
    assert.deepEqual(seen, []);
    assert.ok(existsSync(join(nestedOf(root), "dentro")));
  });

  it("link para outro lugar: recusa e não remove", () => {
    const other = checkout();
    const root = checkout();
    link(join(other, "node_modules"), nestedOf(root));

    const { result, seen } = install(root);
    assert.equal(result.status, "failed");
    assert.match(result.detail, /link para outro lugar/);
    assert.deepEqual(seen, []);
    assert.ok(present(nestedOf(root)));
  });

  it("link quebrado: recusa (não é tratado como ausente)", () => {
    const root = checkout();
    link(join(root, "nao-existe"), nestedOf(root));
    assert.equal(checkNestedNodeModules(root).kind, "unsafe");
    assert.deepEqual(install(root).seen, []);
    assert.ok(present(nestedOf(root)));
  });

  it("caso normal: nada muda", () => {
    const root = checkout();
    assert.equal(checkNestedNodeModules(root).kind, "none");
    const { result, seen } = install(root);
    assert.equal(result.status, "installed");
    assert.doesNotMatch(result.detail, /link/);
    assert.deepEqual(seen, [false]);
  });

  it("unlink falha: `failed`, sem chamar o npm e sem mandar instalar", () => {
    const root = checkout();
    link(join(root, "node_modules"), nestedOf(root));
    const result = installDependenciesIfStale(root, {
      anyMachine: true,
      unlink: () => {
        throw new Error("EACCES");
      },
      runInstall: () => assert.fail("não instala com o link no lugar"),
    });
    assert.equal(result.status, "failed");
    assert.equal(result.anomaly, true);
    assert.match(result.detail, /unlink de .* falhou \(EACCES\)/);
    assert.ok(present(nestedOf(root)));
  });

  for (const [name, stale] of [["up_to_date", false], ["fora do Neo, defasado", true]] as const) {
    it(`sem instalar (${name}): avisa, não remove, e o sync põe em warnings`, (t) => {
      const root = checkout();
      if (!stale) writeFileSync(join(root, "package-lock.json"), lockOf(["a"]));
      link(join(root, "node_modules"), nestedOf(root));
      t.mock.method(console, "log", () => {});
      t.mock.method(process.stderr, "write", () => true);
      const { result, warnings } = sync(root);
      assert.equal(result?.status, stale ? "skipped" : "up_to_date");
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /numa chamada separada, com unlink/);
      assert.doesNotMatch(warnings[0], /rode 'npm install/);
      assert.ok(present(nestedOf(root)));
    });
  }

  it("recusa por anomalia: o aviso do sync não manda rodar npm install", (t) => {
    const root = checkout();
    mkdirSync(nestedOf(root));
    t.mock.method(console, "log", () => {});
    t.mock.method(process.stderr, "write", () => true);
    const { warnings } = sync(root, true);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /não instala: .*resolva isso antes de instalar/);
    assert.doesNotMatch(warnings[0], /rode 'npm install/);
  });

  it("lock ocupado: não cita o aninhado, e o aviso nomeia o lock", (t) => {
    const root = checkout();
    mkdirSync(nestedOf(root));
    t.mock.method(console, "log", () => {});
    t.mock.method(process.stderr, "write", () => true);
    const lock = { path: join(root, ".git", "diaria-npm-install.lock"), acquire: () => false, release: () => {} };
    const { result, warnings } = sync(root, true, lock);
    assert.equal(result?.blockedByLock, true);
    assert.equal(result?.anomaly, undefined);
    assert.equal(warnings.length, 1);
    assert.ok(!warnings[0].includes(nestedOf(root)), warnings[0]);
    assert.ok(warnings[0].includes(`apague o diretório de lock ${lock.path} e`), warnings[0]);
  });
});
