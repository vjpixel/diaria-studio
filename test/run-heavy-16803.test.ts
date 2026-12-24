/**
 * #16803 — trabalho pesado com teto de memória (`scripts/lib/heavy-job.ts`).
 * O fluxo usa dependências injetadas; o script do scope roda num `sh` de
 * verdade. Os blocos com `flock` e `systemd-run` reais só rodam onde existem.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EXIT_NO_CAPACITY,
  EXIT_NOT_FOUND,
  EXIT_OOM,
  EXIT_UNAVAILABLE,
  EXIT_USAGE,
  JOB_ENV,
  buildScopeScript,
  buildSystemdRunArgs,
  exitCodeOf,
  parseHeavyArgs,
  parseMeminfo,
  parseSize,
  runHeavy,
  type HeavyDeps,
  type SpawnOutcome,
} from "../scripts/lib/heavy-job.ts";

const GiB = 1024 ** 3;
const meminfo = (totalGib: number, availGib = totalGib) =>
  `MemTotal:       ${(totalGib * GiB) / 1024} kB\nMemFree:  100 kB\nMemAvailable:   ${(availGib * GiB) / 1024} kB\n`;
const slashes = (p: string) => p.replaceAll("\\", "/");
const MARK = "/run/user/1000/diaria-heavy-42-1000.mark";

interface Call {
  command: string;
  args: string[];
  env: Record<string, string | undefined>;
}

/** `systemd-run` falso: grava `mark` no arquivo de estágio, como o script do scope faria. */
function fake(over: Partial<HeavyDeps> = {}, outcome: SpawnOutcome = { status: 0 }, mark: string | null = "scope\nrun\n") {
  const calls: Call[] = [];
  const logs: string[] = [];
  const files: Record<string, string> = { "/proc/meminfo": meminfo(32) };
  const removed: string[] = [];
  const deps: HeavyDeps = {
    platform: "linux",
    env: { XDG_RUNTIME_DIR: "/run/user/1000" },
    pid: 42,
    signals: { SIGKILL: 9, SIGTERM: 15, SIGINT: 2, SIGHUP: 1 },
    readFile: (path) => {
      if (path in files) return files[path];
      throw Object.assign(new Error(`ENOENT ${path}`), { code: "ENOENT" });
    },
    removeFile: (path) => void removed.push(path),
    hasCommand: () => true,
    run: (command, args, env) => {
      calls.push({ command, args, env });
      if (command === "systemd-run" && mark !== null) files[MARK] = mark;
      return { done: Promise.resolve(outcome), kill: () => {} };
    },
    onSignal: () => () => {},
    now: () => 1000,
    log: (l) => logs.push(l),
    ...over,
  };
  return { deps, calls, logs, files, removed };
}

describe("heavy-job: parsers", () => {
  it("campos de /proc/meminfo, em bytes; linha ausente = null", () => {
    assert.equal(parseMeminfo(meminfo(32, 12), "MemAvailable"), 12 * GiB);
    assert.equal(parseMeminfo(meminfo(32, 12), "MemTotal"), 32 * GiB);
    assert.equal(parseMeminfo("MemFree: 1 kB\n", "MemAvailable"), null);
  });

  it("tamanhos com sufixo binário do systemd", () => {
    assert.equal(parseSize("10G"), 10 * GiB);
    assert.equal(parseSize("300M"), 300 * 1024 ** 2);
    for (const bad of ["0", "10GB", "infinity", "-1G", ""]) assert.equal(parseSize(bad), null, bad);
  });

  it("argumentos: teto default 10G, `--` obrigatório, flag desconhecida (ou --locked) é erro", () => {
    const ok = parseHeavyArgs(["--", "python", "x.py", "--max", "1G"]);
    assert.ok(typeof ok !== "string");
    assert.equal(ok.max, "10G");
    assert.deepEqual(ok.command, ["python", "x.py", "--max", "1G"]);
    for (const argv of [["python"], ["--"], ["--max", "x", "--", "a"], ["--locked", "9", "--", "a"]]) {
      assert.equal(typeof parseHeavyArgs(argv), "string", argv.join(" "));
    }
  });

  it("sinal vira 128+n; comando inexistente 127; outro erro de spawn 69", () => {
    const missing = Object.assign(new Error("x"), { code: "ENOENT" });
    assert.equal(exitCodeOf({ status: null, signal: "SIGKILL" }, { SIGKILL: 9 }), 137);
    assert.equal(exitCodeOf({ status: 3 }, {}), 3);
    assert.equal(exitCodeOf({ status: null, error: missing }, {}), EXIT_NOT_FOUND);
    assert.equal(exitCodeOf({ status: null, error: new Error("x") }, {}), EXIT_UNAVAILABLE);
  });
});

