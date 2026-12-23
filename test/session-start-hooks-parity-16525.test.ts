/**
 * #16525: os dois hooks de início de sessão duplicam a lógica de `scripts/lib/`
 * em JS puro. Estes testes rodam o hook de verdade, com HOME fictício, e
 * comparam com a lib.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildMemoryPendingWarning,
  buildMemorySyncGuardWarning,
  checkMemorySyncGuardOnDisk,
  probeMemoryPending,
  resolveMemoryDir,
  shouldAutostartMemorySync,
} from "../scripts/lib/memory-sync-guard.ts";
import {
  DEFAULT_AUTOSYNC_DEBOUNCE_MS,
  decideClaudeConfigAutosyncAction,
} from "../scripts/lib/claude-config-autosync.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const HOOKS = join(ROOT, ".claude", "hooks");
const MEMORY_HOOK = join(HOOKS, "session-start-memory-sync-guard.mjs");
const CONFIG_HOOK = join(HOOKS, "session-start-claude-config-sync.mjs");
const SKIP_WIN32 = process.platform === "win32" && "usa symlink e HOME";

// #16623: repo herdado do ambiente desviaria os `git` destes testes para fora do temporário.
for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete process.env[name];

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "hooks-16525-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const GIT_ENV = {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_CONFIG_NOSYSTEM: "1",
};

function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { ...process.env, ...GIT_ENV, HOME: home, USERPROFILE: home, ...extra };
}

describe("paridade: guard de memória (#16525)", { skip: SKIP_WIN32 }, () => {
  const cwd = "/projeto/ficticio";

  /** `NODE_TEST_CONTEXT` herdado impede o hook de disparar sync. */
  function runHook(): string | null {
    const r = spawnSync(process.execPath, [MEMORY_HOOK], {
      input: JSON.stringify({ cwd }),
      env: env({ NODE_TEST_CONTEXT: "1" }),
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.additionalContext : null;
  }

  function fromLib(dir: string): string | null {
    const result = checkMemorySyncGuardOnDisk(dir);
    if (result.status !== "ok") return buildMemorySyncGuardWarning(result, dir);
    const statusPath = join(dir, ".git", "memory-sync-status.json");
    const s = existsSync(statusPath) ? JSON.parse(readFileSync(statusPath, "utf8")) : null;
    const state = { failedStep: s && !s.ok ? s.step : null, lastOkAt: s?.lastOkAt ?? null };
    const git = (args: string[]) => {
      const r = spawnSync("git", [`--git-dir=${join(dir, ".git")}`, `--work-tree=${dir}`, ...args], {
        env: env(),
        encoding: "utf8",
      });
      return r.status === 0 ? r.stdout : null;
    };
    return buildMemoryPendingWarning(probeMemoryPending(git), state, dir);
  }

  function makeRepo(dir: string): void {
    mkdirSync(dir, { recursive: true });
    for (const args of [["init", "-q", "-b", "master"]]) spawnSync("git", args, { cwd: dir, env: env() });
    writeFileSync(join(dir, "_index.json"), "{}\n");
    spawnSync("git", ["add", "-A"], { cwd: dir, env: env() });
    const r = spawnSync("git", ["commit", "-qm", "seed"], { cwd: dir, env: env() });
    assert.equal(r.status, 0);
  }

  it("ausente, desconectada, com pendência e com falha anterior: hook = lib", () => {
    const dir = resolveMemoryDir(cwd, home);
    assert.equal(runHook(), null);
    mkdirSync(dir, { recursive: true });
    assert.equal(runHook(), fromLib(dir));
    assert.match(runHook()!, /fora do mecanismo/);
    makeRepo(dir);
    writeFileSync(join(dir, "nova.md"), "x\n");
    writeFileSync(
      join(dir, ".git", "memory-sync-status.json"),
      JSON.stringify({ at: new Date().toISOString(), step: "conflict", ok: false, lastOkAt: "2020-01-01T00:00:00Z" }),
    );
    assert.equal(runHook(), fromLib(dir));
    assert.match(runHook()!, /falhou em conflict.*não deu para conferir.*sem commit.*bem-sucedida há/);
  });

  /** Sem `NODE_TEST_CONTEXT`, o hook dispara o sync sobre o repo FICTÍCIO (sem remote). */
  async function autostart(dir: string, waitMs: number): Promise<boolean> {
    const clean = env();
    delete clean.NODE_TEST_CONTEXT;
    const r = spawnSync(process.execPath, [MEMORY_HOOK], {
      input: JSON.stringify({ cwd }),
      env: clean,
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.equal(r.status, 0, r.stderr);
    const status = join(dir, ".git", "memory-sync-status.json");
    const lock = join(dir, ".git", "memory-sync.lock");
    const until = Date.now() + waitMs;
    while (Date.now() < until) {
      if (existsSync(status) && !existsSync(lock)) return JSON.parse(readFileSync(status, "utf8")).step === "no-remote";
      await new Promise((done) => setTimeout(done, 200));
    }
    return false;
  }

  it("disparo: igual a shouldAutostartMemorySync (#16525)", async () => {
    const dir = resolveMemoryDir(cwd, home);
    makeRepo(dir);
    const base = { connected: true, testContext: false, lastAttemptAt: null, nowMs: Date.now() };

    const timers = join(home, ".config", "systemd", "user");
    mkdirSync(timers, { recursive: true });
    writeFileSync(join(timers, "diaria-backlog-reconcile.timer"), "");
    assert.equal(shouldAutostartMemorySync({ ...base, hasSyncTask: true }), false);
    assert.equal(await autostart(dir, 4_000), false, "no 300 quem sincroniza é a task");

    rmSync(timers, { recursive: true });
    assert.equal(shouldAutostartMemorySync({ ...base, hasSyncTask: false }), true);
    assert.equal(await autostart(dir, 60_000), true);
  });
});

describe("paridade: auto-arme do claude-config (#16525)", { skip: SKIP_WIN32 }, () => {
  /** O filho roda no mesmo processo (`CHILD=1`), sobre um repo fictício. */
  function runHook(): void {
    const r = spawnSync(process.execPath, [CONFIG_HOOK], {
      env: env({
        CLAUDE_CONFIG_AUTOSYNC_CHILD: "1",
        CLAUDE_CONFIG_DIR: join(home, "claude-config"),
        CLAUDE_CONFIG_HOME_DIR: join(home, ".claude"),
      }),
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.equal(r.status, 0, r.stderr);
  }
  const state = () => join(home, "claude-config", ".diaria-studio-autosync-state.json");
  const readState = () => JSON.parse(readFileSync(state(), "utf8"));
  const lib = (isArmed: boolean, lastRunAt: string | null) =>
    decideClaudeConfigAutosyncAction({
      repoExists: true,
      isArmed,
      lastRunAt,
      now: new Date(),
      debounceMs: DEFAULT_AUTOSYNC_DEBOUNCE_MS,
    }).kind;

  beforeEach(() => {
    mkdirSync(join(home, "claude-config", ".git"), { recursive: true });
    writeFileSync(join(home, "claude-config", "bootstrap.sh"), "exit 0\n");
    mkdirSync(join(home, ".claude"));
  });

  it("repo não armado: os dois mandam rodar o bootstrap", () => {
    assert.equal(lib(false, null), "bootstrap");
    runHook();
    assert.equal(readState().step, "bootstrap");
  });

  it("armado: os dois pulam", () => {
    writeFileSync(join(home, "claude-config", "settings.json"), "{}\n");
    symlinkSync(join(home, "claude-config", "settings.json"), join(home, ".claude", "settings.json"));
    assert.equal(lib(true, null), "skip");
    runHook();
    assert.equal(readState().step, "skip-ja-armado");
  });

  it("dentro do debounce: os dois pulam sem regravar o estado", () => {
    const lastRunAt = new Date().toISOString();
    writeFileSync(state(), JSON.stringify({ lastRunAt }));
    assert.equal(lib(false, lastRunAt), "skip");
    runHook();
    assert.deepEqual(readState(), { lastRunAt });
  });

  it("debounce vencido: os dois voltam a agir", () => {
    const lastRunAt = new Date(Date.now() - DEFAULT_AUTOSYNC_DEBOUNCE_MS - 60_000).toISOString();
    writeFileSync(state(), JSON.stringify({ lastRunAt }));
    assert.equal(lib(false, lastRunAt), "bootstrap");
    runHook();
    assert.equal(readState().step, "bootstrap");
  });
});
