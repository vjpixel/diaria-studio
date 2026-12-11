/**
 * test/npm-version-drift-alarm-close-superseded-15266.test.ts (#15266)
 *
 * Regressão: a issue de alarme do fingerprint antigo (#11288, disco 2.1.310)
 * ficou aberta 14 dias depois de o disco ir para 2.1.332, ao lado da issue
 * nova (#15173). Causa: `scripts/npm-version-drift-alarm.ts` só chamava
 * `notifyEditor` (cria/reusa) e nada no script fechava issue. Agora a cada
 * execução real ele fecha as issues abertas deste alarme cujo fingerprint não
 * é a versão de disco atual (ou todas, em sincronia).
 *
 * Tudo com fakes: sem `npm`, sem `gh`, sem `data/`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  npmVersionDriftCurrentFingerprint,
  emptyNpmVersionDriftAlarmState,
  type NpmVersionDriftAlarmState,
} from "../scripts/lib/npm-version-drift-alarm.ts";
import { runNpmVersionDriftAlarm, type NpmVersionDriftAlarmDeps } from "../scripts/npm-version-drift-alarm.ts";
import { closeSupersededAlarmIssues, alarmFindingMarker, type GhRunFn } from "../scripts/lib/alarm-issues.ts";
import type { NotifyEditorFinding, NotifyEditorResult } from "../scripts/lib/editor-notify.ts";

const CHECK = "npm-version-drift-alarm";
const NOW = new Date("2026-12-11T09:00:00Z");

interface Harness {
  deps: NpmVersionDriftAlarmDeps;
  notified: NotifyEditorFinding[];
  closeCalls: { check: string; fp: string | null }[];
  saved: NpmVersionDriftAlarmState[];
}

function harness(opts: {
  disk: string;
  upstream: string;
  state?: NpmVersionDriftAlarmState;
  notifyAction?: "created" | "reused" | "failed";
}): Harness {
  const notified: NotifyEditorFinding[] = [];
  const closeCalls: { check: string; fp: string | null }[] = [];
  const saved: NpmVersionDriftAlarmState[] = [];
  const deps: NpmVersionDriftAlarmDeps = {
    readDiskVersion: () => opts.disk,
    readUpstreamVersion: () => opts.upstream,
    loadState: () => opts.state ?? emptyNpmVersionDriftAlarmState(),
    saveState: (s) => saved.push(s),
    now: () => NOW,
    cwd: "/fake",
    notify: async (f): Promise<NotifyEditorResult> => {
      notified.push(f);
      const action = opts.notifyAction ?? "created";
      return {
        severity: f.severity,
        emailPolicy: "urgent_only",
        emailSent: false,
        issue:
          action === "failed"
            ? { action, issueNumber: null, url: null, error: "gh fora" }
            : { action, issueNumber: 15173, url: "u" },
      };
    },
    closeSuperseded: (check, fp) => {
      closeCalls.push({ check, fp });
      return { closed: [], failed: [], listed: true };
    },
  };
  return { deps, notified, closeCalls, saved };
}

describe("npmVersionDriftCurrentFingerprint (#15266)", () => {
  it("em sincronia -> null (fecha todas)", () => {
    assert.equal(npmVersionDriftCurrentFingerprint({ status: "in-sync", diskVersion: "2.1.341" }), null);
  });
  it("drift-stale -> versão do disco (mesma chave do ensure)", () => {
    assert.equal(npmVersionDriftCurrentFingerprint({ status: "drift-stale", diskVersion: "2.1.332" }), "2.1.332");
  });
  it("drift-fresh -> versão do disco, nunca null (não fecha a issue de um disco ainda parado)", () => {
    assert.equal(npmVersionDriftCurrentFingerprint({ status: "drift-fresh", diskVersion: "2.1.332" }), "2.1.332");
  });
});

describe("runNpmVersionDriftAlarm fecha a issue da versão anterior do disco (#15266)", () => {
  it("cenário real: disco trocou 2.1.310 -> 2.1.332, já defasado -> alarma 2.1.332 e fecha o resto", async () => {
    const h = harness({
      disk: "2.1.332",
      upstream: "2.1.341",
      // #15298: o disco está em 2.1.332 há 14 dias (driftDiskVersion), já
      // stale no relógio PRÓPRIO dele; a última issue alarmada ainda é a 2.1.310.
      state: {
        driftSince: "2026-11-27T00:00:00Z",
        driftDiskVersion: "2.1.332",
        lastAlarmedFingerprint: "2.1.310",
        lastCheckedAt: "2026-12-10T09:00:00Z",
      },
    });
    await runNpmVersionDriftAlarm([], h.deps);
    assert.equal(h.notified.length, 1);
    assert.equal(h.notified[0]!.fingerprint, "2.1.332");
    assert.deepEqual(h.closeCalls, [{ check: CHECK, fp: "2.1.332" }]);
    assert.equal(h.saved.at(-1)!.lastAlarmedFingerprint, "2.1.332");
  });

  it("regressão #15298: disco troca NESTA execução para outra versão defasada -> não alarma (contagem recomeça), grava driftSince = agora", async () => {
    const h = harness({
      disk: "2.1.332",
      upstream: "2.1.341",
      state: {
        driftSince: "2026-11-10T00:00:00Z",
        driftDiskVersion: "2.1.310",
        lastAlarmedFingerprint: "2.1.310",
        lastCheckedAt: "2026-12-10T09:00:00Z",
      },
    });
    await runNpmVersionDriftAlarm([], h.deps);
    assert.equal(h.notified.length, 0);
    assert.deepEqual(h.closeCalls, [{ check: CHECK, fp: "2.1.332" }]);
    assert.equal(h.saved.at(-1)!.driftSince, NOW.toISOString());
    assert.equal(h.saved.at(-1)!.driftDiskVersion, "2.1.332");
  });

  it("par já alarmado (sem notify) ainda fecha a issue antiga — o caso das 14 dias de #11288", async () => {
    const h = harness({
      disk: "2.1.332",
      upstream: "2.1.341",
      state: { driftSince: "2026-11-10T00:00:00Z", lastAlarmedFingerprint: "2.1.332", lastCheckedAt: null },
    });
    await runNpmVersionDriftAlarm([], h.deps);
    assert.equal(h.notified.length, 0);
    assert.deepEqual(h.closeCalls, [{ check: CHECK, fp: "2.1.332" }]);
  });

  it("disco alcançou o upstream -> fecha todas (fingerprint null)", async () => {
    const h = harness({
      disk: "2.1.341",
      upstream: "2.1.341",
      state: { driftSince: "2026-11-10T00:00:00Z", lastAlarmedFingerprint: "2.1.332", lastCheckedAt: null },
    });
    await runNpmVersionDriftAlarm([], h.deps);
    assert.deepEqual(h.closeCalls, [{ check: CHECK, fp: null }]);
  });

  it("drift-fresh fecha as de OUTRAS versões, mantendo a do disco atual", async () => {
    const h = harness({ disk: "2.1.340", upstream: "2.1.341" });
    await runNpmVersionDriftAlarm([], h.deps);
    assert.equal(h.notified.length, 0);
    assert.deepEqual(h.closeCalls, [{ check: CHECK, fp: "2.1.340" }]);
  });

  it("--dry-run nunca fecha nem persiste", async () => {
    const h = harness({ disk: "2.1.341", upstream: "2.1.341" });
    await runNpmVersionDriftAlarm(["--dry-run"], h.deps);
    assert.deepEqual(h.closeCalls, []);
    assert.deepEqual(h.saved, []);
  });

  it("notify falhou -> propaga, não fecha nada nem persiste", async () => {
    const h = harness({
      disk: "2.1.332",
      upstream: "2.1.341",
      state: { driftSince: "2026-11-27T00:00:00Z", driftDiskVersion: "2.1.332", lastAlarmedFingerprint: "2.1.310", lastCheckedAt: null },
      notifyAction: "failed",
    });
    await assert.rejects(() => runNpmVersionDriftAlarm([], h.deps), /ensureAlarmIssue falhou/);
    assert.deepEqual(h.closeCalls, []);
    assert.deepEqual(h.saved, []);
  });

  it("falha ao ler a versão do disco -> propaga sem fechar nada", async () => {
    const h = harness({ disk: "x", upstream: "y" });
    h.deps.readDiskVersion = () => {
      throw new Error("npm root -g falhou");
    };
    await assert.rejects(() => runNpmVersionDriftAlarm([], h.deps), /npm root -g falhou/);
    assert.deepEqual(h.closeCalls, []);
  });
});

describe("integração com closeSupersededAlarmIssues real (gh fake) — #15266", () => {
  it("fecha #11288 (2.1.310), mantém #15173 (2.1.332) e ignora alarme de outro check", async () => {
    const issues = [
      { number: 11288, body: `x\n${alarmFindingMarker(CHECK, "2.1.310")}` },
      { number: 15173, body: `y\n${alarmFindingMarker(CHECK, "2.1.332")}` },
      { number: 9999, body: `z\n${alarmFindingMarker("claude-session-version-drift-alarm", "2.1.310")}` },
    ];
    const ghCalls: string[][] = [];
    const run: GhRunFn = (args) => {
      ghCalls.push(args);
      if (args[0] === "issue" && args[1] === "list") return { status: 0, stdout: JSON.stringify(issues), stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    };
    const h = harness({
      disk: "2.1.332",
      upstream: "2.1.341",
      state: { driftSince: "2026-11-10T00:00:00Z", lastAlarmedFingerprint: "2.1.332", lastCheckedAt: null },
    });
    h.deps.closeSuperseded = (c, f, cwd) => closeSupersededAlarmIssues(c, f, cwd, run);
    await runNpmVersionDriftAlarm([], h.deps);
    const closed = ghCalls.filter((a) => a[0] === "issue" && a[1] === "close").map((a) => a[2]);
    assert.deepEqual(closed, ["11288"]);
  });
});
