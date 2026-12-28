/**
 * test/task-runner-tmp-quota-17453.test.ts (#17453) — /tmp na cota (EDQUOT)
 * não pode impedir a task de rodar. "Não grava" é simulado com um caminho cujo
 * pai não existe.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runScheduledTask } from "../scripts/lib/task-runner.ts";
import { localLockDir, useWritableTmpDir } from "../scripts/lib/writable-tmpdir.ts";
import type { ScheduledTaskDefinition } from "../scripts/lib/scheduled-tasks.ts";
import type { GitSyncResult } from "../scripts/lib/git-sync.ts";
import { tempDir } from "./_helpers/temp-dir.ts";

const NOOP_SYNC = (): GitSyncResult =>
  ({ outcome: "already_up_to_date", up_to_date: true, commits_behind: 0, warnings: [] }) as unknown as GitSyncResult;

const def: ScheduledTaskDefinition = {
  name: "Diaria-Teste-Cota",
  description: "fixture",
  steps: [{ key: "p", script: "x.ts", args: ["--log", "{tempLogPath}"] }],
  logPath: "x/.log",
  schedule: { kind: "daily", hour: 1, minute: 0 },
  issue: "#17453",
} as ScheduledTaskDefinition;

describe("#17453 — log temporário que não grava", () => {
  it("a task roda, o log vai para a reserva e o log final sai completo", () => {
    const dir = tempDir("runner-17453-");
    const reports: string[] = [];
    let seen = "";
    const r = runScheduledTask(def, {
      rootDir: dir,
      logPathOverride: join(dir, "final.log"),
      tempLogPathOverride: join(dir, "nao-existe", "t.log"),
      fallbackTmpDirOverride: join(dir, "reserva"),
      syncCode: NOOP_SYNC,
      reportFailure: (m) => reports.push(m),
      execStep: (_s, args) => {
        seen = args[1];
        assert.match(readFileSync(seen, "utf8"), /----- p -----/);
        return { code: 0, output: "rodou" };
      },
    });
    assert.equal(r.code, 0);
    assert.equal(seen, join(dir, "reserva", "t.log"));
    assert.equal(existsSync(seen), false);
    const final = readFileSync(join(dir, "final.log"), "utf8");
    assert.match(final, /fixture =====[\s\S]*rodou[\s\S]*fim \(p=0\)/);
    assert.equal(reports.length, 1);
  });

  it("sem reserva possível, roda só com o log em memória", () => {
    const dir = tempDir("runner-17453-mem-");
    writeFileSync(join(dir, "arquivo"), "");
    let ran = 0;
    const r = runScheduledTask(def, {
      rootDir: dir,
      logPathOverride: join(dir, "final.log"),
      tempLogPathOverride: join(dir, "nao-existe", "t.log"),
      fallbackTmpDirOverride: join(dir, "arquivo", "sub"),
      syncCode: NOOP_SYNC,
      reportFailure: () => {},
      execStep: () => (ran++, { code: 0, output: "rodou" }),
    });
    assert.equal(ran, 1);
    assert.equal(r.code, 0);
    assert.match(readFileSync(join(dir, "final.log"), "utf8"), /rodou/);
  });
});

describe("#17453 — runner troca o TMPDIR dos passos", { skip: process.platform === "win32" ? "os.tmpdir() ignora TMPDIR no Windows" : false }, () => {
  it("com o tmpdir sem gravar, o passo já roda com a reserva no env", () => {
    const dir = tempDir("runner-17453-env-");
    const saved = { TMPDIR: process.env.TMPDIR, HOME: process.env.HOME };
    process.env.TMPDIR = join(dir, "nao-existe");
    process.env.HOME = dir;
    let seen: string | undefined;
    try {
      const r = runScheduledTask(def, {
        rootDir: dir,
        logPathOverride: join(dir, "final.log"),
        syncCode: NOOP_SYNC,
        reportFailure: () => {},
        execStep: () => ((seen = process.env.TMPDIR), { code: 0, output: "" }),
      });
      assert.equal(r.code, 0);
    } finally {
      for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    assert.equal(seen, join(dir, ".cache", "diaria", "tmp"));
    assert.match(readFileSync(join(dir, "final.log"), "utf8"), /não aceita escrita/);
  });
});

describe("#17453 — useWritableTmpDir", () => {
  const edquot = (bad: string) => (d: string): void => {
    if (d === bad) throw new Error("Unknown system error -122");
  };

  it("gravável: não mexe no env", () => {
    const env: NodeJS.ProcessEnv = {};
    const dir = tempDir("wtmp-");
    assert.equal(useWritableTmpDir({ env, current: dir }), null);
    assert.equal(env.TMPDIR, undefined);
  });

  it("na cota: TMPDIR vai para a reserva, que os passos herdam", () => {
    const env: NodeJS.ProcessEnv = {};
    const fallback = join(tempDir("wtmp-"), "a", "b");
    assert.match(useWritableTmpDir({ env, current: "/t", fallback, probe: edquot("/t") }) ?? "", /-122/);
    assert.equal(env.TMPDIR, fallback);
    assert.equal(existsSync(fallback), true);
  });

  it("locks ficam num diretório fixo em disco, fora do tmpdir", () => {
    const home = tempDir("wtmp-home-");
    assert.equal(localLockDir(home), join(home, ".cache", "diaria", "locks"));
    assert.equal(existsSync(localLockDir(home)), true);
  });

  it("os dois falhando: avisa, não lança e deixa o env como estava", () => {
    const env: NodeJS.ProcessEnv = {};
    const msg = useWritableTmpDir({ env, current: "/t", fallback: tempDir("wtmp-"), probe: () => { throw new Error("cheio"); } });
    assert.match(msg ?? "", /também não/);
    assert.equal(env.TMPDIR, undefined);
  });
});
