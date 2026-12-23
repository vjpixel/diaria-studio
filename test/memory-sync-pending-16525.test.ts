/** #16525: aviso de pendência/idade e decisão de disparo no início de sessão. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildMemoryPendingWarning,
  probeMemoryPending,
  shouldAutostartMemorySync,
  type MemoryGit,
} from "../scripts/lib/memory-sync-guard.ts";

const NOW = Date.parse("2026-02-01T00:00:00Z");
const daysAgo = (d: number) => new Date(NOW - d * 86_400_000).toISOString();

function fakeGit(o: { status?: string | null; unpushed?: string | null }): MemoryGit {
  return (args) => {
    if (args[0] === "status") return o.status === undefined ? "" : o.status;
    if (args[0] === "symbolic-ref") return "master\n";
    return o.unpushed === undefined ? "0\n" : o.unpushed;
  };
}
const warn = (
  o: Parameters<typeof fakeGit>[0],
  sync: { failedStep?: string; lastOkAt?: string | null } = {},
) =>
  buildMemoryPendingWarning(
    probeMemoryPending(fakeGit(o)),
    { failedStep: sync.failedStep ?? null, lastOkAt: sync.lastOkAt === undefined ? daysAgo(1) : sync.lastOkAt },
    "/fake/memory",
    NOW,
  );

describe("aviso de pendência (#16525)", () => {
  it("em dia: silêncio", () => assert.equal(warn({}), null));
  it("git que falha não vira zero pendência", () => {
    assert.match(warn({ status: null })!, /não deu para conferir/);
    assert.match(warn({ unpushed: null })!, /não deu para conferir/);
  });
  it("arquivo sem commit, commit sem push e falha anterior avisam", () => {
    assert.match(warn({ status: " M a.md\n?? b.md\n" })!, /2 arquivo\(s\) sem commit/);
    assert.match(warn({ unpushed: "3\n" })!, /3 commit\(s\) sem push/);
    assert.match(warn({}, { failedStep: "conflict" })!, /falhou em conflict/);
  });
  it("sem sucesso registrado, ou há mais de 3 dias, avisa", () => {
    assert.match(warn({}, { lastOkAt: null })!, /nenhuma sincronização bem-sucedida/);
    assert.match(warn({}, { lastOkAt: daysAgo(4) })!, /há 4 dias/);
    assert.equal(warn({}, { lastOkAt: daysAgo(3) }), null);
  });
});

describe("disparo no início de sessão (#16525)", () => {
  const base = { connected: true, hasSyncTask: false, testContext: false, lastAttemptAt: null, nowMs: NOW };
  it("dispara em máquina conectada sem a task", () => assert.equal(shouldAutostartMemorySync(base), true));
  it("não dispara no 300, em teste, desconectada ou há menos de 1h", () => {
    assert.equal(shouldAutostartMemorySync({ ...base, hasSyncTask: true }), false);
    assert.equal(shouldAutostartMemorySync({ ...base, testContext: true }), false);
    assert.equal(shouldAutostartMemorySync({ ...base, connected: false }), false);
    const recent = new Date(NOW - 60_000).toISOString();
    assert.equal(shouldAutostartMemorySync({ ...base, lastAttemptAt: recent }), false);
  });
});
