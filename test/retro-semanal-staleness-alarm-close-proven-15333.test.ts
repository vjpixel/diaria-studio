/**
 * test/retro-semanal-staleness-alarm-close-proven-15333.test.ts (#15333)
 *
 * Regressão: #14412 (261128) e #14832 (261205) ficaram abertas uma a duas
 * semanas depois de a retro ter sido agendada. O alarme só avalia o sábado
 * corrente; o sábado da issue sai do escopo e a issue só fechava pela
 * ausência (2 sábados). Agora a reconciliação chamada pelo `main()` relê o
 * store de cada sábado com issue aberta e fecha na hora quando ele prova o
 * agendamento do `highlights`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  planProvenScheduledCloses,
  reconcileRetroSemanalAlarmIssues,
  toAlarmFinding,
} from "../scripts/retro-semanal-staleness-alarm.ts";
import { evaluateRetroSemanalStalenessAlarm } from "../scripts/lib/retro-semanal-staleness-alarm.ts";
import type { AlarmIssuesState, GhRunFn } from "../scripts/lib/alarm-issues.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const NOW = new Date("2026-12-12T10:00:00.000Z");

const scheduledStore = { posts: [{ destaque: "weekly-highlights", status: "scheduled" }] };

/** Estado real do 300 em 12/12/2026 (antes da execução das 10:00 UTC). */
function liveState(): AlarmIssuesState {
  return {
    "retro-semanal-staleness:261121": {
      issueNumber: 13812,
      url: "u",
      missingStreak: 2,
      closedAt: "2026-12-05T10:00:10.778Z",
      family: "estado",
    },
    "retro-semanal-staleness:261128": { issueNumber: 14412, url: "u", missingStreak: 1, closedAt: null, family: "estado" },
    "retro-semanal-staleness:261205": { issueNumber: 14832, url: "u", missingStreak: 0, closedAt: null, family: "estado" },
  };
}

function fakeGh() {
  const calls: string[][] = [];
  const run: GhRunFn = (args) => {
    calls.push(args);
    return { status: 0, stdout: "", stderr: "" };
  };
  const closed = () => calls.filter((a) => a[0] === "issue" && a[1] === "close").map((a) => a[2]);
  const commented = () => calls.filter((a) => a[0] === "issue" && a[1] === "comment").map((a) => a[2]);
  return { run, calls, closed, commented };
}

