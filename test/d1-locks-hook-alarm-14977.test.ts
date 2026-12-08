/**
 * test/d1-locks-hook-alarm-14977.test.ts — os hooks de merge abrem a issue de
 * alarme da máquina quando o D1 devolve erro PERMANENTE (#14977).
 *
 * Regressão: a PR #14975 (#14953) armou o alarme por máquina em
 * `scripts/lib/d1-locks.ts`, mas os hooks de merge têm o próprio cliente em
 * `.claude/hooks/lib/d1-locks.mjs` e seguiam só com o aviso no stderr e o
 * evento no run-log. Agora o guard (`block-gh-pr-merge-subagent.mjs`) e o
 * consumo da concessão (`consume-merge-grant-on-merge.mjs`) disparam o mesmo
 * alarme (CLI de `scripts/lib/d1-locks-alarm.ts`, processo destacado); erro
 * transitório não dispara; e o merge segue com o lock local.
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import * as hook from "../.claude/hooks/lib/d1-locks.mjs";
import { D1_CLIENT_UNAVAILABLE_WHAT } from "../scripts/lib/d1-locks.ts";
import {
  D1_LOCKS_ALARM_THROTTLE_MS,
  buildD1LocksPermanentFinding,
  d1LocksAlarmStampPath,
  runD1LocksAlarmCli,
} from "../scripts/lib/d1-locks-alarm.ts";
import { machineTag, sessionsDir } from "../scripts/lib/session-registry.ts";
import { withIsolatedGhConfig } from "./_helpers/isolated-gh-config.ts";

const HOOK_PATH = fileURLToPath(new URL("../.claude/hooks/block-gh-pr-merge-subagent.mjs", import.meta.url));
// Hook sem `.d.mts`: import por URL computada (evita TS7016 na catraca).
type AlarmFn = (repoRoot: string, what: string, error: string, opts?: unknown) => unknown;
const consume = (await import(new URL("../.claude/hooks/consume-merge-grant-on-merge.mjs", import.meta.url).href)) as {
  markConsumedGrantsInD1: (
    repoRoot: string,
    sessionId: string,
    grants: Array<{ grantedBy: string; grantedTo: string; grantedAt: string }>,
    env: Record<string, string | undefined>,
    fetchFn: (url: string, init?: RequestInit) => Promise<Response>,
    alarmFn: AlarmFn,
  ) => Promise<void>;
  findLiveMergeGrantInD1ForHook: (
    repoRoot: string,
    sessionId: string,
    repo: string,
    now: number,
    env: Record<string, string | undefined>,
    fetchFn: (url: string, init?: RequestInit) => Promise<Response>,
    alarmFn: AlarmFn,
  ) => Promise<unknown>;
};

const ERR_7403_BODY = {
  success: false,
  errors: [{ code: 7403, message: "The given account is not valid or is not authorized to access this service" }],
};

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
function root(): string {
  const r = mkdtempSync(join(tmpdir(), "d1-hook-alarm-"));
  roots.push(r);
  mkdirSync(sessionsDir(r), { recursive: true });
  writeFileSync(join(r, "platform.config.json"), JSON.stringify({ d1_locks: { database_id: "fake-db" } }));
  return r;
}
/** Checkout falso com o script do alarme presente (o hook confere antes do spawn). */
function rootWithScript(): string {
  const r = root();
  mkdirSync(join(r, "scripts", "lib"), { recursive: true });
  writeFileSync(join(r, "scripts", "lib", "d1-locks-alarm.ts"), "// stub\n");
  return r;
}

const D1_ENV = { CLOUDFLARE_ACCOUNT_ID: "acc", CLOUDFLARE_API_TOKEN: "tok" };
const fetch403 = async () => new Response(JSON.stringify(ERR_7403_BODY), { status: 403 });
const fetch500 = async () => new Response(JSON.stringify({ success: false, errors: [{ code: 7500, message: "x" }] }), { status: 500 });

