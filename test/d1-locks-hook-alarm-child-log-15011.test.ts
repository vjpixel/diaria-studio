/**
 * #15011 — rastro do filho destacado do alarme D1 dos hooks de merge.
 *
 * Antes: `d1HookPermanentAlarm` disparava o CLI com `stdio: "ignore"` e o
 * hook registrava `spawned` no run-log. Se o filho morresse antes de gravar o
 * carimbo e o `d1_locks_permanent_alarm` (tsx ausente, exceção no import,
 * processo morto junto com o hook), não sobrava nada. Agora o hook grava uma
 * linha `hook spawn` em `data/.d1-locks-alarm-child.log` ANTES do spawn e liga
 * stdout/stderr do filho a esse arquivo; o CLI escreve `start`/`done`.
 *
 * Resíduo do review da #15023: o arquivo leva o hostname no nome
 * (`.d1-locks-alarm-child.<host>.log`, `data/` sincroniza entre máquinas), o
 * hook grava `hook spawned pid=H child=C` (hooks concorrentes) e o teste não
 * cria mais junction de `node_modules` no root temporário (o rm recursivo do
 * cleanup nunca tem link para seguir).
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hostname, tmpdir } from "node:os";
import { spawn, spawnSync, type SpawnOptions } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as hook from "../.claude/hooks/lib/d1-locks.mjs";
import {
  d1LocksAlarmChildLogHost,
  d1LocksAlarmChildLogPath,
  describeD1LocksAlarmOutcome,
} from "../scripts/lib/d1-locks-alarm.ts";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const ALARM_CLI = join(REPO, "scripts", "lib", "d1-locks-alarm.ts");

/** Algum link (symlink/junction) direto no root? O cleanup recusa o rm recursivo nesse caso. */
function hasLinkEntry(r: string): boolean {
  try {
    return readdirSync(r).some((name) => lstatSync(join(r, name)).isSymbolicLink());
  } catch {
    return false;
  }
}

