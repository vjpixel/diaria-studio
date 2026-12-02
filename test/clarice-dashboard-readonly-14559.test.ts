import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openClariceDb } from "../scripts/lib/clarice-db.ts";
import { buildContactsSummaryLocal } from "../scripts/studio-ui/dashboard-clarice.ts";

test("dashboard reads an existing store without changing bytes, mtime, schema or journal mode", () => {
  const dir = mkdtempSync(join(tmpdir(), "clarice-dashboard-14559-"));
  try {
    const path = join(dir, "fixture.db");
    const fixture = openClariceDb(path);
    fixture.exec("INSERT INTO clarice_users (email, sends_count, last_sent_at) VALUES ('fixture@example.invalid', 3, '2026-11-30T12:00:00Z')");
    // A DELETE-mode store makes an unwanted WAL transition observable on disk.
    fixture.exec("PRAGMA journal_mode = DELETE");
    fixture.close();
    const before = readFileSync(path);
    const mtime = statSync(path).mtimeMs;

    const summary = buildContactsSummaryLocal(path);
    assert.ok(summary, "a valid store must produce a summary");
    assert.equal(summary.total, 1);
    assert.deepEqual(readFileSync(path), before, "dashboard must preserve the database bytes");
    assert.equal(statSync(path).mtimeMs, mtime);
    assert.deepEqual(readdirSync(dir), ["fixture.db"], "no WAL/journal sidecars");
    const check = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(check.prepare("PRAGMA journal_mode").get()?.journal_mode, "delete");
      assert.deepEqual({ ...check.prepare("SELECT sends_count, last_sent_at FROM clarice_users").get() },
        { sends_count: 3, last_sent_at: "2026-11-30T12:00:00Z" });
    } finally { check.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("dashboard does not create a missing store or initialize an empty schema", () => {
  const dir = mkdtempSync(join(tmpdir(), "clarice-dashboard-missing-14559-"));
  try {
    assert.equal(buildContactsSummaryLocal(join(dir, "missing.db")), null);
    assert.deepEqual(readdirSync(dir), []);
    const path = join(dir, "empty.db");
    new DatabaseSync(path).close();
    const before = readFileSync(path);
    assert.equal(buildContactsSummaryLocal(path), null);
    assert.deepEqual(readFileSync(path), before);
    const check = new DatabaseSync(path, { readOnly: true });
    try { assert.equal(check.prepare("SELECT count(*) AS n FROM sqlite_master").get()?.n, 0); }
    finally { check.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the dashboard connection rejects SQL writes and executes no initialization SQL", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "clarice-dashboard-connection-14559-"));
  try {
    const path = join(dir, "fixture.db");
    openClariceDb(path).close();
    const prepare = DatabaseSync.prototype.prepare;
    let checked = false;
    const initializationSql: string[] = [];
    const exec = DatabaseSync.prototype.exec;
    t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
      // #14649: busy_timeout is a connection setting, not initialization — allowed.
      if (/^PRAGMA busy_timeout = \d+;$/.test(sql)) return exec.call(this, sql);
      initializationSql.push(sql);
      throw new Error("dashboard must not execute initialization SQL");
    });
    t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
      if (!checked) {
        checked = true;
        assert.throws(() => prepare.call(this, "DELETE FROM clarice_users").run(), /readonly/i);
      }
      return prepare.call(this, sql);
    });
    assert.ok(buildContactsSummaryLocal(path));
    assert.equal(checked, true, "inspect the actual connection used to compute the summary");
    assert.deepEqual(initializationSql, []);
  } finally { t.mock.restoreAll(); rmSync(dir, { recursive: true, force: true }); }
});