describe("heavy-job: argv do systemd-run", () => {
  const args = buildSystemdRunArgs({
    unit: "u.scope",
    max: "10G",
    mark: "/r/m",
    lock: "/r/l",
    needKb: 5,
    parentPid: 7,
    command: ["py", "${HOME} $$"],
  });

  it("scope do usuário, sem expansão de ambiente, teto, sem swap, OOMPolicy=continue", () => {
    assert.deepEqual(args.slice(0, 15), [
      "--user", "--scope", "--quiet", "--collect", "--expand-environment=no", "--unit=u.scope",
      "-p", "MemoryMax=10G", "-p", "MemorySwapMax=0", "-p", "OOMPolicy=continue",
      "--", "sh", "-c",
    ]);
    assert.deepEqual(args.slice(16), ["sh", "/r/m", "/r/l", "900", "5", "7", "py", "${HOME} $$"]);
    assert.match(args[15], /choom -n 500 -- "\$@"/);
    assert.match(args[15], /cg=\/sys\/fs\/cgroup\$\(cut -d: -f3 \/proc\/self\/cgroup\)/);
  });

  const hasSh = spawnSync("sh", ["-n", "-c", "true"]).status === 0;
  it("o script do scope tem sintaxe de shell válida", { skip: !hasSh }, () => {
    const r = spawnSync("sh", ["-n", "-c", args[15]], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
  });
});

interface ScopeOpts {
  max?: string | null;
  swap?: string | null;
  events?: string;
  availKb?: number;
  stubs?: string;
  markName?: string;
}

const STUBS = 'choom() { shift 3; "$@"; }\nflock() { return 0; }\nkill() { return 0; }';

/** Roda o script do scope com cgroup, meminfo, `choom`, `flock` e `kill` falsos. */
function runScope(command: string[], o: ScopeOpts = {}) {
  const dir = mkdtempSync(join(tmpdir(), "heavy-16803-"));
  try {
    const put = (name: string, value: string | null) => value !== null && writeFileSync(join(dir, name), value);
    put("memory.max", o.max === undefined ? "1000\n" : o.max);
    put("memory.swap.max", o.swap === undefined ? "0\n" : o.swap);
    put("memory.events", o.events ?? "max 0\noom 0\noom_kill 0\n");
    put("meminfo", `MemAvailable:   ${o.availKb ?? 500} kB\n`);
    const d = slashes(dir);
    const script = buildScopeScript({ cgroup: `'${d}'`, meminfo: `${d}/meminfo`, poll: 1 });
    const r = spawnSync(
      "sh",
      ["-c", `${o.stubs ?? STUBS}\n${script}`, "sh", `${d}/${o.markName ?? "mark"}`, `${d}/lock`, "0", "100", "1", ...command],
      { encoding: "utf8", timeout: 20_000 },
    );
    const mark = existsSync(join(dir, "mark")) ? readFileSync(join(dir, "mark"), "utf8") : "";
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, mark };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const hasShell = spawnSync("sh", ["-c", "true"]).status === 0;

describe("heavy-job: script do scope", { skip: !hasShell }, () => {
  const marker = ["sh", "-c", "echo RODOU"];

  it("teto ausente ou `max`: 69 com a causa, sem rodar o comando", () => {
    for (const o of [{ max: null }, { max: "max\n" }, { swap: null }, { swap: "max\n" }]) {
      const r = runScope(marker, o);
      assert.equal(r.status, EXIT_UNAVAILABLE, r.stderr);
      assert.match(r.stderr, /teto nao aplicado/);
      assert.equal(r.stdout, "");
      assert.equal(r.mark, "scope\n");
    }
  });

  it("marca de estágio que não grava: 69 com a causa, sem rodar", () => {
    const r = runScope(marker, { markName: "sem-dir/mark" });
    assert.equal(r.status, EXIT_UNAVAILABLE, r.stderr);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /nao gravei a marca de estagio/);
  });

  it("com teto e memória: roda, marca o início e imprime o pico", () => {
    const r = runScope(marker);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /RODOU/);
    assert.match(r.stderr, /pico de memoria indisponivel bytes \(inclui page cache\)/);
    assert.equal(r.mark, "scope\nrun\n");
  });

  it("75 e 69 do próprio comando passam sem causa inventada", () => {
    for (const code of [69, 75]) {
      const r = runScope(["sh", "-c", `exit ${code}`]);
      assert.equal(r.status, code, r.stderr);
      assert.doesNotMatch(r.stderr, /NAO iniciado|lock|teto/);
    }
  });

  it("comando inexistente: 127", () => {
    const r = runScope(["nao-existe-16803"]);
    assert.equal(r.status, EXIT_NOT_FOUND);
    assert.match(r.stderr, /comando nao encontrado/);
  });

  it("lock: avisa logo, espera, e sai 75 se continuar ocupado; erro do flock vira 69", () => {
    const stub = (rc: number) => `${STUBS}\nflock() { return ${rc}; }`;
    const busy = runScope(marker, { stubs: stub(75) });
    assert.equal(busy.status, EXIT_NO_CAPACITY, busy.stderr);
    assert.match(busy.stderr, /lock ocupado por outro trabalho pesado; esperando/);
    assert.equal(busy.stdout, "");
    const broken = runScope(marker, { stubs: stub(66) });
    assert.equal(broken.status, EXIT_UNAVAILABLE);
    assert.match(broken.stderr, /flock falhou \(codigo 66\)/);
  });

  it("memória abaixo do exigido: 75 sem iniciar", () => {
    const r = runScope(marker, { availKb: 99 });
    assert.equal(r.status, EXIT_NO_CAPACITY, r.stderr);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /ate o fim da espera/);
  });

  it("quem chamou saiu durante a espera: nada inicia", () => {
    const r = runScope(marker, { stubs: `${STUBS}\nkill() { return 1; }` });
    assert.equal(r.status, EXIT_NO_CAPACITY, r.stderr);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /quem chamou saiu/);
  });

  it("oom_kill: 137, atribuindo ao teto só quando o cgroup bateu nele", () => {
    const own = runScope(["sh", "-c", "exit 1"], { events: "max 4\noom 1\noom_kill 2\n" });
    assert.equal(own.status, EXIT_OOM, own.stderr);
    assert.match(own.stderr, /teto de memoria atingido/);
    // `max` > 0 sem `oom` é só reclaim de page cache.
    const global = runScope(["sh", "-c", "exit 0"], { events: "max 9\noom 0\noom_kill 1\n" });
    assert.equal(global.status, EXIT_OOM, global.stderr);
    assert.match(global.stderr, /OOM global/);
    assert.doesNotMatch(global.stderr, /teto de memoria atingido/);
  });
});