const roots: string[] = [];
after(() => {
  for (const r of roots) {
    // Nunca rm recursivo num root com link dentro (um link para o node_modules
    // real seria percorrido num ambiente que siga junctions). Nenhum teste cria
    // link hoje; se algum voltar a criar, o root fica no tmp em vez de arriscar.
    if (hasLinkEntry(r)) continue;
    // O filho destacado pode ainda segurar o log no Windows (EBUSY): retenta.
    rmSync(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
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
  it("paridade do caminho TS × hook, com e sem host explícito", () => {
    assert.equal(hook.d1LocksAlarmChildLogPath("/r"), d1LocksAlarmChildLogPath("/r"));
    for (const h of ["zen", "Neo", "300", "NEO PC/x", " .zen. ", "", "ção"]) {
      assert.equal(hook.d1LocksAlarmChildLogPath("/r", h), d1LocksAlarmChildLogPath("/r", h), `host=${JSON.stringify(h)}`);
      assert.equal(hook.d1LocksAlarmChildLogHost(h), d1LocksAlarmChildLogHost(h), `host=${JSON.stringify(h)}`);
    }
  });

  it("um arquivo por máquina: hostname no nome, minúsculo e só com [a-z0-9._-]", () => {
    assert.equal(hook.d1LocksAlarmChildLogPath("/r", "Zen"), join("/r", "data", ".d1-locks-alarm-child.zen.log"));
    assert.equal(hook.d1LocksAlarmChildLogPath("/r", "NEO PC/x"), join("/r", "data", ".d1-locks-alarm-child.neo-pc-x.log"));
    assert.equal(hook.d1LocksAlarmChildLogPath("/r", ""), join("/r", "data", ".d1-locks-alarm-child.desconhecida.log"));
    assert.equal(
      hook.d1LocksAlarmChildLogPath("/r"),
      join("/r", "data", `.d1-locks-alarm-child.${hook.d1LocksAlarmChildLogHost(hostname())}.log`),
    );
    assert.notEqual(hook.d1LocksAlarmChildLogPath("/r", "zen"), hook.d1LocksAlarmChildLogPath("/r", "300"));
  });

  it("regressão: duas máquinas no mesmo `data/` escrevem em arquivos separados", () => {
    const r = root();
    hook.d1HookPermanentAlarm(r, "w", "e", { host: "zen", spawnFn: () => ({ pid: 1 }) });
    hook.d1HookPermanentAlarm(r, "w", "e", { host: "300", spawnFn: () => ({ pid: 2 }) });
    const zen = readFileSync(hook.d1LocksAlarmChildLogPath(r, "zen"), "utf8");
    const s300 = readFileSync(hook.d1LocksAlarmChildLogPath(r, "300"), "utf8");
    assert.match(zen, /host=zen /);
    assert.doesNotMatch(zen, /host=300 /);
    assert.match(s300, /host=300 /);
    assert.doesNotMatch(s300, /host=zen /);
    // Nada no nome antigo, compartilhado.
    assert.equal(existsSync(join(r, "data", ".d1-locks-alarm-child.log")), false);
  });

  it("grava `hook spawn` ANTES do spawn e liga stdout/stderr do filho ao arquivo", () => {
    const r = root();
    let seenAtSpawn = "";
    let stdio: unknown;
    const out = hook.d1HookPermanentAlarm(r, "merge-guard: merge lock", "HTTP 403 — 7403", {
      host: "zen",
      spawnFn: (_cmd, _args, opts) => {
        seenAtSpawn = readFileSync(hook.d1LocksAlarmChildLogPath(r, "zen"), "utf8");
        stdio = opts.stdio;
        return { pid: 4242, on() {}, unref() {} };
      },
    });
    assert.deepEqual(out, { status: "spawned", pid: 4242, log: hook.d1LocksAlarmChildLogPath(r, "zen") });
    assert.match(seenAtSpawn, /hook spawn pid=\d+ host=zen what=merge-guard: merge lock error=HTTP 403 — 7403\n$/);
    assert.ok(Array.isArray(stdio), `stdio devia ser array, veio ${JSON.stringify(stdio)}`);
    const [inn, o, e] = stdio as unknown[];
    assert.equal(inn, "ignore");
    assert.equal(typeof o, "number");
    assert.equal(o, e);
  });

  it("hooks concorrentes: `hook spawned pid=H child=C` liga cada hook ao pid do filho", () => {
    const r = root();
    hook.d1HookPermanentAlarm(r, "w", "e", { host: "zen", spawnFn: () => ({ pid: 4242 }) });
    hook.d1HookPermanentAlarm(r, "w", "e", { host: "zen", spawnFn: () => ({ pid: 5151 }) });
    hook.d1HookPermanentAlarm(r, "w", "e", { host: "zen", spawnFn: () => ({}) });
    const lines = readFileSync(hook.d1LocksAlarmChildLogPath(r, "zen"), "utf8").trim().split("\n");
    const spawned = lines.filter((l) => / hook spawned /.test(l));
    assert.equal(spawned.length, 3, lines.join("\n"));
    assert.match(spawned[0]!, new RegExp(` hook spawned pid=${process.pid} child=4242$`));
    assert.match(spawned[1]!, / child=5151$/);
    // Sem pid devolvido pelo spawn: `child=-`, nunca linha faltando.
    assert.match(spawned[2]!, / child=-$/);
    // Cada `hook spawned` vem logo depois do `hook spawn` da mesma chamada.
    for (const s of spawned) assert.match(lines[lines.indexOf(s) - 1]!, / hook spawn pid=/);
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
      host: "zen",
      spawnFn: () => {
        throw new Error("EPERM-15011");
      },
    });
    assert.equal(out.status, "failed");
    const log = readFileSync(hook.d1LocksAlarmChildLogPath(r, "zen"), "utf8");
    assert.match(log, /hook spawn pid=/);
    assert.match(log, /hook spawn-failed EPERM-15011/);
  });

  it("acima do teto o arquivo recomeça; abaixo, acumula", () => {
    const r = root();
    const p = hook.d1LocksAlarmChildLogPath(r, "zen");
    writeFileSync(p, "velho\n");
    hook.d1HookPermanentAlarm(r, "w", "e", { host: "zen", spawnFn: () => ({}) });
    assert.match(readFileSync(p, "utf8"), /^velho\n.*hook spawn/s);
    writeFileSync(p, "x".repeat(hook.D1_LOCKS_ALARM_CHILD_LOG_MAX_BYTES + 1));
    hook.d1HookPermanentAlarm(r, "w", "e", { host: "zen", spawnFn: () => ({}) });
    const after2 = readFileSync(p, "utf8");
    assert.ok(!after2.startsWith("x"), "devia ter recomeçado");
    assert.match(after2, /hook spawn/);
  });

  it("regressão: filho destacado REAL que morre antes de gravar deixa o stderr no arquivo", async () => {
    // Stub que morre no import, antes de qualquer carimbo/run-log — o cenário da issue.
    const r = root({ script: 'throw new Error("boom-15011");\n' });
    // `--import tsx` resolveria a partir do cwd do filho (o root, sem node_modules).
    // Em vez de criar uma junction para o node_modules do repo (que o rm
    // recursivo do cleanup poderia percorrer), troca só o especificador pelo
    // URL absoluto do tsx do repo; o resto do spawn (detached, stdio no fd) é o real.
    const tsxUrl = import.meta.resolve("tsx");
    const spawnFn = (cmd: string, args: string[], opts: Record<string, unknown>) =>
      spawn(cmd, args.map((a) => (a === "tsx" ? tsxUrl : a)), opts as SpawnOptions);
    const out = hook.d1HookPermanentAlarm(r, "w", "HTTP 403", { host: "zen", spawnFn });
    assert.equal(out.status, "spawned");
    assert.equal(typeof out.pid, "number");
    assert.equal(existsSync(join(r, "node_modules")), false, "o teste não cria node_modules no root");
    const p = hook.d1LocksAlarmChildLogPath(r, "zen");
    const ok = await waitFor(() => /boom-15011/.test(readFileSync(p, "utf8")));
    const log = readFileSync(p, "utf8");
    assert.ok(ok, `stderr do filho não chegou ao log:\n${log}`);
    assert.ok(log.indexOf("hook spawn") < log.indexOf("boom-15011"), "linha do hook vem antes do stderr do filho");
    assert.match(log, new RegExp(` hook spawned pid=${process.pid} child=${out.pid}\\n`));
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
