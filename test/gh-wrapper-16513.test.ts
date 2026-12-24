/** Regressão #16513: formas que passavam pelo wrapper do `gh` sem checagem. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { withoutGhCredentials, writeFakeGh } from "./_helpers/fake-gh.ts";
import {
  evaluateGhInvocation,
  isPublishingInvocation,
  readsImplicitStdin,
  requiresStdin,
  rewriteStdinPaths,
} from "../hermes/scripts/lib/gh-wrapper-core.mjs";
import { findRealGh } from "../hermes/scripts/gh-wrapper.mjs";
import {
  buildHermesGhWrapperAlarm,
  checkHermesGhWrapper,
  parseServicePath,
  resolveGhInPath,
} from "../scripts/lib/hermes-gh-wrapper-check.ts";
import { hermesGhWrapperAlarm } from "../scripts/systemd-units-drift-alarm.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const WRAPPER = join(ROOT, "hermes/scripts/gh-wrapper.mjs");
const SKIP_WIN32 = process.platform === "win32" && "#11243: gh-wrapper só é instalado no 300 (Linux)";
// separador do `Environment=PATH=` de uma unit: é o do systemd, não o da plataforma do teste
const SYSTEMD_SEP = ":";
// sintético, montado em runtime
const KEY = "sk-or-v1-" + "a1b2c3d4".repeat(8);
const GROUPS = ["pr", "issue", "release", "gist"];

describe("#16513: `new` é `create`", () => {
  it("segredo fictício é recusado com create e com new, nos quatro grupos", () => {
    for (const group of GROUPS) {
      for (const sub of ["create", "new"]) {
        const flag = group === "release" ? "--notes" : group === "gist" ? "--desc" : "--body";
        const argv = [group, sub, ...(group === "release" ? ["v1"] : []), flag, KEY];
        if (group === "gist") argv.push("-");
        assert.equal(isPublishingInvocation(argv), true, `${group} ${sub}`);
        assert.equal(evaluateGhInvocation(argv, { stdinText: "" }).blocked, true, `${group} ${sub}`);
      }
    }
  });

  it("flag global antes de `new` não esconde o comando", () => {
    assert.equal(evaluateGhInvocation(["--repo", "o/r", "issue", "new", "--body", KEY]).blocked, true);
    assert.equal(evaluateGhInvocation(["pr", "-R", "o/r", "new", "-b", KEY]).blocked, true);
  });
});

describe("#16513: repasse de envSecrets", () => {
  it("valor do .env no corpo recusa, citando só o nome", () => {
    const value = "valor-ficticio-" + "0123456789";
    const r = evaluateGhInvocation(["pr", "comment", "1", "--body", `x ${value}`], {
      envSecrets: [{ name: "FICTICIO", value }],
    });
    assert.deepEqual([r.blocked, r.secrets], [true, [".env:FICTICIO"]]);
  });
});

describe("#16513: caminhos de stdin e pipes", () => {
  it("/dev/stdin vira `-` no argv repassado, sem tocar texto literal", () => {
    const cases: [string[], string[]][] = [
      [["pr", "comment", "1", "--body-file", "/dev/stdin"], ["pr", "comment", "1", "--body-file", "-"]],
      [["pr", "comment", "1", "--body-file=/dev/fd/0"], ["pr", "comment", "1", "--body-file=-"]],
      [["pr", "comment", "1", "-F/dev/stdin"], ["pr", "comment", "1", "-F-"]],
      [["api", "x", "-F", "body=@/dev/stdin"], ["api", "x", "-F", "body=@-"]],
      [["api", "x", "--field=body=@/dev/stdin"], ["api", "x", "--field=body=@-"]],
      [["api", "x", "-f", "body=@/dev/stdin"], ["api", "x", "-f", "body=@/dev/stdin"]],
      [["gist", "create", "/dev/stdin"], ["gist", "create", "-"]],
      [["pr", "comment", "1", "--body", "/dev/stdin"], ["pr", "comment", "1", "--body", "/dev/stdin"]],
    ];
    for (const [input, expected] of cases) assert.deepEqual(rewriteStdinPaths(input), expected, input.join(" "));
  });
});

describe("#16513: stdin do gist", () => {
  it("todo caminho de stdin é lido, inclusive o implícito", () => {
    for (const path of ["-", "/dev/stdin", "/dev/fd/0"]) {
      assert.equal(requiresStdin(["gist", "create", path]), true, path);
      assert.equal(requiresStdin(["gist", "new", path]), true, path);
      assert.equal(evaluateGhInvocation(["gist", "create", path], { stdinText: KEY }).blocked, true, path);
    }
    assert.equal(readsImplicitStdin(["gist", "create", "-f", "a.txt"]), true);
    assert.equal(evaluateGhInvocation(["gist", "new"], { stdinText: KEY }).blocked, true);
    assert.equal(requiresStdin(["gist", "create", "a.txt"]), false);
    assert.equal(requiresStdin(["gist", "create", "--help"]), false);
  });

  it("stdin não lido conta como ilegível", () => {
    for (const argv of [["gist", "create", "/dev/stdin"], ["pr", "comment", "1", "-F", "-"]]) {
      const r = evaluateGhInvocation(argv, {});
      assert.deepEqual([r.blocked, r.unreadable], [true, ["stdin"]], argv.join(" "));
    }
  });
});

describe("#16513: .env e stdin ilegíveis", () => {
  const unreadableEnv = ["/x/.env (EACCES)"];

  it("core: .env ilegível recusa o que publica e deixa passar leitura", () => {
    const r = evaluateGhInvocation(["pr", "comment", "1", "--body", "ok"], { unreadableEnv });
    assert.deepEqual([r.blocked, r.unreadable], [true, unreadableEnv]);
    assert.equal(evaluateGhInvocation(["pr", "view", "1"], { unreadableEnv }).blocked, false);
  });

  it("wrapper: stdin que não dá pra ler recusa o comando", { skip: SKIP_WIN32 }, () => {
    const dir = mkdtempSync(join(tmpdir(), "gh-16513-stdin-"));
    const fd = openSync(dir, "r"); // ler um diretório dá EISDIR
    try {
      writeFakeGh(dir, `#!/bin/sh\necho chamado\n`);
      const r = spawnSync(process.execPath, [WRAPPER, "pr", "comment", "1", "-F", "-"], {
        env: withoutGhCredentials({ ...process.env, PATH: dir }),
        stdio: [fd, "pipe", "pipe"],
        encoding: "utf8",
        timeout: 20_000,
      });
      assert.equal(r.status, 1, r.stderr);
      assert.match(r.stderr, /não consegui ler stdin/);
      assert.equal(r.stdout, "");
    } finally {
      closeSync(fd);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("#16513: com o wrapper instalado, o gh se comporta igual", { skip: SKIP_WIN32 }, () => {
  /** Instala o wrapper por symlink num PATH temporário com um `gh` falso atrás. */
  const env = (dir: string, extra: NodeJS.ProcessEnv = {}) =>
    withoutGhCredentials({
      ...process.env,
      PATH: [join(dir, "wrap"), join(dir, "real"), dirname(process.execPath), "/bin"].join(delimiter),
      ...extra,
    });
  function installed(run: (gh: (argv: string[], input?: Buffer) => ReturnType<typeof spawnSync>, dir: string) => void) {
    const dir = mkdtempSync(join(tmpdir(), "gh-16513-pass-"));
    try {
      for (const d of ["wrap", "real"]) mkdirSync(join(dir, d));
      symlinkSync(WRAPPER, join(dir, "wrap", "gh"));
      // ecoa argv (um por linha, no stderr) e stdin (byte a byte, no stdout)
      writeFakeGh(
        join(dir, "real"),
        `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a" >&2; done\ncat\nexit "\${FAKE_EXIT:-0}"\n`,
      );
      run(
        (argv, input) =>
          spawnSync(join(dir, "wrap", "gh"), argv, {
            env: env(dir, { FAKE_EXIT: argv.includes("run") ? "7" : "0" }),
            input: input ?? Buffer.alloc(0),
            timeout: 20_000,
          }),
        dir,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("argv de api, run e merge chega intacto, e o código de saída volta", () => {
    installed((gh) => {
      for (const argv of [
        ["api", "repos/o/r/pulls/1", "--jq", ".head.sha"],
        ["api", "-X", "PUT", "repos/o/r/pulls/1/update-branch", "-f", "expected_head_sha=abc"],
        ["run", "watch", "123", "--exit-status"],
        ["pr", "merge", "1", "--squash", "--match-head-commit", "0123abc"],
      ]) {
        const r = gh(argv);
        assert.equal(r.status, argv.includes("run") ? 7 : 0, argv.join(" "));
        assert.deepEqual(String(r.stderr).trimEnd().split("\n"), argv);
      }
    });
  });

  it("stdin chega byte a byte, herdado ou relido pelo wrapper", () => {
    installed((gh) => {
      const bytes = Buffer.from([0, 1, 2, 0xff, 0xfe, 10, 200]);
      for (const argv of [["auth", "login", "--with-token"], ["api", "repos/o/r/issues", "--input", "-"]]) {
        const r = gh(argv, bytes);
        assert.equal(r.status, 0, String(r.stderr));
        assert.deepEqual(r.stdout, bytes, argv.join(" "));
      }
    });
  });

  it("/dev/stdin chega ao gh como `-`, com o conteúdo", () => {
    installed((gh) => {
      const r = gh(["pr", "comment", "1", "--body-file", "/dev/stdin"], Buffer.from("texto limpo"));
      assert.equal(r.status, 0, String(r.stderr));
      assert.equal(String(r.stdout), "texto limpo");
      assert.match(String(r.stderr), /--body-file\n-\n/);
    });
  });

  it("<(cmd) é recusado antes de chamar o gh", () => {
    installed((_gh, dir) => {
      const script = 'exec gh pr comment 1 --body-file <(printf oi)';
      const r = spawnSync("/bin/bash", ["-c", script], { env: env(dir), encoding: "utf8", timeout: 20_000 });
      assert.equal(r.status, 1, r.stderr);
      assert.match(r.stderr, /não é arquivo regular|arquivo regular/);
      assert.equal(r.stdout, "");
    });
  });

  // Com fim: `gh` órfão em laço infinito segura o pipe e trava o grupo de testes por 15 min.
  const WAIT_10S = "i=0; while [ $i -lt 100 ]; do sleep 0.1; i=$((i+1)); done\n";

  it("SIGTERM assim que o gh nasce também o encerra", () => {
    const dir = mkdtempSync(join(tmpdir(), "gh-16513-race-"));
    try {
      const mark = join(dir, "terminado");
      writeFakeGh(dir, `#!/bin/sh\ntrap 'echo x > ${mark}; exit 0' TERM\nkill -TERM $PPID\n${WAIT_10S}`);
      // Segura o wrapper logo após o spawn, para o sinal chegar sempre nessa janela.
      const preload = join(dir, "segura.cjs");
      writeFileSync(
        preload,
        `const cp = require("node:child_process"); const { spawn } = cp;
cp.spawn = (...a) => { const c = spawn(...a); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000); return c; };
require("node:module").syncBuiltinESMExports();\n`,
      );
      const r = spawnSync(process.execPath, ["--require", preload, WRAPPER, "pr", "view", "1"], {
        env: withoutGhCredentials({ ...process.env, PATH: `${dir}:/bin` }),
        stdio: "ignore",
        timeout: 20_000,
      });
      assert.equal(r.signal, null, "o wrapper morreu sem repassar o sinal");
      assert.equal(r.status, 0);
      assert.ok(existsSync(mark));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("SIGTERM no wrapper encerra o gh", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gh-16513-term-"));
    try {
      const mark = join(dir, "terminado");
      writeFakeGh(dir, `#!/bin/sh\ntrap 'echo x > ${mark}; exit 0' TERM\necho pronto\n${WAIT_10S}`);
      const child = spawn(process.execPath, [WRAPPER, "pr", "view", "1"], {
        env: withoutGhCredentials({ ...process.env, PATH: `${dir}:/bin` }),
        stdio: ["ignore", "pipe", "ignore"],
      });
      await new Promise((done) => child.stdout.once("data", done));
      child.kill("SIGTERM");
      await new Promise((done) => child.once("exit", done));
      for (let i = 0; i < 50 && !existsSync(mark); i++) await new Promise((done) => setTimeout(done, 100));
      assert.ok(existsSync(mark));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("#16513: o wrapper não entra em laço com um shim anterior no PATH", { skip: SKIP_WIN32 }, () => {
  const deps = { exists: () => true, realpath: (p: string) => (p === "/w/gh" ? "/repo/gh-wrapper.mjs" : p) };

  it("invocado pelo PATH, só procura depois da própria entrada", () => {
    const real = findRealGh("/shim:/w:/usr/bin", "/repo/gh-wrapper.mjs", { ...deps, invokedPath: "/w/gh" });
    assert.equal(real, "/usr/bin/gh");
    assert.equal(findRealGh("/shim:/w", "/repo/gh-wrapper.mjs", { ...deps, invokedPath: "/w/gh" }), null);
  });

  it("invocado fora do PATH, procura no PATH inteiro", () => {
    const real = findRealGh("/shim:/w:/usr/bin", "/repo/gh-wrapper.mjs", {
      ...deps,
      invokedPath: "/repo/gh-wrapper.mjs",
    });
    assert.equal(real, "/shim/gh");
  });

  it("ponta a ponta: shim -> wrapper (symlink) -> gh real", () => {
    const dir = mkdtempSync(join(tmpdir(), "gh-16513-loop-"));
    try {
      for (const d of ["shim", "wrap", "real"]) mkdirSync(join(dir, d));
      // imita codex-lane/bin/gh: repassa pro próximo `gh`. O contador corta o
      // laço na 3ª volta se a regressão voltar.
      writeFileSync(
        join(dir, "shim", "gh"),
        `#!/bin/sh\nN=\${N:-0}\n[ "$N" -ge 3 ] && exit 9\nexport N=$((N+1))\nexec ${join(dir, "wrap", "gh")} "$@"\n`,
      );
      chmodSync(join(dir, "shim", "gh"), 0o755);
      symlinkSync(WRAPPER, join(dir, "wrap", "gh"));
      writeFakeGh(join(dir, "real"), `#!/bin/sh\necho "real $*"\nexit 4\n`);
      const PATH = [join(dir, "shim"), join(dir, "wrap"), join(dir, "real"), dirname(process.execPath)].join(delimiter);
      const r = spawnSync(join(dir, "shim", "gh"), ["pr", "view", "1"], {
        env: withoutGhCredentials({ ...process.env, PATH }),
        encoding: "utf8",
        timeout: 20_000,
      });
      assert.equal(r.status, 4, r.stderr);
      assert.equal(r.stdout.trim(), "real pr view 1");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("#16513: gh do serviço do Hermes resolve para o wrapper", () => {
  const shown = (path: string) => () => `LoadState=loaded\nEnvironment="PATH=${path}" HERMES_HOME=/h\nActiveEnterTimestamp=\n`;

  it("lê o PATH do `systemctl show`", () => {
    assert.equal(parseServicePath('Environment="PATH=/a:/b" X=1'), "/a:/b");
    assert.equal(parseServicePath("Environment=X=1 PATH=/a:/b"), "/a:/b");
    assert.equal(parseServicePath("Environment="), null);
  });

  const realpath = (p: string) => (p === "/w/gh" ? join("/repo", "hermes/scripts/gh-wrapper.mjs") : p);
  const base = {
    realpath,
    resolveGh: (p: string) => `${p.split(":")[0]}/gh`,
    exists: () => true,
    hermesExpected: false,
  };

  it("ok, not-wrapper, sem serviço e não verificável", () => {
    assert.equal(checkHermesGhWrapper("/repo", { ...base, showService: shown("/w:/usr/bin") }).status, "ok");
    assert.equal(checkHermesGhWrapper("/repo", { ...base, showService: shown("/usr/bin:/w") }).status, "not-wrapper");
    const absent = () => "LoadState=not-found\n";
    assert.equal(checkHermesGhWrapper("/repo", { ...base, showService: absent }).status, "no-service");
    const boom = () => {
      throw new Error("x");
    };
    assert.equal(checkHermesGhWrapper("/repo", { ...base, showService: boom }).status, "cannot-verify");
  });

  it("no 300, unit ausente não vale como conferido", () => {
    const absent = () => "LoadState=not-found\n";
    const expected = { ...base, hermesExpected: true };
    assert.equal(checkHermesGhWrapper("/repo", { ...expected, showService: absent }).status, "cannot-verify");
    const onlyGateway = (s: string) => (s === "hermes-gateway.service" ? shown("/w:/usr/bin")() : absent());
    assert.equal(checkHermesGhWrapper("/repo", { ...base, showService: onlyGateway }).status, "cannot-verify");
  });

  it("wrapper ausente do checkout é not-wrapper", () => {
    const r = checkHermesGhWrapper("/repo", { ...base, exists: () => false, showService: shown("/w") });
    assert.equal(r.status, "not-wrapper");
  });

  it("drop-in mais novo que o processo, ou daemon-reload pendente: falta reiniciar", () => {
    const loaded = shown("/w")().replace("ActiveEnterTimestamp=\n", "");
    const at = (extra: string) => () => `${loaded}ActiveEnterTimestamp=@1000\nDropInPaths=/d/x.conf\n${extra}`;
    const run = (mtime: number, extra = "") =>
      checkHermesGhWrapper("/repo", { ...base, showService: at(extra), mtimeMs: () => mtime });
    assert.equal(run(900_000).status, "ok");
    const newer = run(2_000_000);
    assert.match(newer.status === "cannot-verify" ? newer.reason : "", /falta reiniciar/);
    assert.equal(run(900_000, "NeedDaemonReload=yes\n").status, "cannot-verify");
  });

  it("#16623: timestamp fora de @N não conta como serviço parado", () => {
    const base2 = shown("/w")().replace("ActiveEnterTimestamp=\n", "");
    for (const line of ["ActiveEnterTimestamp=Wed 2026-12-23 10:00:00 -03\n", ""]) {
      const r = checkHermesGhWrapper("/repo", { ...base, showService: () => base2 + line });
      assert.equal(r.status, "cannot-verify", line);
    }
  });

  it("#16623: unit (FragmentPath) mais nova que o processo pede reinício", () => {
    const loaded = shown("/w")().replace("ActiveEnterTimestamp=\n", "");
    const showService = () => `${loaded}ActiveEnterTimestamp=@1000\nFragmentPath=/u/x.service\nDropInPaths=\n`;
    const r = checkHermesGhWrapper("/repo", { ...base, showService, mtimeMs: () => 2_000_000 });
    assert.match(r.status === "cannot-verify" ? r.reason : "", /falta reiniciar/);
  });

  it("confere o gateway e o dashboard: basta um fora para alarmar", () => {
    const seen: string[] = [];
    const showService = (service: string) => {
      seen.push(service);
      return shown(service === "hermes-dashboard.service" ? "/usr/bin" : "/w:/usr/bin")();
    };
    const r = checkHermesGhWrapper("/repo", { ...base, showService });
    assert.deepEqual(seen, ["hermes-gateway.service", "hermes-dashboard.service"]);
    assert.equal(r.status === "not-wrapper" && r.service, "hermes-dashboard.service");
  });

  it("o drop-in põe o diretório do wrapper na frente do PATH", () => {
    const conf = readFileSync(join(ROOT, "hermes/systemd/gh-wrapper.conf"), "utf8");
    const path = /^Environment="PATH=([^"]*)"$/m.exec(conf)?.[1].split(SYSTEMD_SEP) ?? [];
    assert.match(path[0], /\/hermes\/bin$/);
    assert.ok(path.includes("/usr/bin"), "o resto do PATH da unit continua lá");
  });

  it("hermes/bin/gh é o wrapper", { skip: SKIP_WIN32 }, () => {
    assert.equal(realpathSync(join(ROOT, "hermes/bin/gh")), realpathSync(WRAPPER));
  });

  it("resolve no disco só arquivo executável", { skip: SKIP_WIN32 }, () => {
    const dir = mkdtempSync(join(tmpdir(), "gh-16513-res-"));
    try {
      for (const d of ["a", "b"]) mkdirSync(join(dir, d));
      writeFileSync(join(dir, "a", "gh"), "x", { mode: 0o644 });
      writeFileSync(join(dir, "b", "gh"), "x", { mode: 0o755 });
      assert.equal(resolveGhInPath(`${join(dir, "a")}:${join(dir, "b")}`), join(dir, "b", "gh"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("o wrapper versionado é executável e tem shebang", { skip: SKIP_WIN32 }, () => {
    assert.ok(readFileSync(WRAPPER, "utf8").startsWith("#!/usr/bin/env node"));
    const listed = spawnSync("git", ["ls-files", "-s", "hermes/scripts/gh-wrapper.mjs"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    assert.match(listed.stdout, /^100755/);
  });

  it("alarma, fecha quando volta e não fecha sem conferir", async () => {
    const notified: unknown[] = [];
    const closed: (string | null)[] = [];
    const deps = {
      repoRootAbs: "/repo",
      notify: async (f: unknown) => {
        notified.push(f);
        return { issue: { action: "created", issueNumber: 1 } } as never;
      },
      closeSuperseded: (_c: string, f: string | null) => {
        closed.push(f);
        return { listed: true, closed: [], failed: [] };
      },
    };
    const bad = { status: "not-wrapper" as const, service: "hermes-gateway.service", resolved: "/usr/bin/gh" };
    assert.equal(await hermesGhWrapperAlarm(false, { ...deps, check: () => bad }), 0);
    assert.equal(notified.length, 1);
    const body = buildHermesGhWrapperAlarm(bad, "/repo").body;
    assert.match(body, /gh-wrapper\.conf/);
    assert.doesNotMatch(body, /\.local\/bin/);
    assert.equal(await hermesGhWrapperAlarm(true, { ...deps, check: () => bad }), 0);
    assert.equal(notified.length, 1, "dry-run não notifica");
    closed.length = 0;
    const ok = () => ({ status: "ok" as const, services: ["hermes-gateway.service"] });
    assert.equal(await hermesGhWrapperAlarm(false, { ...deps, check: ok }), 0);
    assert.deepEqual(closed, [null]);
    closed.length = 0;
    const unknown = () => ({ status: "cannot-verify" as const, reason: "x" });
    assert.equal(await hermesGhWrapperAlarm(false, { ...deps, check: unknown }), 1);
    assert.deepEqual(closed, []);
  });
});