describe("paridade TS × hook do alarme (#14977)", () => {
  it("mesmo throttle, mesma operação de indisponível, mesmo fingerprint e carimbo", () => {
    assert.equal(hook.D1_LOCKS_ALARM_THROTTLE_MS, D1_LOCKS_ALARM_THROTTLE_MS);
    assert.equal(hook.D1_CLIENT_UNAVAILABLE_WHAT, D1_CLIENT_UNAVAILABLE_WHAT);
    for (const host of ["Zen-PC", "300", "  ", ""]) {
      const ts = buildD1LocksPermanentFinding({ host, what: "w", error: "e", at: "2026-12-07T00:00:00Z" }).fingerprint;
      assert.equal(hook.d1LocksAlarmFingerprint(host), ts, `host=${JSON.stringify(host)}`);
    }
    assert.equal(hook.d1LocksAlarmStampPathForHook("/r"), d1LocksAlarmStampPath("/r"));
    assert.ok(existsSync(fileURLToPath(new URL(`../${hook.D1_LOCKS_ALARM_SCRIPT.replace(/\\/g, "/")}`, import.meta.url))));
  });
});

describe("d1HookPermanentAlarm (#14977)", () => {
  it("dispara o CLI do alarme destacado, sem shell e sem console, com operação e erro", () => {
    const r = rootWithScript();
    const calls: Array<{ cmd: string; args: string[]; opts: Record<string, unknown> }> = [];
    let unref = 0;
    const out = hook.d1HookPermanentAlarm(r, "merge-guard: merge lock de vjpixel/diaria-studio", "D1 query: HTTP 403 — 7403: x", {
      host: "zen",
      spawnFn: (cmd, args, opts) => {
        calls.push({ cmd, args, opts });
        return { on() {}, unref: () => unref++ };
      },
    });
    // #15011: o resultado leva também o caminho do log do filho.
    assert.deepEqual(out, { status: "spawned", log: hook.d1LocksAlarmChildLogPath(r, "zen") });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.cmd, process.execPath);
    assert.deepEqual(calls[0]!.args.slice(0, 2), ["--import", "tsx"]);
    assert.equal(calls[0]!.args[2], join(r, "scripts", "lib", "d1-locks-alarm.ts"));
    assert.ok(calls[0]!.args.includes(`--repo-root=${r}`));
    assert.ok(calls[0]!.args.includes("--what=merge-guard: merge lock de vjpixel/diaria-studio"));
    assert.ok(calls[0]!.args.includes("--error=D1 query: HTTP 403 — 7403: x"));
    assert.equal(calls[0]!.opts.detached, true);
    assert.equal(calls[0]!.opts.windowsHide, true);
    assert.equal(calls[0]!.opts.shell, undefined);
    assert.equal(unref, 1);
  });

  it("sob node --test sem spawnFn: não dispara nada", () => {
    const out = hook.d1HookPermanentAlarm(rootWithScript(), "w", "e");
    assert.deepEqual(out, { status: "skipped", reason: "test-context" });
  });

  it("carimbo da máquina com menos de 1h: throttled, sem spawn; vencido: dispara", () => {
    const r = rootWithScript();
    const now = Date.parse("2026-12-07T12:00:00.000Z");
    const fp = hook.d1LocksAlarmFingerprint("zen");
    let spawned = 0;
    const spawnFn = () => {
      spawned++;
      return {};
    };
    writeFileSync(join(r, "data", ".d1-locks-alarm.json"), JSON.stringify({ [fp]: new Date(now - 10 * 60_000).toISOString() }));
    assert.deepEqual(hook.d1HookPermanentAlarm(r, "w", "e", { host: "zen", now, spawnFn }), { status: "throttled" });
    assert.equal(spawned, 0);
    // Outra máquina não é segurada pelo carimbo desta.
    assert.equal(hook.d1HookPermanentAlarm(r, "w", "e", { host: "300", now, spawnFn }).status, "spawned");
    writeFileSync(join(r, "data", ".d1-locks-alarm.json"), JSON.stringify({ [fp]: new Date(now - 2 * 3_600_000).toISOString() }));
    assert.equal(hook.d1HookPermanentAlarm(r, "w", "e", { host: "zen", now, spawnFn }).status, "spawned");
    assert.equal(spawned, 2);
  });

  it("spawn que lança vira `failed`, nunca exceção; script ausente pula", () => {
    const r = rootWithScript();
    const out = hook.d1HookPermanentAlarm(r, "w", "e", {
      spawnFn: () => {
        throw new Error("EPERM");
      },
    });
    assert.equal(out.status, "failed");
    assert.match(String(out.reason), /EPERM/);
    assert.deepEqual(hook.d1HookPermanentAlarm(root(), "w", "e", { spawnFn: () => ({}) }), {
      status: "skipped",
      reason: "script-ausente",
    });
  });
});