describe("heavy-job: fluxo", () => {
  it("systemd-run com a marca de job; a marca de estágio é apagada no fim", async () => {
    const f = fake({}, { status: 7 });
    assert.equal(await runHeavy(["--max", "300M", "--", "cmd", "a"], f.deps), 7);
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].command, "systemd-run");
    assert.ok(f.calls[0].args.includes("--expand-environment=no"));
    assert.deepEqual(f.calls[0].args.slice(-6), [
      "/run/user/1000/diaria-heavy.lock", "900", String(300 * 1024 + 2 * 1024 ** 2), "42", "cmd", "a",
    ]);
    assert.equal(f.calls[0].env[JOB_ENV], "1");
    assert.deepEqual(f.removed, [MARK]);
  });

  it("systemd-run falha antes do script do scope (sem bus, propriedade recusada): 69 com a causa", async () => {
    const f = fake({}, { status: 1 }, null);
    assert.equal(await runHeavy(["--", "cmd"], f.deps), EXIT_UNAVAILABLE);
    assert.match(f.logs.join("\n"), /systemd-run \(ou o script do scope\) falhou antes do comando \(código 1/);
  });

  it("SIGTERM/SIGINT/SIGHUP encerram o scope e saem 128+n", async () => {
    for (const [signal, code] of [["SIGTERM", 143], ["SIGINT", 130], ["SIGHUP", 129]] as const) {
      let fire: (s: string) => void = () => {};
      let finish: (o: SpawnOutcome) => void = () => {};
      let killed = false;
      const calls: Call[] = [];
      const f = fake({
        onSignal: (h) => ((fire = h), () => {}),
        run: (command, args, env) => {
          calls.push({ command, args, env });
          if (command !== "systemd-run") return { done: Promise.resolve({ status: 0 }), kill: () => {} };
          return { done: new Promise((r) => (finish = r)), kill: () => void (killed = true) };
        },
      });
      const running = runHeavy(["--", "cmd"], f.deps);
      fire(signal);
      finish({ status: null, signal: "SIGKILL" });
      assert.equal(await running, code, signal);
      assert.ok(killed);
      assert.deepEqual([calls[1].command, calls[1].args], [
        "systemctl", ["--user", "kill", "--signal=SIGKILL", "diaria-heavy-42-1000.scope"],
      ]);
      assert.equal(calls.length, 2);
      assert.match(f.logs.join("\n"), /scope diaria-heavy-42-1000\.scope encerrado/);
    }
  });

  it("systemctl kill falhou: confere com is-active e só afirma o que viu", async () => {
    for (const [isActive, expected] of [[0, /pode ainda estar rodando/], [1, /pode ainda estar rodando/], [3, /scope \S+ encerrado/], [4, /scope \S+ encerrado/]] as const) {
      let fire: (s: string) => void = () => {};
      let finish: (o: SpawnOutcome) => void = () => {};
      const f = fake({
        onSignal: (h) => ((fire = h), () => {}),
        run: (command, args) => {
          if (command === "systemd-run") return { done: new Promise((r) => (finish = r)), kill: () => {} };
          return { done: Promise.resolve({ status: args.includes("is-active") ? isActive : 1 }), kill: () => {} };
        },
      });
      const running = runHeavy(["--", "cmd"], f.deps);
      fire("SIGTERM");
      finish({ status: null, signal: "SIGKILL" });
      assert.equal(await running, 143);
      assert.match(f.logs.join("\n"), expected, `is-active ${isActive}`);
    }
  });

  it("erro que não é ENOENT ao ler a marca não vira 'não iniciado'", async () => {
    const f = fake({}, { status: 7 });
    const read = f.deps.readFile;
    f.deps.readFile = (path) => {
      if (path === MARK) throw Object.assign(new Error("EACCES: marca"), { code: "EACCES" });
      return read(path);
    };
    assert.equal(await runHeavy(["--", "cmd"], f.deps), 7);
    assert.match(f.logs.join("\n"), /não li a marca.*EACCES/);
    assert.doesNotMatch(f.logs.join("\n"), /NÃO iniciado/);
  });

  it("falha ao apagar a marca não troca o código de saída", async () => {
    const f = fake({ removeFile: () => { throw new Error("EROFS"); } }, { status: 7 });
    assert.equal(await runHeavy(["--", "cmd"], f.deps), 7);
    assert.match(f.logs.join("\n"), /não apaguei a marca.*EROFS/);
  });

  it("--max que não cabe na máquina recusa na hora", async () => {
    const f = fake();
    f.files["/proc/meminfo"] = meminfo(11);
    assert.equal(await runHeavy(["--", "cmd"], f.deps), EXIT_USAGE);
    assert.equal(f.calls.length, 0);
    assert.match(f.logs.join("\n"), /não cabe/);
  });

  it("Linux sem ferramenta, sem sh, sem XDG_RUNTIME_DIR ou sem meminfo: 69 e não roda", async () => {
    const cases: Array<[Partial<HeavyDeps>, RegExp]> = [
      [{ hasCommand: (c) => c !== "systemd-run" }, /sem systemd-run/],
      [{ hasCommand: () => { throw new Error("não consegui rodar sh"); } }, /não consegui conferir/],
      [{ env: {} }, /XDG_RUNTIME_DIR/],
      [{ readFile: () => "lixo" }, /MemTotal não medido/],
      [{ readFile: () => { throw new Error("EACCES"); } }, /EACCES/],
    ];
    for (const [over, cause] of cases) {
      const f = fake(over);
      assert.equal(await runHeavy(["--", "cmd"], f.deps), EXIT_UNAVAILABLE, String(cause));
      assert.equal(f.calls.length, 0);
      assert.match(f.logs.join("\n"), cause);
    }
  });

  it("uso errado: 2", async () => {
    assert.equal(await runHeavy(["cmd"], fake().deps), EXIT_USAGE);
  });

  it("fora do Linux: roda o comando direto", async () => {
    const f = fake({ platform: "win32" }, { status: 7 });
    assert.equal(await runHeavy(["--", "cmd", "x"], f.deps), 7);
    assert.deepEqual([f.calls[0].command, f.calls[0].args], ["cmd", ["x"]]);
  });

  it("DIARIA_HEAVY_JOB=1 só vale num diaria-heavy-*.scope com memory.max finito", async () => {
    const env = { [JOB_ENV]: "1", XDG_RUNTIME_DIR: "/run/user/1000" };
    const own = "/a/diaria-heavy-7-9.scope";
    for (const [cg, max, expected] of [
      [own, "314572800\n", "cmd"],
      [own, "max\n", "systemd-run"],
      [own, null, "systemd-run"],
      ["/a/tmux-spawn-1.scope", "314572800\n", "systemd-run"],
    ] as const) {
      const f = fake({ env });
      f.files["/proc/self/cgroup"] = `0::${cg}\n`;
      if (max !== null) f.files[`/sys/fs/cgroup${cg}/memory.max`] = max;
      await runHeavy(["--", "cmd"], f.deps);
      assert.equal(f.calls[0].command, expected, `${cg} ${max}`);
    }
  });

  it("CLI de ponta a ponta: sem comando sai 2", () => {
    const r = spawnSync(process.execPath, ["--import", "tsx", "scripts/run-heavy.ts"], { encoding: "utf8" });
    assert.equal(r.status, EXIT_USAGE, r.stderr);
    assert.match(r.stderr, /uso:/);
  });
});

