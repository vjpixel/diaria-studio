/**
 * #16786: depois do `end`, o sync do Drive devolve o arquivo real sem `endedAt`
 * e o beacon renovava o heartbeat, ressuscitando a coordenadora e as reservas.
 * Tudo em tmpdir, nunca no `data/` real.
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  claimIssue,
  claimIssueAutoRegistering,
  endSession,
  heartbeat,
  isIssueClaimedByOther,
  listActiveSessions,
  planSessionGc,
  registerSession,
  sessionFilePath,
  sessionLifecycleLogPath,
  sessionsDir,
} from "../scripts/lib/session-registry.ts";
// @ts-expect-error -- hook .mjs sem tipos
import { findExistingSessionFile } from "../.claude/hooks/session-beacon.mjs";
// @ts-expect-error -- hook .mjs sem tipos
import { readActiveCoordinatorScan } from "../.claude/hooks/block-gh-pr-merge-subagent.mjs";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const TAG = "300";
const SID = "11111111-2222-3333-4444-555555555555";

/** Sessão registrada, com claim, encerrada, e o arquivo de antes do `end` devolvido. */
function resurrected(opts: { heartbeatAfterEnd?: boolean } = {}): { root: string; path: string } {
  const root = join(tmpdir(), `session-ended-16786-${process.pid}-${Math.random().toString(36).slice(2)}`);
  roots.push(root);
  mkdirSync(sessionsDir(root), { recursive: true });
  const startedAt = new Date(Date.now() - 60_000).toISOString();
  registerSession(root, "overnight", SID, { tag: TAG, startedAt });
  claimIssue(root, "overnight", SID, 16786, TAG);
  const path = sessionFilePath(root, "overnight", TAG, SID);
  const before = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(endSession(root, "overnight", SID, TAG), true);
  if (opts.heartbeatAfterEnd) before.lastHeartbeat = new Date(Date.now() + 1000).toISOString();
  writeFileSync(path, JSON.stringify(before), "utf8");
  return { root, path };
}

describe("#16786: sessão encerrada devolvida pelo sync", () => {
  for (const heartbeatAfterEnd of [false, true]) {
    it(`não volta a ficar viva (heartbeat renovado depois do end: ${heartbeatAfterEnd})`, () => {
      const { root } = resurrected({ heartbeatAfterEnd });
      assert.deepEqual(listActiveSessions(root), []);
      assert.equal(isIssueClaimedByOther(root, 16786, "outra-sessao"), null);
      assert.equal(heartbeat(root, "overnight", SID, {}, TAG), false);
      assert.equal(planSessionGc(root, { localMachineTag: TAG })[0]?.action, "removed");
    });
  }

  it("o beacon não escolhe o arquivo encerrado", () => {
    const { root } = resurrected();
    assert.equal(findExistingSessionFile(sessionsDir(root), SID), null);
  });

  it("o guard de merge não conta a coordenadora encerrada", () => {
    const { root } = resurrected({ heartbeatAfterEnd: true });
    const scan = readActiveCoordinatorScan(root, Date.now() + 2000, { crossMachine: true });
    assert.equal(scan.ids.size, 0);
  });

  it("cópia com endedAt basta, sem evento de ciclo de vida", () => {
    const { root, path } = resurrected({ heartbeatAfterEnd: true });
    rmSync(sessionLifecycleLogPath(root));
    const record = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(`${path}.conflict1`, JSON.stringify({ ...record, endedAt: new Date().toISOString() }), "utf8");
    assert.deepEqual(listActiveSessions(root), []);
    assert.equal(findExistingSessionFile(sessionsDir(root), SID), null);
  });

  it("novo register depois do end é sessão viva, sem as reservas antigas", () => {
    const { root } = resurrected({ heartbeatAfterEnd: true });
    registerSession(root, "overnight", SID, { tag: TAG });
    const [session] = listActiveSessions(root);
    assert.equal(session?.sessionId, SID);
    assert.deepEqual(session?.claimed_issues, []);
    assert.equal(findExistingSessionFile(sessionsDir(root), SID), `overnight-${TAG}-${SID}.json`);
  });

  it("claim depois do end não grava no registro encerrado", () => {
    const { root } = resurrected();
    const result = claimIssueAutoRegistering(root, "continuo", SID, 7, TAG);
    assert.equal(result.ok, true);
    assert.deepEqual(listActiveSessions(root)[0]?.claimed_issues, [7]);
  });

  it("o end carimba o arquivo real antes de apagar", () => {
    const { root, path } = resurrected();
    rmSync(path);
    assert.equal(existsSync(sessionLifecycleLogPath(root)), true);
  });
});
