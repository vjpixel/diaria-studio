/**
 * test/gdrive-data-bisync-resync-window-17221.test.ts (#17221)
 *
 * O `--resync` manual de data/ só começa sem rodada ativa e sem gravação
 * recente. Roda o wrapper real com `rclone` falso e pastas temporárias; nunca
 * toca o remote nem o data/ reais.
 */
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { evaluateResyncWindow, EXIT_BUSY, EXIT_CLEAR, EXIT_UNKNOWN } from "../scripts/resync-window-check.ts";

const REPO = join(import.meta.dirname, "..");
const DIR = join(REPO, "scripts", "systemd");

const sandboxes: string[] = [];
after(() => sandboxes.forEach((s) => rmSync(s, { recursive: true, force: true })));
function tmp() {
  const d = mkdtempSync(join(tmpdir(), "resync-window-17221-"));
  sandboxes.push(d);
  return d;
}

/** Repo falso só com o registro de sessões. */
function registry(records: Array<{ kind: string; sessionId: string; agoMin?: number }>) {
  const root = tmp();
  const dir = join(root, "data", "sessions");
  mkdirSync(dir, { recursive: true });
  for (const r of records) {
    const at = new Date(Date.now() - (r.agoMin ?? 1) * 60_000).toISOString();
    writeFileSync(
      join(dir, `${r.kind}-300-${r.sessionId}.json`),
      JSON.stringify({ kind: r.kind, machineTag: "300", sessionId: r.sessionId, startedAt: at, lastHeartbeat: at }),
    );
  }
  return { root, dir };
}

describe("evaluateResyncWindow (#17221)", () => {
  it("rodada ativa de cada kind segura, com quem é", () => {
    for (const kind of ["overnight", "develop", "continuo", "continuo-review"]) {
      const r = evaluateResyncWindow(registry([{ kind, sessionId: "aaaa" }]).root);
      assert.equal(r.code, EXIT_BUSY, kind);
      assert.match(r.lines.join("\n"), new RegExp(`rodada ativa: ${kind} aaaa`));
    }
  });

  it("interativa, sessão sem sinal recente e sessão ignorada não seguram, mas são citadas", () => {
    const { root } = registry([
      { kind: "interactive", sessionId: "iiii" },
      { kind: "overnight", sessionId: "morta", agoMin: 600 },
      { kind: "develop", sessionId: "minha" },
    ]);
    const r = evaluateResyncWindow(root, { ignoreSessions: ["minha"] });
    assert.equal(r.code, EXIT_CLEAR);
    const out = r.lines.join("\n");
    assert.match(out, /interativa aberta.*iiii/);
    assert.match(out, /sem sinal recente.*morta/);
    assert.match(out, /--ignore-session.*minha/);
  });

  it("registro ausente ou arquivo de rodada corrompido = não sei", () => {
    assert.equal(evaluateResyncWindow(tmp()).code, EXIT_UNKNOWN);
    const { root, dir } = registry([]);
    assert.equal(evaluateResyncWindow(root).code, EXIT_CLEAR);
    writeFileSync(join(dir, "overnight-300-bbbb.json"), "{ cortado");
    assert.equal(evaluateResyncWindow(root).code, EXIT_UNKNOWN);
  });
});

function box() {
  const sb = tmp();
  const local = join(sb, "data");
  mkdirSync(local);
  writeFileSync(join(local, ".diaria-bisync-sentinel"), "");
  const rclone = join(sb, "rclone");
  writeFileSync(rclone, `#!/bin/sh\necho "$*" >> '${join(sb, "calls")}'\nexit 0\n`);
  chmodSync(rclone, 0o755);
  return { sb, local, rclone };
}

