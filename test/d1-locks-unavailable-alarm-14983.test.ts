/**
 * test/d1-locks-unavailable-alarm-14983.test.ts — o D1 que nem chega a ser
 * consultado (credencial ausente com banco configurado, `platform.config.json`
 * ilegível) passa pelo mesmo alarme do erro permanente do #14953.
 *
 * Regressão: até o #14983, `d1LocksClientFromRepo` só chamava `onUnavailable`
 * (stderr) nesses dois caminhos. Máquina com `.env` defasado caía no lock
 * só-local de `data/`, sem exclusão entre máquinas, e o único sinal era uma
 * linha no terminal. Agora há evento `error` no run-log e a issue de alarme.
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { D1_CLIENT_UNAVAILABLE_WHAT, d1LocksClientFromRepo, reportD1Unavailable } from "../scripts/lib/d1-locks.ts";

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
function root(cfg?: string): string {
  const r = mkdtempSync(join(tmpdir(), "d1-unavail-"));
  roots.push(r);
  if (cfg !== undefined) writeFileSync(join(r, "platform.config.json"), cfg);
  return r;
}

/** Base loopback: sem ela, sob `node --test` a função sai antes de resolver. */
const LOOPBACK = { DIARIA_D1_API_BASE: "http://127.0.0.1:1" };
const CONFIGURED = JSON.stringify({ d1_locks: { database_id: "db-1" } });

function recorder() {
  const alarms: Array<[string, string, string]> = [];
  const reasons: string[] = [];
  return {
    alarms,
    reasons,
    onUnavailable: (m: string) => reasons.push(m),
    alarm: (a: string, b: string, c: string) => {
      alarms.push([a, b, c]);
    },
  };
}

function runLog(r: string): string {
  try {
    return readFileSync(join(r, "data", "run-log.jsonl"), "utf8");
  } catch {
    return "";
  }
}

describe("d1LocksClientFromRepo: credencial ausente e config ilegível alarmam (#14983)", () => {
  it("banco configurado sem credencial: aviso + run-log + alarme da máquina", () => {
    const r = root(CONFIGURED);
    const rec = recorder();
    assert.equal(d1LocksClientFromRepo(r, { ...LOOPBACK }, rec.onUnavailable, rec.alarm), null);
    assert.match(rec.reasons[0] ?? "", /CLOUDFLARE_D1_TOKEN/);
    assert.equal(rec.alarms.length, 1);
    assert.equal(rec.alarms[0]![0], r);
    assert.equal(rec.alarms[0]![1], D1_CLIENT_UNAVAILABLE_WHAT);
    assert.match(rec.alarms[0]![2], /CLOUDFLARE_D1_TOKEN/);
    assert.match(runLog(r), /d1_locks_unavailable/);
  });

  it("só o account id faltando também alarma", () => {
    const r = root(CONFIGURED);
    const rec = recorder();
    assert.equal(d1LocksClientFromRepo(r, { ...LOOPBACK, CLOUDFLARE_D1_TOKEN: "t" }, rec.onUnavailable, rec.alarm), null);
    assert.equal(rec.alarms.length, 1);
  });

  it("platform.config.json ilegível: aviso + run-log + alarme", () => {
    const r = root("{ quebrado");
    const rec = recorder();
    assert.equal(d1LocksClientFromRepo(r, { ...LOOPBACK }, rec.onUnavailable, rec.alarm), null);
    assert.match(rec.reasons[0] ?? "", /platform\.config\.json ilegível/);
    assert.equal(rec.alarms.length, 1);
    assert.match(rec.alarms[0]![2], /platform\.config\.json ilegível/);
    assert.match(runLog(r), /d1_locks_unavailable/);
  });

  it("banco não provisionado (unconfigured) segue silencioso: sem alarme nem evento", () => {
    for (const cfg of [undefined, JSON.stringify({}), JSON.stringify({ d1_locks: { database_id: "" } })]) {
      const r = root(cfg);
      const rec = recorder();
      assert.equal(d1LocksClientFromRepo(r, { ...LOOPBACK }, rec.onUnavailable, rec.alarm), null);
      assert.deepEqual(rec.alarms, []);
      assert.deepEqual(rec.reasons, []);
      assert.doesNotMatch(runLog(r), /d1_locks_unavailable/);
    }
  });

  it("opt-out DIARIA_D1_LOCKS=off: sem alarme", () => {
    const r = root(CONFIGURED);
    const rec = recorder();
    assert.equal(d1LocksClientFromRepo(r, { ...LOOPBACK, DIARIA_D1_LOCKS: "off" }, rec.onUnavailable, rec.alarm), null);
    assert.deepEqual(rec.alarms, []);
  });

  it("credencial completa: devolve cliente, sem alarme", () => {
    const r = root(CONFIGURED);
    const rec = recorder();
    const env = { ...LOOPBACK, CLOUDFLARE_ACCOUNT_ID: "acc", CLOUDFLARE_D1_TOKEN: "t" };
    assert.notEqual(d1LocksClientFromRepo(r, env, rec.onUnavailable, rec.alarm), null);
    assert.deepEqual(rec.alarms, []);
  });

  it("alarme que lança não derruba o fallback (fail-soft)", () => {
    const r = root(CONFIGURED);
    assert.doesNotThrow(() => {
      const c = d1LocksClientFromRepo(r, { ...LOOPBACK }, () => {}, () => {
        throw new Error("gh caiu");
      });
      assert.equal(c, null);
    });
    assert.doesNotThrow(() =>
      reportD1Unavailable(r, "motivo", () => {
        throw new Error("gh caiu");
      }),
    );
  });
});
