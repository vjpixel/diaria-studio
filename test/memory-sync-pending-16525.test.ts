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
const daysAgo = (d: number) => String((NOW - d * 86_400_000) / 1000);

function fakeGit(o: { status?: string; unpushed?: string; at?: string | null }): MemoryGit {
  return (args) => {
    if (args[0] === "status") return o.status ?? "";
    if (args[0] === "symbolic-ref") return "master\n";
    if (args[0] === "rev-list") return o.unpushed ?? "0\n";
    return o.at === undefined ? daysAgo(1) : o.at;
  };
}
const warn = (o: Parameters<typeof fakeGit>[0], failed: string | null = null) =>
  buildMemoryPendingWarning(probeMemoryPending(fakeGit(o), NOW), failed, "/fake/memory");

describe("aviso de pendência (#16525)", () => {
  it("em dia: silêncio", () => assert.equal(warn({}), null));
  it("git ilegível: silêncio", () => {
    assert.equal(buildMemoryPendingWarning(probeMemoryPending(() => null, NOW), null, "/fake/memory"), null);
  });
  it("arquivo sem commit, commit sem push, commit velho e falha anterior avisam", () => {
    assert.match(warn({ status: " M a.md\n?? b.md\n" })!, /2 arquivo\(s\) sem commit/);
    assert.match(warn({ unpushed: "3\n" })!, /3 commit\(s\) sem push/);
    assert.match(warn({ at: daysAgo(8) })!, /há 8 dias/);
    assert.match(warn({}, "conflict")!, /falhou em conflict/);
  });
  it("7 dias exatos ainda não avisam", () => assert.equal(warn({ at: daysAgo(7) }), null));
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