/** Comando de janela falso: registra os args e sai com o exit da N-ésima chamada. */
function fakeWindow(sb: string, exits: number[]) {
  const p = join(sb, "window");
  writeFileSync(join(sb, "n"), "0");
  writeFileSync(
    p,
    [
      "#!/bin/sh",
      `echo "args=$*" >> '${join(sb, "window-calls")}'`,
      `n=$(cat '${join(sb, "n")}'); echo $((n+1)) > '${join(sb, "n")}'`,
      `case $n in`,
      ...exits.slice(0, -1).map((e, i) => `  ${i}) c=${e} ;;`),
      `  *) c=${exits[exits.length - 1]} ;;`,
      "esac",
      `[ "$c" -eq 0 ] || echo "rodada ativa: overnight aaaa"`,
      "exit $c",
      "",
    ].join("\n"),
  );
  chmodSync(p, 0o755);
  return p;
}

const lines = (p: string) => (existsSync(p) ? readFileSync(p, "utf8").split("\n").filter(Boolean) : []);

function run(b: ReturnType<typeof box>, args: string[], env: Record<string, string> = {}) {
  const r = spawnSync("/bin/sh", [join(DIR, "gdrive-data-bisync.sh"), ...args], {
    encoding: "utf8",
    timeout: 60_000,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: b.sb,
      RCLONE_BIN: b.rclone,
      GDRIVE_DATA_MOUNT: b.sb,
      GDRIVE_DATA_LOCAL: b.local,
      GDRIVE_DATA_STATE_DIR: join(b.sb, "state"),
      GDRIVE_DATA_MOUNTPOINT_CMD: "true",
      GDRIVE_DATA_RESYNC_QUIET_SECS: "0",
      GDRIVE_DATA_RESYNC_WINDOW_MAX_WAIT: "0",
      GDRIVE_DATA_RESYNC_WINDOW_POLL: "1",
      ...env,
    },
  });
  return { status: r.status, stderr: r.stderr, calls: lines(join(b.sb, "calls")), window: lines(join(b.sb, "window-calls")) };
}

const posix = { skip: process.platform === "win32" ? "script POSIX-only" : false };