describe("CLI do alarme (o que o hook chama) — #14977", () => {
  it("--repo-root/--what/--error chegam ao alarme (erro com espaços e `--`)", () => {
    const r = root();
    const calls: string[][] = [];
    const out = runD1LocksAlarmCli(
      [`--repo-root=${r}`, "--what=merge-guard: merge lock de a/b", "--error=D1 query: HTTP 403 — 7403: --x y"],
      {
        host: "zen",
        now: Date.parse("2026-12-07T12:00:00.000Z"),
        run: (args: string[]) => {
          calls.push(args);
          if (args[0] === "issue" && args[1] === "list") return { status: 0, stdout: "[]", stderr: "" };
          if (args[0] === "issue" && args[1] === "create") {
            return { status: 0, stdout: "https://github.com/vjpixel/diaria-studio/issues/999\n", stderr: "" };
          }
          return { status: 0, stdout: "", stderr: "" };
        },
      },
    );
    assert.equal(out?.status, "done");
    const create = calls.find((a) => a[0] === "issue" && a[1] === "create");
    assert.ok(create, `esperava gh issue create: ${JSON.stringify(calls)}`);
    const body = create![create!.indexOf("--body") + 1] ?? "";
    assert.match(body, /merge-guard: merge lock de a\/b/);
    assert.match(body, /7403: --x y/);
  });

  it("sem --repo-root ou --what: não faz nada", () => {
    assert.equal(runD1LocksAlarmCli(["--what=x"]), null);
    assert.equal(runD1LocksAlarmCli([`--repo-root=${root()}`]), null);
  });
});

describe("consume-merge-grant-on-merge: alarme no erro permanente (#14977)", () => {
  const G = (n: number) => ({ grantedBy: "coord-1", grantedTo: "sess-x", grantedAt: `2026-12-07T12:00:0${n}.000Z` });

  it("marca de consumo com 403: alarme UMA vez (2 concessões) e rastro no run-log", async () => {
    const r = root();
    const alarms: Array<[string, string]> = [];
    await consume.markConsumedGrantsInD1(r, "sess-x", [G(1), G(2)], D1_ENV, fetch403, (_r, what, error) => {
      alarms.push([what, error]);
      return { status: "spawned" };
    });
    assert.equal(alarms.length, 1);
    assert.equal(alarms[0]![0], "consume-merge-grant: marca de consumo da concessão");
    assert.match(alarms[0]![1], /HTTP 403/);
    assert.match(readFileSync(join(r, "data", "run-log.jsonl"), "utf8"), /d1_hook_permanent_alarm/);
  });

  it("marca de consumo com 5xx (transitório): nenhum alarme", async () => {
    let called = 0;
    await consume.markConsumedGrantsInD1(root(), "sess-x", [G(1)], D1_ENV, fetch500, () => {
      called++;
      return { status: "spawned" };
    });
    assert.equal(called, 0);
  });

  it("leitura da concessão com 403: alarme; com 5xx: nenhum; alarme que lança não derruba", async () => {
    const alarms: string[] = [];
    const spy: AlarmFn = (_r, what) => {
      alarms.push(what);
      return { status: "spawned" };
    };
    assert.equal(await consume.findLiveMergeGrantInD1ForHook(root(), "sess-x", "a/b", Date.now(), D1_ENV, fetch403, spy), null);
    assert.equal(await consume.findLiveMergeGrantInD1ForHook(root(), "sess-x", "a/b", Date.now(), D1_ENV, fetch500, spy), null);
    assert.deepEqual(alarms, ["consume-merge-grant: concessão de merge"]);
    const r = root();
    const res = await consume.findLiveMergeGrantInD1ForHook(r, "sess-x", "a/b", Date.now(), D1_ENV, fetch403, () => {
      throw new Error("boom");
    });
    assert.equal(res, null);
    assert.match(readFileSync(join(r, "data", "run-log.jsonl"), "utf8"), /"status":"failed"/);
  });
});

// ─── guard de merge ponta a ponta ───────────────────────────────────────────

