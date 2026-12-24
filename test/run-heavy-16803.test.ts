/**
 * #16803 — trabalho pesado com teto de memória (`scripts/lib/heavy-job.ts`).
 * Tudo com dependências injetadas: não precisa de Linux nem de systemd.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EXIT_NO_CAPACITY,
  EXIT_OOM,
  EXIT_UNAVAILABLE,
  EXIT_USAGE,
  JOB_ENV,
  SCOPE_SCRIPT,
  WAIT_LIMIT_MS,
  buildSystemdRunArgs,
  exitCodeOf,
  parseHeavyArgs,
  parseMemAvailable,
  parseSize,
  runHeavy,
  type HeavyDeps,
  type SpawnOutcome,
} from "../scripts/lib/heavy-job.ts";

const GiB = 1024 ** 3;
const meminfo = (gib: number) =>
  `MemTotal:       30000000 kB\nMemFree:          100 kB\nMemAvailable:   ${(gib * GiB) / 1024} kB\n`;

interface Call {
  command: string;
  args: string[];
  env: Record<string, string | undefined>;
}

function fake(over: Partial<HeavyDeps> = {}, outcome: SpawnOutcome = { status: 0 }) {
  const calls: Call[] = [];
  const logs: string[] = [];
  let clock = 1000;
  const deps: HeavyDeps = {
    platform: "linux",
    env: { XDG_RUNTIME_DIR: "/run/user/1000" },
    selfCommand: ["node", "run-heavy.ts"],
    signals: { SIGKILL: 9, SIGTERM: 15 },
    readMeminfo: () => meminfo(20),
    hasCommand: () => true,
    run: (command, args, env) => (calls.push({ command, args, env }), outcome),
    now: () => clock,
    sleep: async (ms) => void (clock += ms),
    log: (l) => logs.push(l),
    ...over,
  };
  return { deps, calls, logs, elapsed: () => clock - 1000 };
}

const locked = (deadline: number, ...cmd: string[]) => ["--locked", String(deadline), "--", ...cmd];

describe("heavy-job: parsers", () => {
  it("MemAvailable de /proc/meminfo, em bytes; linha ausente = null", () => {
    assert.equal(parseMemAvailable(meminfo(12)), 12 * GiB);
    assert.equal(parseMemAvailable("MemTotal: 1 kB\nMemFree: 1 kB\n"), null);
    assert.equal(parseMemAvailable(""), null);
  });

  it("tamanhos com sufixo binário do systemd", () => {
    assert.equal(parseSize("10G"), 10 * GiB);
    assert.equal(parseSize("300M"), 300 * 1024 ** 2);
    for (const bad of ["0", "10GB", "infinity", "-1G", ""]) assert.equal(parseSize(bad), null, bad);
  });

  it("argumentos: teto default 10G, `--` obrigatório, flag desconhecida é erro", () => {
    const ok = parseHeavyArgs(["--", "python", "x.py", "--max", "1G"]);
    assert.ok(typeof ok !== "string");
    assert.equal(ok.max, "10G");
    assert.deepEqual(ok.command, ["python", "x.py", "--max", "1G"]);
    for (const argv of [["python"], ["--"], ["--max", "x", "--", "a"], ["--maxx", "--", "a"]]) {
      assert.equal(typeof parseHeavyArgs(argv), "string", argv.join(" "));
    }
  });

  it("sinal vira 128+n: SIGKILL = 137", () => {
    assert.equal(exitCodeOf({ status: null, signal: "SIGKILL" }, { SIGKILL: 9 }), 137);
    assert.equal(exitCodeOf({ status: 3 }, {}), 3);
    assert.equal(exitCodeOf({ status: null, error: new Error("x") }, {}), EXIT_UNAVAILABLE);
  });
});

describe("heavy-job: argv do systemd-run", () => {
  it("scope do usuário com teto, sem swap, OOMPolicy=continue e choom 500", () => {
    const args = buildSystemdRunArgs("10G", ["py", "a b"]);
    assert.deepEqual(args.slice(0, 14), [
      "--user", "--scope", "--quiet", "--collect",
      "-p", "MemoryMax=10G", "-p", "MemorySwapMax=0", "-p", "OOMPolicy=continue",
      "--", "sh", "-c", SCOPE_SCRIPT,
    ]);
    assert.deepEqual(args.slice(14), ["sh", "py", "a b"]);
    assert.match(SCOPE_SCRIPT, /choom -n 500 -- "\$@"/);
    assert.match(SCOPE_SCRIPT, /memory\.peak/);
    assert.match(SCOPE_SCRIPT, /exit 137/);
  });

  // O script do scope roda num `sh` de verdade: pega erro de aspas e de sintaxe.
  const hasSh = spawnSync("sh", ["-n", "-c", "true"]).status === 0;
  it("SCOPE_SCRIPT tem sintaxe de shell válida", { skip: !hasSh }, () => {
    const r = spawnSync("sh", ["-n", "-c", SCOPE_SCRIPT], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
  });
});

// `choom` e o cgroup são trocados por dublês; o resto é o script que roda no scope.
describe("heavy-job: código de saída do scope", () => {
  const hasSh = spawnSync("sh", ["-c", "true"]).status === 0;
  const run = (events: string | null, command: string) => {
    const dir = mkdtempSync(join(tmpdir(), "heavy-16803-"));
    try {
      if (events !== null) writeFileSync(join(dir, "memory.events"), events);
      const script = SCOPE_SCRIPT.replace(/^cg=.*$/m, `cg='${dir.replaceAll("\\", "/")}'`);
      return spawnSync("sh", ["-c", `choom() { shift 3; "$@"; }\n${script}`, "sh", "sh", "-c", command], {
        encoding: "utf8",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("sem oom_kill: devolve o código do comando e imprime o pico", { skip: !hasSh }, () => {
    const r = run("oom 0\noom_kill 0\noom_group_kill 0\n", "exit 7");
    assert.equal(r.status, 7, r.stderr);
    assert.match(r.stderr, /pico de memoria indisponivel/);
    assert.equal(run(null, "exit 0").status, 0);
  });

  it("com oom_kill no cgroup: 137, mesmo com o comando saindo por outro código", { skip: !hasSh }, () => {
    for (const cmd of ["exit 1", "exit 0"]) assert.equal(run("oom_kill 2\n", cmd).status, EXIT_OOM, cmd);
  });
});

describe("heavy-job: fluxo e códigos de saída", () => {
  it("fora do lock: reexecuta sob flock em $XDG_RUNTIME_DIR, com prazo de 15 min", async () => {
    const f = fake();
    assert.equal(await runHeavy(["--max", "300M", "--", "cmd", "a"], f.deps), 0);
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].command, "flock");
    assert.deepEqual(f.calls[0].args, [
      "-w", "900", "-E", "75", "/run/user/1000/diaria-heavy.lock",
      "node", "run-heavy.ts", "--locked", String(1000 + WAIT_LIMIT_MS), "--max", "300M", "--", "cmd", "a",
    ]);
  });

  it("lock ocupado até o fim: sai 75", async () => {
    const f = fake({}, { status: EXIT_NO_CAPACITY });
    assert.equal(await runHeavy(["--", "cmd"], f.deps), 75);
    assert.match(f.logs.join("\n"), /75/);
  });

  it("sob o lock com memória de sobra: systemd-run, com a marca de job no ambiente", async () => {
    const f = fake({ readMeminfo: () => meminfo(12) });
    assert.equal(await runHeavy(locked(5000, "cmd"), f.deps), 0);
    assert.equal(f.calls[0].command, "systemd-run");
    assert.deepEqual(f.calls[0].args, buildSystemdRunArgs("10G", ["cmd"]));
    assert.equal(f.calls[0].env[JOB_ENV], "1");
  });

  it("abaixo de teto + 2 GB: espera até o prazo e sai 75 sem iniciar", async () => {
    const f = fake({ readMeminfo: () => meminfo(11) });
    assert.equal(await runHeavy(locked(1000 + WAIT_LIMIT_MS, "cmd"), f.deps), EXIT_NO_CAPACITY);
    assert.equal(f.calls.length, 0);
    assert.equal(f.elapsed(), WAIT_LIMIT_MS);
  });

  it("memória volta durante a espera: inicia", async () => {
    let reads = 0;
    const f = fake({ readMeminfo: () => meminfo(++reads < 3 ? 1 : 20) });
    assert.equal(await runHeavy(locked(1000 + WAIT_LIMIT_MS, "cmd"), f.deps), 0);
    assert.equal(f.calls[0].command, "systemd-run");
  });

  it("estouro do teto: 137", async () => {
    const f = fake({}, { status: EXIT_OOM });
    assert.equal(await runHeavy(locked(5000, "cmd"), f.deps), 137);
    assert.match(f.logs.join("\n"), /teto de 10G/);
  });

  it("Linux sem systemd-run, sem XDG_RUNTIME_DIR ou sem meminfo: diz a causa e não roda", async () => {
    const cases: Array<[Partial<HeavyDeps>, string[], RegExp]> = [
      [{ hasCommand: (c) => c !== "systemd-run" }, ["--", "cmd"], /sem systemd-run/],
      [{ env: {} }, ["--", "cmd"], /XDG_RUNTIME_DIR/],
      [{ readMeminfo: () => "lixo" }, locked(5000, "cmd"), /MemAvailable não medido/],
      [{ readMeminfo: () => { throw new Error("EACCES"); } }, locked(5000, "cmd"), /EACCES/],
    ];
    for (const [over, argv, cause] of cases) {
      const f = fake(over);
      assert.equal(await runHeavy(argv, f.deps), EXIT_UNAVAILABLE, String(cause));
      assert.equal(f.calls.length, 0);
      assert.match(f.logs.join("\n"), cause);
    }
  });

  it("uso errado: 2", async () => {
    assert.equal(await runHeavy(["cmd"], fake().deps), EXIT_USAGE);
  });

  it("fora do Linux, ou já dentro de um job: roda o comando direto", async () => {
    for (const over of [{ platform: "win32" }, { env: { [JOB_ENV]: "1" } }]) {
      const f = fake(over, { status: 7 });
      assert.equal(await runHeavy(["--", "cmd", "x"], f.deps), 7);
      assert.deepEqual([f.calls[0].command, f.calls[0].args], ["cmd", ["x"]]);
    }
  });

  it("CLI de ponta a ponta: sem comando sai 2", () => {
    const r = spawnSync(process.execPath, ["--import", "tsx", "scripts/run-heavy.ts"], { encoding: "utf8" });
    assert.equal(r.status, EXIT_USAGE, r.stderr);
    assert.match(r.stderr, /uso:/);
  });
});