describe("--resync manual espera janela sem rodada ativa (#17221)", posix, () => {
  const notStarted = (b: ReturnType<typeof box>, r: ReturnType<typeof run>, status: number) => {
    assert.equal(r.status, status, r.stderr);
    assert.equal(r.calls.length, 0);
    assert.match(r.stderr, /NAO comecou/);
    // nem filtro instalado nem carimbo: nada rodou
    assert.equal(existsSync(join(b.sb, "state", "filters.txt")), false);
    assert.equal(existsSync(join(b.sb, "state", "last-run.json")), false);
  };

  it("rodada ativa até o prazo → 76, sem rclone, dizendo quem segura", () => {
    const b = box();
    const r = run(b, ["--resync"], { GDRIVE_DATA_RESYNC_WINDOW_CMD: fakeWindow(b.sb, [10]) });
    notStarted(b, r, 76);
    assert.match(r.stderr, /rodada ativa: overnight aaaa/);
    assert.match(r.stderr, /espere a rodada encerrar/);
    assert.doesNotMatch(r.stderr, /espere a gravacao/);
  });

  it("rodada encerra dentro do prazo → espera e roda", () => {
    const b = box();
    const r = run(b, ["--resync"], {
      GDRIVE_DATA_RESYNC_WINDOW_CMD: fakeWindow(b.sb, [10, 0]),
      GDRIVE_DATA_RESYNC_WINDOW_MAX_WAIT: "30",
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.window.length, 2);
    assert.equal(r.calls.length, 1);
    assert.match(r.stderr, /esperando janela/);
  });

  it("registro ilegível → 77; com --allow-unreadable-registry segue, sem passar a flag ao rclone", () => {
    const b = box();
    notStarted(b, run(b, ["--resync"], { GDRIVE_DATA_RESYNC_WINDOW_CMD: fakeWindow(b.sb, [20]) }), 77);
    const r = run(b, ["--resync", "--allow-unreadable-registry", "--ignore-session=abc"], {
      GDRIVE_DATA_RESYNC_WINDOW_CMD: fakeWindow(b.sb, [20]),
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.calls.length, 1);
    assert.doesNotMatch(r.calls[0], /allow-unreadable|ignore-session/);
    assert.equal(r.window.at(-1), "args=--ignore-session=abc");
  });

  it("--allow-unreadable-registry não passa por cima de rodada ativa", () => {
    const b = box();
    notStarted(b, run(b, ["--resync", "--allow-unreadable-registry"], { GDRIVE_DATA_RESYNC_WINDOW_CMD: fakeWindow(b.sb, [10]) }), 76);
  });

  /** Janela livre que deixa um gravador rodando durante a pausa de 1 s. */
  function writeDuringPause(files: string[]) {
    const b = box();
    for (const f of files) mkdirSync(dirname(join(b.local, f)), { recursive: true });
    const window = join(b.sb, "window");
    const writes = files.map((f) => `echo x > '${join(b.local, f)}'`).join("; ");
    writeFileSync(window, `#!/bin/sh\n(sleep 0.3; ${writes}) >/dev/null 2>&1 &\n`);
    chmodSync(window, 0o755);
    return { b, r: run(b, ["--resync"], { GDRIVE_DATA_RESYNC_WINDOW_CMD: window, GDRIVE_DATA_RESYNC_QUIET_SECS: "1" }) };
  }

  it("arquivo que o filtro exclui gravado durante a pausa não segura", () => {
    const { r } = writeDuringPause(["x.stderr.log", "overnight/run.LOG", "a/b/run-log.jsonl", "continuo/c.log"]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.calls.length, 1);
  });

  it("arquivo que o bisync copia segura → 76, e a orientação fala da gravação", () => {
    // `editions/a.log` e `overnight/sub/a.log`: fora das regras ancoradas de log
    for (const file of ["novo.txt", "editions/a.log", "overnight/sub/a.log"]) {
      const { b, r } = writeDuringPause([file]);
      notStarted(b, r, 76);
      assert.ok(r.stderr.includes(`gravacao na pasta local (ex.: ${file})`), r.stderr);
      assert.match(r.stderr, /espere a gravacao nesse arquivo parar/);
      assert.doesNotMatch(r.stderr, /rodada encerrar/);
    }
  });

  it("rodada do timer e --dry-run não consultam a janela: mesma chamada do rclone", () => {
    for (const args of [[], ["--resync", "--dry-run"]]) {
      const b = box();
      const r = run(b, args, { GDRIVE_DATA_RESYNC_WINDOW_CMD: fakeWindow(b.sb, [10]) });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.window.length, 0, args.join(" "));
      assert.equal(r.calls.length, 1);
    }
  });

  it("o bisync do Drive inteiro não espera, mesmo com --resync", () => {
    const b = box();
    const r = spawnSync("/bin/sh", [join(DIR, "gdrive-bisync.sh"), "--resync"], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: b.sb,
        RCLONE_BIN: b.rclone,
        GDRIVE_MOUNT: b.sb,
        GDRIVE_LOCAL: b.local,
        GDRIVE_STATE_DIR: join(b.sb, "state"),
        GDRIVE_MOUNTPOINT_CMD: "true",
        GDRIVE_RESYNC_WINDOW_CMD: fakeWindow(b.sb, [10]),
      },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(lines(join(b.sb, "window-calls")).length, 0);
  });

  it("o CLI devolve o veredito como exit code", () => {
    const cli = (root: string) =>
      spawnSync(process.execPath, ["--import", "tsx", "scripts/resync-window-check.ts", "--root", root], {
        cwd: REPO,
        encoding: "utf8",
      });
    const r = cli(registry([]).root);
    assert.equal(r.status, EXIT_CLEAR, r.stderr);
    const busy = cli(registry([{ kind: "develop", sessionId: "d1" }]).root);
    assert.equal(busy.status, EXIT_BUSY, busy.stderr);
    assert.match(busy.stdout, /rodada ativa: develop d1/);
  });
});
