/**
 * #17434 — versão instalada diferente da do lock, fora do Neo: o sync avisa e
 * não instala.
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installDependenciesIfStale } from "../scripts/lib/sync-code-install.ts";
import { main } from "../scripts/sync-code.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Checkout com o lock pedindo `wanted` e o `node_modules` com `installed`. */
function checkout(wanted: string, installed: string): string {
  const root = mkdtempSync(join(tmpdir(), "dep-17434-"));
  dirs.push(root);
  mkdirSync(join(root, ".git"));
  mkdirSync(join(root, "node_modules"));
  const lock = (version: string) => JSON.stringify({ packages: { "node_modules/unbash": { version } } });
  writeFileSync(join(root, "package-lock.json"), lock(wanted));
  writeFileSync(join(root, "node_modules", ".package-lock.json"), lock(installed));
  return root;
}

const offNeo = {
  isNeo: () => false,
  runInstall: () => assert.fail("não instala fora do Neo"),
};

describe("#17434: versão instalada diferente da do lock, fora do Neo", () => {
  it("marca `stale` sem instalar", () => {
    const r = installDependenciesIfStale(checkout("6.0.6", "4.0.3"), offNeo);
    assert.equal(r.status, "skipped");
    assert.equal(r.stale, true);
    assert.match(r.detail, /1 com versão diferente \(unbash\)/);
    assert.doesNotMatch(r.detail, /npm ci/);
  });

  it("versão igual: nada a avisar", () => {
    const r = installDependenciesIfStale(checkout("6.0.6", "6.0.6"), offNeo);
    assert.equal(r.status, "up_to_date");
    assert.equal(r.stale, undefined);
  });

  it("`node_modules` por symlink: não marca", () => {
    const other = checkout("4.0.3", "4.0.3");
    const root = checkout("6.0.6", "4.0.3");
    rmSync(join(root, "node_modules"), { recursive: true });
    symlinkSync(join(other, "node_modules"), join(root, "node_modules"), "junction");
    const r = installDependenciesIfStale(root, offNeo);
    assert.equal(r.status, "skipped");
    assert.equal(r.stale, undefined);
  });

  it("o sync põe o aviso em `warnings` e no stderr", (t) => {
    const logs: string[] = [];
    let err = "";
    t.mock.method(console, "log", (s: string) => void logs.push(s));
    t.mock.method(process.stderr, "write", (s: string) => ((err += s), true));
    const root = checkout("6.0.6", "4.0.3");
    main({
      sync: () =>
        ({
          outcome: "already_up_to_date",
          proceed: true,
          branch_before: "master",
          up_to_date: true,
          commits_behind: 0,
          warnings: [],
          stale_autostash_count: 0,
          preserved_stash: null,
        }) as never,
      install: (_root, deps) => installDependenciesIfStale(root, { ...deps, ...offNeo }),
      argv: ["node", "sync-code.ts"],
    });
    t.mock.restoreAll();
    assert.match(JSON.parse(logs[0]).warnings[0], /WARN \(#17434\).*unbash.*npm install --no-save/);
    assert.match(err, /WARN \(#17434\)/);
  });
});
