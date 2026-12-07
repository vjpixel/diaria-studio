/**
 * #15011 — rastro do filho destacado do alarme D1 dos hooks de merge.
 *
 * Antes: `d1HookPermanentAlarm` disparava o CLI com `stdio: "ignore"` e o
 * hook registrava `spawned` no run-log. Se o filho morresse antes de gravar o
 * carimbo e o `d1_locks_permanent_alarm` (tsx ausente, exceção no import,
 * processo morto junto com o hook), não sobrava nada. Agora o hook grava uma
 * linha `hook spawn` em `data/.d1-locks-alarm-child.log` ANTES do spawn e liga
 * stdout/stderr do filho a esse arquivo; o CLI escreve `start`/`done`.
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as hook from "../.claude/hooks/lib/d1-locks.mjs";
import { d1LocksAlarmChildLogPath, describeD1LocksAlarmOutcome } from "../scripts/lib/d1-locks-alarm.ts";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const ALARM_CLI = join(REPO, "scripts", "lib", "d1-locks-alarm.ts");

const roots: string[] = [];
after(() => {
  for (const r of roots) {
    // Junction de node_modules sai antes do rm recursivo (nunca seguir para o node_modules real).
    try {
      unlinkSync(join(r, "node_modules"));
    } catch {
      // não havia
    }
    rmSync(r, { recursive: true, force: true });
  }
});

function root({ withData = true, script = "// stub\n" }: { withData?: boolean; script?: string } = {}): string {
  const r = mkdtempSync(join(tmpdir(), "d1-alarm-child-"));
  roots.push(r);
  if (withData) mkdirSync(join(r, "data"), { recursive: true });
  mkdirSync(join(r, "scripts", "lib"), { recursive: true });
  writeFileSync(join(r, "scripts", "lib", "d1-locks-alarm.ts"), script);
  return r;
}

async function waitFor(pred: () => boolean, timeoutMs = 30_000): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (pred()) return true;
    await new Promise((res) => setTimeout(res, 100));
  }
  return pred();
}

describe("d1HookPermanentAlarm: log do filho (#15011)", () => {
  it("paridade do caminho TS × hook", () => {
    assert.equal(hook.d1LocksAlarmChildLogPath("/r"), d1LocksAlarmChildLogPath("/r"));
  });

  it("grava `hook spawn` ANTES do spawn e liga stdout/stderr do filho ao arquivo", () => {
    const r = root();
    let seenAtSpawn = "";
    let stdio: unknown;
    const out = hook.d1HookPermanentAlarm(r, "merge-guard: merge lock", "HTTP 403 — 7403", {
      host: "zen",
      spawnFn: (_cmd, _args, opts) => {
        seenAtSpawn = readFileSync(hook.d1LocksAlarmChildLogPath(r), "utf8");
        stdio = opts.stdio;
        return { pid: 4242, on() {}, unref() {} };
      },
    });
    assert.deepEqual(out, { status: "spawned", pid: 4242, log: hook.d1LocksAlarmChildLogPath(r) });
    assert.match(seenAtSpawn, /hook spawn pid=\d+ host=zen what=merge-guard: merge lock error=HTTP 403 — 7403\n$/);
    assert.ok(Array.isArray(stdio), `stdio devia ser array, veio ${JSON.stringify(stdio)}`);
    const [inn, o, e] = stdio as unknown[];
    assert.equal(inn, "ignore");
    assert.equal(typeof o, "number");
    assert.equal(o, e);
  });

  it("sem `data/` (worktree sem junction): não cria diretório, stdio ignore, sem `log`", () => {
    const r = root({ withData: false });
    let stdio: unknown;
    const out = hook.d1HookPermanentAlarm(r, "w", "e", {
      spawnFn: (_c, _a, opts) => {
        stdio = opts.stdio;
        return {};
      },
    });
    assert.deepEqual(out, { status: "spawned" });
    assert.equal(stdio, "ignore");
    assert.equal(existsSync(join(r, "data")), false);
  });

  it("spawn que lança deixa `hook spawn-failed` no arquivo", () => {
    const r = root();
    const out = hook.d1HookPermanentAlarm(r, "w", "e", {
      spawnFn: () => {
        throw new Error("EPERM-15011");
      },
    });
    assert.equal(out.status, "failed");
    const log = readFileSync(hook.d1LocksAlarmChildLogPath(r), "utf8");
    assert.match(log, /hook spawn pid=/);
    assert.match(log, /hook spawn-failed EPERM-15011/);
  });

  it("acima do teto o arquivo recomeça; abaixo, acumula", () => {
    const r = root();
    const p = hook.d1LocksAlarmChildLogPath(r);
    writeFileSync(p, "velho\n");
    hook.d1HookPermanentAlarm(r, "w", "e", { spawnFn: () => ({}) });
    assert.match(readFileSync(p, "utf8"), /^velho\n.*hook spawn/s);
    writeFileSync(p, "x".repeat(hook.D1_LOCKS_ALARM_CHILD_LOG_MAX_BYTES + 1));
    hook.d1HookPermanentAlarm(r, "w", "e", { spawnFn: () => ({}) });
    const after2 = readFileSync(p, "utf8");
    assert.ok(!after2.startsWith("x"), "devia ter recomeçado");
    assert.match(after2, /hook spawn/);
  });

  it("regressão: filho destacado REAL que morre antes de gravar deixa o stderr no arquivo", async () => {
    // Stub que morre no import, antes de qualquer carimbo/run-log — o cenário da issue.
    const r = root({ script: 'throw new Error("boom-15011");\n' });
    // `--import tsx` resolve a partir do cwd do filho (o root): junction para o node_modules do repo.
    symlinkSync(join(REPO, "node_modules"), join(r, "node_modules"), "junction");
    const out = hook.d1HookPermanentAlarm(r, "w", "HTTP 403", { host: "zen", spawnFn: spawn });
    assert.equal(out.status, "spawned");
    assert.equal(typeof out.pid, "number");
    const p = hook.d1LocksAlarmChildLogPath(r);
    const ok = await waitFor(() => /boom-15011/.test(readFileSync(p, "utf8")));
    const log = readFileSync(p, "utf8");
    assert.ok(ok, `stderr do filho não chegou ao log:\n${log}`);
    assert.ok(log.indexOf("hook spawn") < log.indexOf("boom-15011"), "linha do hook vem antes do stderr do filho");
    assert.doesNotMatch(log, /child pid=\d+ done/);
    // Nada de carimbo: o filho morreu antes de gravá-lo.
    assert.equal(existsSync(join(r, "data", ".d1-locks-alarm.json")), false);
  });
});

describe("CLI do alarme: linhas start/done no stdout herdado (#15011)", () => {
  it("escreve start e done (skipped sob node --test) — nada de gh", () => {
    const r = root();
    const res = spawnSync(process.execPath, ["--import", "tsx", ALARM_CLI, `--repo-root=${r}`, "--what=w", "--error=e"], {
      cwd: REPO,
      encoding: "utf8",
      env: { ...process.env, NODE_TEST_CONTEXT: "child-v8" },
      timeout: 60_000,
    });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /child pid=\d+ start\n/);
    assert.match(res.stdout, /child pid=\d+ done status=skipped reason=test-context\n/);
  });

  it("sem argumentos: done status=sem-argumentos", () => {
    const res = spawnSync(process.execPath, ["--import", "tsx", ALARM_CLI], {
      cwd: REPO,
      encoding: "utf8",
      env: { ...process.env, NODE_TEST_CONTEXT: "child-v8" },
      timeout: 60_000,
    });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /done status=sem-argumentos/);
  });

  it("describeD1LocksAlarmOutcome resume o desfecho", () => {
    assert.equal(describeD1LocksAlarmOutcome(null), "done status=sem-argumentos");
    assert.equal(
      describeD1LocksAlarmOutcome({ status: "skipped", reason: "throttled" }),
      "done status=skipped reason=throttled",
    );
    assert.equal(
      describeD1LocksAlarmOutcome({ status: "done", result: { issueNumber: 12, url: null, action: "created" } }),
      "done status=done action=created issue=12",
    );
    assert.equal(
      describeD1LocksAlarmOutcome({ status: "done", result: { issueNumber: null, url: null, action: "failed", error: "gh 1" } }),
      "done status=done action=failed issue=- error=gh 1",
    );
  });
});
