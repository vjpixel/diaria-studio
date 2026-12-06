/**
 * #14762 — o guard anti-ressurreição do #11059 (`sessionHasEndedEvent`) lia
 * só o shard de lifecycle da máquina que executa (#14698). Um `end` rodado em
 * OUTRA máquina grava no shard dela, e o evento `ended` anterior à migração
 * ficou no arquivo legado; nos dois casos o heartbeat atrasado da máquina dona
 * não via o `ended` e ressuscitava a sessão.
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  heartbeatAutoRegistering,
  listActiveSessions,
  sessionFilePath,
  sessionHasEndedEvent,
  sessionLifecycleLogPath,
} from "../scripts/lib/session-registry.ts";

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function freshRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "ended-cross-shard-14762-"));
  mkdirSync(join(root, "data"), { recursive: true });
  roots.push(root);
  return root;
}

function endedLine(sessionId: string, tag: string): string {
  const ts = new Date().toISOString();
  return `${JSON.stringify({
    event: "ended",
    kind: "develop",
    machineTag: tag,
    sessionId,
    ts,
    startedAt: ts,
    lastHeartbeat: ts,
  })}\n`;
}

describe("sessionHasEndedEvent lê legado + shards de todas as máquinas (#14762)", () => {
  it("ended só no shard de OUTRA máquina é visto e o heartbeat não ressuscita a sessão", () => {
    const root = freshRoot();
    // `end` rodado no Neo para a sessão do host-a: grava no shard do Neo.
    writeFileSync(sessionLifecycleLogPath(root, "neo"), endedLine("sess-14762-a", "host-a"));
    assert.equal(existsSync(sessionLifecycleLogPath(root, "host-a")), false);

    assert.equal(sessionHasEndedEvent(root, "develop", "sess-14762-a", "host-a"), true);

    const result = heartbeatAutoRegistering(root, "develop", "sess-14762-a", {}, "host-a", new Date().toISOString());
    assert.equal(result.ok, false);
    assert.equal(result.alreadyEnded, true);
    assert.equal(existsSync(sessionFilePath(root, "develop", "host-a", "sess-14762-a")), false);
    assert.equal(listActiveSessions(root).some((r) => r.sessionId === "sess-14762-a"), false);
  });

  it("ended só no arquivo legado (antes da migração) é visto", () => {
    const root = freshRoot();
    writeFileSync(join(root, "data", "session-lifecycle.jsonl"), endedLine("sess-14762-b", "host-a"));
    assert.equal(sessionHasEndedEvent(root, "develop", "sess-14762-b", "host-a"), true);
  });

  it("ended só numa cópia de conflito do rclone de um shard é visto", () => {
    const root = freshRoot();
    writeFileSync(`${sessionLifecycleLogPath(root, "neo")}.conflict1`, endedLine("sess-14762-c", "host-a"));
    assert.equal(sessionHasEndedEvent(root, "develop", "sess-14762-c", "host-a"), true);
  });

  it("controle: ended de outra identidade (outro tag) não conta", () => {
    const root = freshRoot();
    writeFileSync(sessionLifecycleLogPath(root, "neo"), endedLine("sess-14762-d", "host-b"));
    assert.equal(sessionHasEndedEvent(root, "develop", "sess-14762-d", "host-a"), false);
  });

  it("data/ ausente: false, sem lançar", () => {
    const root = mkdtempSync(join(tmpdir(), "ended-cross-shard-14762-nodata-"));
    roots.push(root);
    assert.equal(sessionHasEndedEvent(root, "develop", "sess-14762-e", "host-a"), false);
  });
});
