/**
 * test/cli-estrito-limpeza-17456.test.ts (#17456, #17443) — `--help` e flag
 * desconhecida não removem nada nos scripts de GC e limpeza.
 *
 * Tudo roda contra diretório temporário. Onde o script não aceita outra raiz,
 * o caso usa só argv que seria ensaio mesmo sem a recusa (sem `--push`) ou
 * chama `main` com o efeito injetado.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tempDir } from "./_helpers/temp-dir.ts";
import { registerSession, GC_CONSERVATIVE_MAX_AGE_MS } from "../scripts/lib/session-registry.ts";
import { main as gcMain } from "../scripts/session-registry-gc.ts";
import { main as pruneHistoryMain } from "../scripts/prune-audience-history.ts";
import { main as sweepMain, type MainDeps } from "../scripts/orphaned-test-process-sweep.ts";
import { main as deleteSchedulesMain } from "../scripts/delete-test-schedules.ts";

const ROOT = resolve(import.meta.dirname, "..");

function run(script: string, args: string[], home?: string) {
  const env = home ? { ...process.env, HOME: home, USERPROFILE: home } : process.env;
  return spawnSync(process.execPath, ["--import", "tsx", join(ROOT, "scripts", script), ...args], {
    cwd: ROOT,
    env,
    encoding: "utf8",
    timeout: 60_000,
  });
}

/** `--help` sai 0 com o uso; flag inventada sai `code`; `marker` (linha do trabalho real) não aparece. */
function assertRefuses(script: string, base: string[], marker: RegExp, opts: { home?: string; code?: number } = {}) {
  const help = run(script, [...base, "--help"], opts.home);
  assert.equal(help.status, 0, `${script} --help: ${help.stderr}`);
  assert.match(help.stdout, /^uso: /);
  assert.doesNotMatch(help.stdout + help.stderr, marker);
  const bogus = run(script, [...base, "--nao-existe"], opts.home);
  assert.equal(bogus.status, opts.code ?? 1, `${script} --nao-existe: ${bogus.stdout}`);
  assert.match(bogus.stderr, /desconhecida/);
  assert.doesNotMatch(bogus.stdout + bogus.stderr, marker);
}

describe("#17456 session-registry-gc", () => {
  it("--help, -h e flag inventada não removem registro removível", async () => {
    const root = tempDir("gc-17456-");
    const old = new Date(Date.now() - GC_CONSERVATIVE_MAX_AGE_MS - 60_000).toISOString();
    registerSession(root, "develop", "sess-velha", { tag: "outra-maquina", startedAt: old });
    const file = join(root, "data", "sessions", "develop-outra-maquina-sess-velha.json");
    assert.ok(existsSync(file), "fixture não criou o registro");

    const previous = process.exitCode;
    try {
      for (const [argv, code] of [[["--help"], 0], [["-h"], 0], [["--nao-existe"], 1], [["--dryrun"], 1]] as const) {
        await gcMain([...argv], root);
        assert.equal(process.exitCode, code, argv.join(" "));
        assert.ok(existsSync(file), `${argv.join(" ")} removeu o registro`);
      }
      // Controle: o registro é mesmo removível.
      await gcMain([], root);
      assert.ok(!existsSync(file));
    } finally {
      process.exitCode = previous;
    }
  });
});

describe("#17443 scripts de limpeza", () => {
  it("cleanup-merged-worktrees não varre", () => {
    assertRefuses("cleanup-merged-worktrees.ts", ["--root", tempDir("wt-17443-")], /tempo total/);
  });

  it("cleanup-tmp-300 não apaga sobra parada", () => {
    const base = tempDir("tmp-17443-");
    const claudeDir = join(base, "claude");
    const stale = join(claudeDir, "-proj", "sessao-velha");
    mkdirSync(stale, { recursive: true });
    const past = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    utimesSync(stale, past, past);
    const tmpRoot = join(base, "tmp");
    mkdirSync(tmpRoot);
    assertRefuses("cleanup-tmp-300.ts", ["--claude-dir", claudeDir, "--tmp-root", tmpRoot], /tmpRoot=/, { home: base });
    assert.ok(existsSync(stale));
  });

  it("cleanup-round-tmp não apaga a pasta da rodada", () => {
    const home = tempDir("round-17443-");
    const created = run("cleanup-round-tmp.ts", ["--round", "990101", "--create"], home);
    const dir = created.stdout.trim();
    assert.ok(dir.startsWith(home) && existsSync(dir), created.stderr);
    assertRefuses("cleanup-round-tmp.ts", ["--round", "990101"], /liberad/, { home });
    assert.equal(run("cleanup-round-tmp.ts", ["--round", "990101", "--dryrun"], home).status, 1);
    assert.ok(existsSync(dir));
  });

  it("prune-video-montage-cache e prune-edition-videos com --apply não apagam", () => {
    const data = tempDir("prune-17443-");
    assertRefuses("prune-video-montage-cache.ts", ["--apply", "--data-root", data, "--cache-dir", data], /\[prune-video-montage-cache\]/);
    assertRefuses("prune-edition-videos.ts", ["--apply", "--data-root", data], /\[prune-edition-videos\]/);
  });

  it("branch-cleanup, cleanup-merged-branches e cleanup-preflight-subscribers recusam", () => {
    assertRefuses("branch-cleanup.ts", [], /\[branch-cleanup\]/);
    assertRefuses("cleanup-merged-branches.ts", ["--root", tempDir("br-17443-")], /\[cleanup-merged-branches\]/);
    assertRefuses("cleanup-preflight-subscribers.ts", ["--campaign", "preflight-2608"], /status antes|\[cleanup-preflight-subscribers\]/, { code: 2 });
  });

  it("prune-audience-history não consolida", () => {
    const ran: boolean[] = [];
    const runFn = (dry: boolean) => void ran.push(dry);
    assert.equal(pruneHistoryMain(["--help"], runFn), 0);
    assert.equal(pruneHistoryMain(["--nao-existe"], runFn), 1);
    assert.deepEqual(ran, []);
    assert.equal(pruneHistoryMain(["--dry-run"], runFn), 0);
    assert.deepEqual(ran, [true]);
  });

  it("orphaned-test-process-sweep não lista nem mata", () => {
    const touched: string[] = [];
    const deps: MainDeps = {
      platform: "linux",
      listProcesses: () => (touched.push("list"), []),
      readProcessNow: () => null,
      killPid: () => void touched.push("kill"),
      log: () => {},
      warn: () => {},
    };
    assert.equal(sweepMain(["--help"], deps), 0);
    assert.equal(sweepMain(["--nao-existe"], deps), 1);
    assert.deepEqual(touched, []);
  });

  it("delete-test-schedules não chega a ler a edição", async () => {
    const dir = tempDir("sched-17456-");
    writeFileSync(join(dir, "06-social-published.json"), "isto não é JSON");
    assert.equal(await deleteSchedulesMain(["--edition-dir", dir, "--help"]), 0);
    assert.equal(await deleteSchedulesMain(["--edition-dir", dir, "--dryrun"]), 2);
  });
});
