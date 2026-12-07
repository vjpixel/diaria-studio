/**
 * test/d1-locks-permanent-alarm-14953.test.ts — lock no D1 que cai no
 * fallback local por ERRO PERMANENTE abre issue de alarme (#14953).
 *
 * Regressão: na sessão 261206 o Zen recebeu HTTP 403 7403 em todo
 * `merge-lock-*` e seguiu com o lock só-local; o único sinal era a linha no
 * stderr (e um evento no run-log que ninguém lia). Agora o erro permanente
 * chama o alarme; o transitório não; e o fallback segue permitido.
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { D1HttpError, reportD1Failure } from "../scripts/lib/d1-locks.ts";
import {
  D1_LOCKS_ALARM_CHECK,
  D1_LOCKS_ALARM_THROTTLE_MS,
  buildD1LocksPermanentFinding,
  openD1LocksPermanentAlarm,
} from "../scripts/lib/d1-locks-alarm.ts";
import { acquireMergeLockShared, sessionsDir } from "../scripts/lib/session-registry.ts";
import { failingD1 } from "./_helpers/fake-d1.ts";

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
function root(): string {
  const r = mkdtempSync(join(tmpdir(), "d1-alarm-"));
  roots.push(r);
  mkdirSync(sessionsDir(r), { recursive: true });
  return r;
}

const ERR_7403 = "D1 query: HTTP 403 — 7403: The given account is not valid or is not authorized to access this service";
const T0 = Date.parse("2026-12-06T12:00:00.000Z");
const REPO = "vjpixel/diaria-studio";

/** `gh` falso: lista vazia na busca do marcador, cria a issue #999. */
function fakeGh() {
  const calls: string[][] = [];
  const run = (args: string[]) => {
    calls.push(args);
    if (args[0] === "issue" && args[1] === "list") return { status: 0, stdout: "[]", stderr: "" };
    if (args[0] === "issue" && args[1] === "create") {
      return { status: 0, stdout: "https://github.com/vjpixel/diaria-studio/issues/999\n", stderr: "" };
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  return { run, calls };
}

describe("reportD1Failure chama o alarme só no erro permanente (#14953)", () => {
  it("permanente: aviso de ERRO + alarme com a operação e o erro", () => {
    const r = root();
    const alarms: Array<[string, string, string]> = [];
    const warns: string[] = [];
    reportD1Failure(r, "merge-lock-acquire", { error: ERR_7403, permanent: true }, (m) => warns.push(m), (a, b, c) => {
      alarms.push([a, b, c]);
    });
    assert.match(warns[0]!, /ERRO PERMANENTE/);
    assert.deepEqual(alarms, [[r, "merge-lock-acquire", ERR_7403]]);
  });

  it("transitório: nenhum alarme", () => {
    const r = root();
    let called = 0;
    reportD1Failure(r, "merge-lock-acquire", { error: "fetch failed", permanent: false }, () => {}, () => {
      called++;
    });
    assert.equal(called, 0);
  });

  it("alarme que lança não derruba o relato (fail-soft)", () => {
    const r = root();
    assert.doesNotThrow(() =>
      reportD1Failure(r, "merge-lock-acquire", { error: ERR_7403, permanent: true }, () => {}, () => {
        throw new Error("gh caiu");
      }),
    );
  });

  it("merge lock com 403 do D1 segue no fallback local (o alarme não bloqueia)", async () => {
    const r = root();
    const forbidden = {
      async query(): Promise<never> {
        throw new D1HttpError(ERR_7403, 403);
      },
    };
    const res = await acquireMergeLockShared(r, "A", REPO, { d1: forbidden, now: T0, warn: () => {} });
    assert.equal(res.ok, true);
    assert.equal(res.backend, "local-fallback");
  });

  it("merge lock com D1 fora do ar (transitório) não grava evento de alarme", async () => {
    const r = root();
    await acquireMergeLockShared(r, "A", REPO, { d1: failingD1(), now: T0, warn: () => {} });
    let log = "";
    try {
      log = readFileSync(join(r, "data", "run-log.jsonl"), "utf8");
    } catch {
      log = "";
    }
    assert.doesNotMatch(log, /d1_locks_permanent/);
  });
});

describe("openD1LocksPermanentAlarm (#14953)", () => {
  it("achado: 1 por máquina, família estado + alarm-acao, cita o erro e o --check", () => {
    const f = buildD1LocksPermanentFinding({ host: "Zen", what: "merge-lock-acquire", error: ERR_7403, at: "2026-12-06T12:00:00.000Z" });
    assert.equal(f.check, D1_LOCKS_ALARM_CHECK);
    assert.equal(f.fingerprint, "host:zen");
    assert.equal(f.family, "estado");
    assert.ok(f.labels?.includes("alarm-acao"));
    assert.match(f.body, /7403/);
    assert.match(f.body, /d1-locks-setup\.ts --check/);
    assert.notEqual(
      buildD1LocksPermanentFinding({ host: "300", what: "x", error: "e", at: "" }).fingerprint,
      f.fingerprint,
    );
  });

  it("cria a issue, grava o resultado no run-log e respeita o throttle", () => {
    const r = root();
    const gh = fakeGh();
    const first = openD1LocksPermanentAlarm(r, "merge-lock-acquire", ERR_7403, { host: "Zen", now: T0, run: gh.run });
    assert.equal(first.status, "done");
    assert.equal(first.status === "done" && first.result.action, "created");
    assert.equal(first.status === "done" && first.result.issueNumber, 999);
    assert.ok(gh.calls.some((c) => c[0] === "issue" && c[1] === "create"));
    const log = readFileSync(join(r, "data", "run-log.jsonl"), "utf8");
    assert.match(log, /d1_locks_permanent_alarm/);

    const n = gh.calls.length;
    const second = openD1LocksPermanentAlarm(r, "merge-lock-release", ERR_7403, { host: "Zen", now: T0 + 60_000, run: gh.run });
    assert.deepEqual(second, { status: "skipped", reason: "throttled" });
    assert.equal(gh.calls.length, n, "throttle não chama o gh");

    const third = openD1LocksPermanentAlarm(r, "merge-lock-release", ERR_7403, {
      host: "Zen",
      now: T0 + D1_LOCKS_ALARM_THROTTLE_MS + 1,
      run: gh.run,
    });
    assert.equal(third.status, "done");
  });

  it("gh falhando: action failed, sem lançar", () => {
    const r = root();
    const out = openD1LocksPermanentAlarm(r, "merge-lock-acquire", ERR_7403, {
      host: "Zen",
      now: T0,
      run: () => ({ status: 1, stdout: "", stderr: "gh: not authenticated" }),
    });
    assert.equal(out.status, "done");
    assert.equal(out.status === "done" && out.result.action, "failed");
  });

  it("sob node --test sem gh injetado, não roda (nunca abre issue real)", () => {
    const r = root();
    const out = openD1LocksPermanentAlarm(r, "merge-lock-acquire", ERR_7403, { env: { NODE_TEST_CONTEXT: "child-v8" } });
    assert.deepEqual(out, { status: "skipped", reason: "test-context" });
  });
});