const hasFlock = process.platform === "linux" && spawnSync("flock", ["--version"]).status === 0;

describe("heavy-job: flock real, dois processos", { skip: !hasFlock }, () => {
  it("o lock segue com o trabalho mesmo morto o sh de cima, e o segundo sai 75", async () => {
    const dir = mkdtempSync(join(tmpdir(), "heavy-lock-16803-"));
    try {
      writeFileSync(join(dir, "memory.max"), "1\n");
      writeFileSync(join(dir, "memory.swap.max"), "0\n");
      writeFileSync(join(dir, "meminfo"), "MemAvailable: 500 kB\n");
      const script = `choom() { shift 3; "$@"; }\n${buildScopeScript({ cgroup: `'${dir}'`, meminfo: `${dir}/meminfo` })}`;
      const argv = (wait: number, inner: string) => [
        "-c", script, "sh", `${dir}/mark`, `${dir}/lock`, String(wait), "100", String(process.pid), "sh", "-c", inner,
      ];
      const first = spawn("sh", argv(0, "echo pronto; exec sleep 3"), { stdio: ["ignore", "pipe", "ignore"] });
      await new Promise((r) => first.stdout!.once("data", r));
      first.kill("SIGKILL");
      const second = spawnSync("sh", argv(0, "echo NAO"), { encoding: "utf8" });
      assert.equal(second.status, EXIT_NO_CAPACITY, second.stderr);
      assert.equal(second.stdout, "");
      const third = spawnSync("sh", argv(10, "echo DEPOIS"), { encoding: "utf8" });
      assert.equal(third.status, 0, third.stderr);
      assert.match(third.stdout, /DEPOIS/);
      first.stdout!.destroy();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// Sondado à parte: o único motivo para pular é não haver systemd de usuário.
const hasUserSystemd =
  process.platform === "linux" && spawnSync("systemd-run", ["--user", "--scope", "--quiet", "--", "true"]).status === 0;

describe("heavy-job: systemd-run real", { skip: !hasUserSystemd }, () => {
  const heavy = (...command: string[]) => {
    const env = { ...process.env };
    delete env[JOB_ENV];
    return spawnSync(
      process.execPath,
      ["--import", "tsx", "scripts/run-heavy.ts", "--max", "300M", "--", ...command],
      { encoding: "utf8", env, timeout: 60_000 },
    );
  };

  it("o comando roda sob memory.max, com os argumentos sem expansão", () => {
    const inner = 'cat /sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)/memory.max; printf "%s\\n" "$1"';
    const r = heavy("sh", "-c", inner, "sh", "${HOME} $$");
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, `${300 * 1024 ** 2}\n\${HOME} $$\n`);
  });

  it("estouro real: 600 MB sob teto de 300M sai 137, culpando o teto", () => {
    const r = heavy("python3", "-c", 'x = b"x" * (600 << 20); print("SOBREVIVEU")');
    assert.equal(r.status, EXIT_OOM, r.stderr);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /teto de memoria atingido/);
  });
});
