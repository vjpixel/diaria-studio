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
import { installDependenciesIfStale } from "../scripts/lib/sync-code-install.ts";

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
});
