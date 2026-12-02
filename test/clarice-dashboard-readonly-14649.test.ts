/**
 * #14649 (follow-up do #14559): a abertura read-only do painel Clarice do
 * Studio tinha perdido o `PRAGMA busy_timeout` (#3021/#6035) e a checagem de
 * versão do Node antes de carregar `node:sqlite` (#4823), porque o módulo
 * passou a importar `DatabaseSync` como valor no topo.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  openClariceDb,
  openClariceDbReadOnly,
  resolveBusyTimeoutMs,
} from "../scripts/lib/clarice-db.ts";
import { buildContactsSummaryLocal } from "../scripts/studio-ui/dashboard-clarice.ts";

const ROOT = resolve(import.meta.dirname, "..");

function withFixture(fn: (path: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "clarice-dashboard-14649-"));
  try {
    const path = join(dir, "fixture.db");
    openClariceDb(path).close();
    fn(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("openClariceDbReadOnly sets busy_timeout and rejects writes", () => {
  withFixture((path) => {
    const db = openClariceDbReadOnly(path);
    try {
      const row = db.prepare("PRAGMA busy_timeout").get() as Record<string, number>;
      assert.equal(Object.values(row)[0], resolveBusyTimeoutMs());
      assert.ok(resolveBusyTimeoutMs() > 0);
      assert.throws(() => db.prepare("DELETE FROM clarice_users").run(), /readonly/i);
    } finally {
      db.close();
    }
  });
});

test("the dashboard's summary connection carries busy_timeout", (t) => {
  withFixture((path) => {
    const prepare = DatabaseSync.prototype.prepare;
    let timeout: number | null = null;
    t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
      if (timeout === null) {
        const row = prepare.call(this, "PRAGMA busy_timeout").get() as Record<string, number>;
        timeout = Object.values(row)[0];
      }
      return prepare.call(this, sql);
    });
    try {
      assert.ok(buildContactsSummaryLocal(path));
    } finally {
      t.mock.restoreAll();
    }
    assert.equal(timeout, resolveBusyTimeoutMs(), "SQLITE_BUSY must wait, not fail instantly");
  });
});

test("dashboard import graph has no static VALUE import of node:sqlite", () => {
  // Um import de valor falha na fase de link do grafo ES num Node sem o
  // builtin, antes de assertSupportedNodeVersion rodar (#4823).
  for (const rel of ["scripts/studio-ui/dashboard-clarice.ts", "scripts/clarice-db-summary.ts"]) {
    const src = readFileSync(join(ROOT, rel), "utf8");
    const valueImports = [...src.matchAll(/^\s*import\s+(?!type\b)[^;]*?from\s+["']node:sqlite["']/gm)];
    assert.deepEqual(valueImports.map((m) => m[0].trim()), [], `${rel} must import node:sqlite only as type`);
  }
});