describe("block-gh-pr-merge-subagent: alarme no erro permanente (ponta a ponta, #14977)", () => {
  let server: Server;
  const mode = { status: 403 };
  after(() => {
    server?.closeAllConnections();
    server?.close();
  });

  async function start(): Promise<string> {
    server = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(mode.status, { "content-type": "application/json" });
        res.end(JSON.stringify(mode.status === 403 ? ERR_7403_BODY : { success: false, errors: [{ code: 7500, message: "x" }] }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  function makeRoot(): string {
    const r = root();
    spawnSync("git", ["init", "-q"], { cwd: r });
    const tag = machineTag();
    const now = new Date().toISOString();
    writeFileSync(
      join(sessionsDir(r), `overnight-${tag}-coord-1.json`),
      JSON.stringify({ kind: "overnight", sessionId: "coord-1", machineTag: tag, lastHeartbeat: now, startedAt: now }),
    );
    writeFileSync(join(sessionsDir(r), ".merge-lock.json"), JSON.stringify({ heldBy: "coord-1", acquiredAt: now }));
    return r;
  }

  function runHook(r: string, base: string): Promise<{ status: number | null; stdout: string }> {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [HOOK_PATH], {
        cwd: r,
        env: { ...withIsolatedGhConfig(), DIARIA_D1_API_BASE: base, ...D1_ENV },
      });
      let stdout = "";
      child.stdout.on("data", (c) => (stdout += c));
      child.on("close", (status) => resolve({ status, stdout }));
      child.stdin.end(
        JSON.stringify({ session_id: "coord-1", tool_name: "Bash", tool_input: { command: "gh pr merge 14977 --squash -R vjpixel/diaria-studio" } }),
      );
    });
  }

  function alarmEvents(r: string): Array<{ details: Record<string, unknown> }> {
    const p = join(r, "data", "run-log.jsonl");
    if (!existsSync(p)) return [];
    return readFileSync(p, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { message: string; details: Record<string, unknown> })
      .filter((e) => e.message === "d1_hook_permanent_alarm");
  }

  it("403 no merge lock: merge segue com o lock local e o alarme é acionado (1 vez)", async () => {
    const base = await start();
    mode.status = 403;
    const r = makeRoot();
    const res = await runHook(r, base);
    const out = res.stdout.trim() === "" ? {} : JSON.parse(res.stdout);
    assert.equal(out.hookSpecificOutput, undefined, `erro do D1 não pode bloquear: ${res.stdout}`);
    const ev = alarmEvents(r);
    assert.equal(ev.length, 1, JSON.stringify(ev));
    // Concessão e merge lock falham juntos; vale a 1ª permanente registrada.
    assert.match(String(ev[0]!.details.what), /^merge-guard: (concessão de merge|merge lock de vjpixel\/diaria-studio)$/);
    // Sob node --test o hook nunca dispara o processo real.
    assert.equal(ev[0]!.details.status, "skipped");
    assert.equal(ev[0]!.details.reason, "test-context");
  });

  it("5xx (transitório): nenhum alarme", async () => {
    mode.status = 500;
    const r = makeRoot();
    await runHook(r, `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    assert.equal(alarmEvents(r).length, 0);
  });

  it("D1 configurado sem credencial: alarme com a operação de indisponível", async () => {
    const r = makeRoot();
    const res = await new Promise<{ status: number | null }>((resolve) => {
      const env = { ...withIsolatedGhConfig() };
      delete env.CLOUDFLARE_ACCOUNT_ID;
      delete env.CLOUDFLARE_API_TOKEN;
      delete env.CLOUDFLARE_D1_TOKEN;
      delete env.DIARIA_D1_LOCKS;
      const child = spawn(process.execPath, [HOOK_PATH], { cwd: r, env: { ...env, DIARIA_D1_API_BASE: "http://127.0.0.1:9" } });
      child.stdout.resume();
      child.on("close", (status) => resolve({ status }));
      child.stdin.end(
        JSON.stringify({ session_id: "coord-1", tool_name: "Bash", tool_input: { command: "gh pr merge 14977 --squash -R vjpixel/diaria-studio" } }),
      );
    });
    assert.equal(res.status, 0);
    const ev = alarmEvents(r);
    assert.equal(ev.length, 1, JSON.stringify(ev));
    assert.equal(ev[0]!.details.what, D1_CLIENT_UNAVAILABLE_WHAT);
  });
});
