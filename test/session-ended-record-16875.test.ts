// #16875 — `selfAuthorizeMerge` não grava em registro encerrado, e o evento
// `ended` leva o mesmo instante do `endedAt` carimbado.
import { describe, it, after, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { endSession, registerSession, selfAuthorizeMerge, sessionsDir } from "../scripts/lib/session-registry.ts";
import { readSessionLifecycleEvents } from "../scripts/lib/sessions/registry.ts";

const roots: string[] = [];
function makeTempRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "session-ended-16875-"));
  mkdirSync(sessionsDir(root), { recursive: true });
  roots.push(root);
  return root;
}
const read = (p: string) => JSON.parse(readFileSync(p, "utf8"));
function write(path: string, record: Record<string, unknown>): void {
  writeFileSync(path, JSON.stringify(record), "utf8");
}

describe("#16875 — registro encerrado", () => {
  after(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });

  function setup(withInteractive: boolean) {
    const root = makeTempRepo();
    const iso = (deltaMs: number) => new Date(Date.now() + deltaMs).toISOString();
    write(join(sessionsDir(root), "continuo-300-cron.json"), {
      kind: "continuo", sessionId: "cron", machineTag: "300", startedAt: iso(0), lastHeartbeat: iso(0),
    });
    // `develop-*` encerrado devolvido pelo sync: ordena antes do `interactive-*`.
    const ended = join(sessionsDir(root), "develop-300-eu.json");
    write(ended, {
      kind: "develop", sessionId: "eu", machineTag: "300",
      startedAt: iso(-60_000), lastHeartbeat: iso(-30_000), endedAt: iso(-30_000),
    });
    const live = join(sessionsDir(root), "interactive-300-eu.json");
    if (withInteractive) {
      write(live, { kind: "interactive", sessionId: "eu", machineTag: "300", startedAt: iso(0), lastHeartbeat: iso(0) });
    }
    return { root, ended, live };
  }

  it("selfAuthorizeMerge grava no registro vivo, não no encerrado", () => {
    const { root, ended, live } = setup(true);
    const r = selfAuthorizeMerge(root, "eu", { reason: "teste #16875" });
    assert.equal(r.reason, "authorized");
    assert.equal(read(live).self_authorized_merge.reason, "teste #16875");
    assert.equal(read(ended).self_authorized_merge, undefined);
  });

  it("só com o registro encerrado, recusa como sessão não registrada", () => {
    const { root } = setup(false);
    const r = selfAuthorizeMerge(root, "eu", { reason: "teste #16875" });
    assert.equal(r.ok, false);
    assert.equal(r.reason, "session-not-registered");
  });

  it("endSession: o `ts` do evento é o instante anterior à remoção", () => {
    const root = makeTempRepo();
    registerSession(root, "develop", "fim", {});
    // O código antigo tirava o `ts` de `Date.now()` depois da remoção.
    const realNow = Date.now.bind(Date);
    const clock = mock.method(Date, "now", () => realNow() + 3_600_000);
    const before = new Date().toISOString();
    try {
      assert.equal(endSession(root, "develop", "fim"), true);
    } finally {
      clock.mock.restore();
    }
    const after_ = new Date().toISOString();
    const ev = readSessionLifecycleEvents(root).find((e) => e.event === "ended" && e.sessionId === "fim");
    assert.ok(ev);
    assert.ok(ev.ts >= before && ev.ts <= after_, `ts fora da janela do end: ${ev.ts}`);
  });
});
