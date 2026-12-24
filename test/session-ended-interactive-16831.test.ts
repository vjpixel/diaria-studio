/**
 * #16831: o fim de uma `interactive` vai para o log de ciclo de vida, e a
 * autoautorização de merge ignora sessão encerrada. Registro ressuscitado em
 * tmpdir, sem cópia carimbada; nunca no `data/` real.
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  endSession,
  listActiveSessions,
  machineTag,
  readSessionLifecycleEvents,
  registerSession,
  sessionFilePath,
  sessionsDir,
  type SessionKind,
} from "../scripts/lib/session-registry.ts";
import { summarizeSessionLifecycle } from "../scripts/lib/session-lifecycle-report.ts";
import { endedSessionsFromLifecycle } from "../scripts/lib/github-claim-marker.ts";
// @ts-expect-error -- hook .mjs sem tipos
import { readLiveInteractiveRegistrationFor, readLiveSelfAuthorizationFor } from "../.claude/hooks/block-gh-pr-merge-subagent.mjs";

const TAG = machineTag();
const SID = "bbbbbbbb-1111-2222-3333-444444444444";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function register(kind: SessionKind): { root: string; path: string } {
  const root = mkdtempSync(join(tmpdir(), "session-ended-16831-"));
  roots.push(root);
  mkdirSync(sessionsDir(root), { recursive: true });
  registerSession(root, kind, SID, { tag: TAG, startedAt: new Date(Date.now() - 60_000).toISOString() });
  return { root, path: sessionFilePath(root, kind, TAG, SID) };
}

/** Encerra e devolve ao disco o arquivo de antes do `end`, como o sync faz. */
function endAndResurrect(root: string, kind: SessionKind, path: string): void {
  const before = readFileSync(path, "utf8");
  assert.equal(endSession(root, kind, SID, TAG), true);
  writeFileSync(path, before, "utf8");
}

describe("#16831: interativa ressuscitada", () => {
  it("não conta como viva no guard nem na lista", () => {
    const { root, path } = register("interactive");
    assert.equal(readLiveInteractiveRegistrationFor(root, SID), true);
    endAndResurrect(root, "interactive", path);
    assert.equal(readLiveInteractiveRegistrationFor(root, SID), false);
    assert.equal(listActiveSessions(root).length, 0);
  });

  it("o fim dela não entra na métrica de rodadas nem libera claim por sessionId", () => {
    const { root } = register("interactive");
    endSession(root, "interactive", SID, TAG);
    const events = readSessionLifecycleEvents(root);
    assert.equal(events.length, 1);
    assert.equal(summarizeSessionLifecycle(events).totalEvents, 0);
    assert.equal(endedSessionsFromLifecycle(events).size, 0);
  });
});

describe("#16831: autoautorização de merge", () => {
  for (const kind of ["interactive", "develop"] as const) {
    it(`não vale em registro ${kind} encerrado e ressuscitado`, () => {
      const { root, path } = register(kind);
      const record = JSON.parse(readFileSync(path, "utf8"));
      record.self_authorized_merge = { authorizedAt: new Date().toISOString(), reason: "teste" };
      writeFileSync(path, JSON.stringify(record), "utf8");
      assert.ok(readLiveSelfAuthorizationFor(root, SID));
      endAndResurrect(root, kind, path);
      assert.equal(readLiveSelfAuthorizationFor(root, SID), null);
    });
  }
});