describe("retro-semanal-staleness-alarm fecha sábado provado agendado — #15333", () => {
  it("cenário real: 261128 e 261205 agendadas no store fecham na execução de 12/12, sem esperar 2 sábados", () => {
    const gh = fakeGh();
    const res = reconcileRetroSemanalAlarmIssues([], liveState(), {
      cwd: "/fake",
      readStore: () => scheduledStore,
      run: gh.run,
      now: NOW,
    });
    assert.deepEqual(gh.closed().sort(), ["14412", "14832"]);
    // Fechada pela prova, não ganha também o "Não reproduz mais" da ausência.
    assert.deepEqual(gh.commented(), []);
    assert.deepEqual(res.provenClosed.sort(), [14412, 14832]);
    assert.equal(res.nextState["retro-semanal-staleness:261128"].closedAt, NOW.toISOString());
    assert.equal(res.nextState["retro-semanal-staleness:261205"].closedAt, NOW.toISOString());
    // A já fechada fica intocada.
    assert.equal(res.nextState["retro-semanal-staleness:261121"].closedAt, "2026-12-05T10:00:10.778Z");
  });

  it("sábado sem prova no store segue o streak de ausência de antes (comenta, depois fecha)", () => {
    const gh = fakeGh();
    const res = reconcileRetroSemanalAlarmIssues([], liveState(), {
      cwd: "/fake",
      readStore: () => null,
      run: gh.run,
      now: NOW,
    });
    // 261128 estava com streak 1 → fecha pela ausência; 261205 com streak 0 → comenta.
    assert.deepEqual(gh.closed(), ["14412"]);
    assert.deepEqual(gh.commented(), ["14832"]);
    assert.deepEqual(res.provenClosed, []);
  });

  it("achado pendente do sábado corrente nunca é fechado pela prova (store sem highlights)", () => {
    const gh = fakeGh();
    const pendingSat = "261212";
    const evaluation = evaluateRetroSemanalStalenessAlarm(pendingSat, null, null);
    assert.equal(evaluation.verdict, "alarm-missing");
    const state: AlarmIssuesState = {
      "retro-semanal-staleness:261212": { issueNumber: 99, url: "u", missingStreak: 0, closedAt: null, family: "estado" },
    };
    const res = reconcileRetroSemanalAlarmIssues([toAlarmFinding(evaluation)], state, {
      cwd: "/fake",
      readStore: (sat) => (sat === pendingSat ? null : scheduledStore),
      run: (args) => {
        gh.calls.push(args);
        // `ensureAlarmIssue` confere o estado da issue no cache-hit (#5989).
        if (args[0] === "issue" && args[1] === "view") return { status: 0, stdout: JSON.stringify({ state: "OPEN" }), stderr: "" };
        return { status: 0, stdout: "", stderr: "" };
      },
      now: NOW,
    });
    assert.deepEqual(gh.closed(), []);
    assert.equal(res.nextState["retro-semanal-staleness:261212"].closedAt, null);
  });

  it("gh falhou no fechamento por prova: entry não ganha closedAt e o streak de ausência segue valendo", () => {
    const calls: string[][] = [];
    const res = reconcileRetroSemanalAlarmIssues([], liveState(), {
      cwd: "/fake",
      readStore: () => scheduledStore,
      run: (args) => {
        calls.push(args);
        const isProvenClose = args[1] === "close" && args.some((a) => a.includes("#15333"));
        return isProvenClose ? { status: 1, stdout: "", stderr: "rede" } : { status: 0, stdout: "", stderr: "" };
      },
      now: NOW,
    });
    assert.deepEqual(res.provenFailed.sort(), [14412, 14832]);
    // Caiu no caminho genérico: 261128 (streak 1) fecha pela ausência, 261205 comenta.
    assert.equal(res.nextState["retro-semanal-staleness:261205"].closedAt, null);
    assert.equal(res.nextState["retro-semanal-staleness:261205"].missingStreak, 1);
  });

  it("dry-run planeja sem chamar gh nem mudar o estado", () => {
    const calls: string[][] = [];
    const state = liveState();
    const res = reconcileRetroSemanalAlarmIssues([], state, {
      cwd: "/fake",
      readStore: () => scheduledStore,
      run: (args) => {
        calls.push(args);
        return { status: 0, stdout: "", stderr: "" };
      },
      dryRun: true,
    });
    assert.deepEqual(calls, []);
    assert.deepEqual(res.dryRunProven?.map((p) => p.issueNumber).sort(), [14412, 14832]);
    assert.deepEqual(res.dryRunActions, []);
    assert.deepEqual(res.nextState, state);
  });

  it("ignora outro check, família evento e entry fechada", () => {
    const state: AlarmIssuesState = {
      "weekly-social-cancelling-stuck:261128:x": { issueNumber: 1, url: "u", missingStreak: 0, closedAt: null, family: "estado" },
      "retro-semanal-staleness:261128": { issueNumber: 2, url: "u", missingStreak: 0, closedAt: null, family: "evento" },
      "retro-semanal-staleness:261205": { issueNumber: 3, url: "u", missingStreak: 0, closedAt: "x", family: "estado" },
    };
    assert.deepEqual(planProvenScheduledCloses(state, () => scheduledStore), []);
  });

  it("main() passa pela reconciliação com fechamento por prova (guard de fiação)", () => {
    const src = readFileSync(resolve(ROOT, "scripts/retro-semanal-staleness-alarm.ts"), "utf8");
    const mainBody = src.slice(src.indexOf("async function main()"), src.indexOf("async function emailOutcomes("));
    assert.ok(mainBody.length > 0, "main() não encontrado");
    assert.match(mainBody, /reconcileRetroSemanalAlarmIssues\(/);
    assert.doesNotMatch(mainBody, /applyAlarmReconciliation\(/, "main() não deve chamar applyAlarmReconciliation direto (pularia o fechamento por prova)");
  });
});
