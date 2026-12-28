/**
 * test/gdrive-data-bisync-resync-sessions-17221.test.ts (#17221)
 *
 * `--resync` de data/ saía 7 quando um arquivo de `sessions/` mudava durante a
 * cópia. Roda o wrapper real com um `rclone` falso que grava na pasta local no
 * meio da "cópia" e imprime as linhas do rclone v1.75.2; nunca toca o remote
 * nem o data/ reais.
 *
 * Fonte das linhas:
 *   - listagem: `manual-resync-14788.resync.log` do `300` (23/12/2026, com as
 *     cores ANSI) e reprodução local em pastas temporárias (27/12/2026);
 *     código em rclone v1.75.2 cmd/bisync/{operations,listing,log}.go;
 *   - cópia: a mesma reprodução local ("source file is being updated") e o
 *     journal da unit diaria-gdrive-data-bisync ("corrupted on transfer",
 *     "lstat ... no such file or directory").
 * Nomes de sessão trocados por sintéticos.
 */
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DIR = join(import.meta.dirname, "..", "scripts", "systemd");

const sandboxes: string[] = [];
after(() => sandboxes.forEach((s) => rmSync(s, { recursive: true, force: true })));

const E = "\x1b";
const AT = "2026/12/23 15:34:02 ERROR : ";
const listing = (msg: string, file: string) =>
  `${AT}- ${E}[34m${E}[0m         ${E}[35m${msg}${E}[0m - ${E}[36m${file}${E}[0m`;
const modtime = (file: string) =>
  listing(
    "Modtime not equal in listing. Path1: 2026-12-23 15:26:24.129197859 +0000 UTC, Path2: 2026-12-23 15:27:50.648565079 +0000 UTC",
    file,
  );
const size = (file: string) => listing("Size not equal in listing. Path1: 312, Path2: 522", file);
const OOS = `${AT}${E}[31mBisync critical error: path1 and path2 are out of sync, run --resync to recover${E}[0m`;
const ABORTED = `${AT}${E}[31mBisync aborted. Must run --resync to recover.${E}[0m`;
const NOTICE = "2026/12/23 15:34:02 NOTICE: Failed to bisync: bisync aborted";
const outOfSync = (...lines: string[]) => [...lines, OOS, ABORTED, NOTICE];

const S = "sessions/overnight-300-aaaa.json";
const CLAIM = "sessions/.worktree-claims/0123abcd.json";

const UPDATED = "can't copy - source file is being updated (size changed from 6000003 to 6000006)";
const MD5 = `corrupted on transfer: md5 hashes differ src(Local file system at /x/data) "aa" vs dst(Google drive root 'diaria-studio-data') "bb"`;
const LSTAT = `failed to open source object: lstat /x/data/${CLAIM}: no such file or directory`;
const transfer = (line: string, critical: string) => [
  `${AT}${line}`,
  `${AT}Bisync critical error: ${critical}`,
  `${AT}Bisync aborted. Must run --resync to recover.`,
  "2026/12/23 15:34:02 NOTICE: Failed to bisync with 2 errors: last error was: bisync aborted",
];

interface Attempt {
  log: string[];
  exit: number;
}

function sandbox() {
  const sb = mkdtempSync(join(tmpdir(), "bisync-sessions-17221-"));
  sandboxes.push(sb);
  const local = join(sb, "data");
  mkdirSync(join(local, "sessions"), { recursive: true });
  writeFileSync(join(local, ".diaria-bisync-sentinel"), "");
  writeFileSync(join(local, S), "v0\n");
  return { sb, local };
}

/** A N-ésima chamada usa `attempts[N]` (a última se repete). Toda chamada que
 * falha grava na sessão local, como uma sessão ativa durante a cópia. */
function run(attempts: Attempt[], opts: { args?: string[]; script?: string; env?: Record<string, string>; box?: ReturnType<typeof sandbox> } = {}) {
  const { sb, local } = opts.box ?? sandbox();
  const count = join(sb, "count");
  const calls = join(sb, "calls");
  writeFileSync(count, "0");
  writeFileSync(calls, "");
  attempts.forEach((a, i) => writeFileSync(join(sb, `attempt-${i}`), a.log.join("\n") + "\n"));
  const rclone = join(sb, "rclone");
  writeFileSync(
    rclone,
    [
      "#!/bin/sh",
      `echo "$*" >> '${calls}'`,
      `n=$(cat '${count}'); echo $((n+1)) > '${count}'`,
      `[ "$n" -ge ${attempts.length} ] && n=${attempts.length - 1}`,
      `cat '${sb}'/attempt-$n`,
      `case $n in`,
      ...attempts.map((a, i) =>
        a.exit === 0 ? `  ${i}) exit 0 ;;` : `  ${i}) echo "mudou na tentativa ${i}" >> '${join(local, S)}'; exit ${a.exit} ;;`,
      ),
      "esac",
      "",
    ].join("\n"),
  );
  chmodSync(rclone, 0o755);
  const script = opts.script ?? "gdrive-data-bisync.sh";
  const r = spawnSync("/bin/sh", [join(DIR, script), ...(opts.args ?? ["--resync"])], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: sb,
      RCLONE_BIN: rclone,
      GDRIVE_DATA_MOUNT: sb,
      GDRIVE_DATA_LOCAL: local,
      GDRIVE_DATA_STATE_DIR: join(sb, "state"),
      GDRIVE_DATA_MOUNTPOINT_CMD: "true",
      GDRIVE_DATA_AUTH_RETRY_DELAY: "0",
      GDRIVE_DATA_RESYNC_WINDOW_CMD: "true",
      GDRIVE_DATA_RESYNC_QUIET_SECS: "0",
      ...(script === "gdrive-bisync.sh"
        ? { GDRIVE_MOUNT: sb, GDRIVE_LOCAL: local, GDRIVE_STATE_DIR: join(sb, "state"), GDRIVE_MOUNTPOINT_CMD: "true" }
        : {}),
      ...opts.env,
    },
  });
  return { status: r.status, stderr: r.stderr, sb, local, calls: readFileSync(calls, "utf8").split("\n").filter(Boolean) };
}

const OK: Attempt = { log: [], exit: 0 };
const fail = (log: string[]): Attempt => ({ log, exit: 7 });

describe("--resync de data/ com sessão gravando (#17221)", { skip: process.platform === "win32" ? "script POSIX-only" : false }, () => {
  it("arquivo de sessions/ muda durante a cópia → nova tentativa com newer, exit 0", () => {
    const r = run([fail(outOfSync(size(S), modtime(S), modtime(CLAIM))), OK]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.calls.length, 2);
    assert.doesNotMatch(r.calls[0], /--resync-mode/);
    assert.match(r.calls[1], / --resync --resync-mode newer$/);
    assert.equal(r.calls[1], `${r.calls[0]} --resync-mode newer`);
    assert.match(r.stderr, /nova tentativa 1\/3/);
  });

  it("--resync-mode explícito é mantido na nova tentativa, nas duas formas", () => {
    for (const args of [["--resync", "--resync-mode", "path2"], ["--resync", "--resync-mode=path2"], ["--resync-mode", "path2"]]) {
      const r = run([fail(outOfSync(size(S))), OK], { args });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.calls.length, 2, args.join(" "));
      assert.equal(r.calls[1], r.calls[0], args.join(" "));
      assert.doesNotMatch(r.calls[1], /--resync-mode[ =]newer/);
      assert.match(r.stderr, /com --resync-mode path2 /);
    }
  });

  it("os argumentos não se acumulam entre as novas tentativas", () => {
    const r = run([fail(outOfSync(size(S)))]);
    assert.equal(r.calls.length, 4);
    assert.equal(r.calls[1], `${r.calls[0]} --resync-mode newer`);
    assert.equal(r.calls[2], r.calls[1]);
    assert.equal(r.calls[3], r.calls[1]);
  });

  it("linha panic/Fatal error/CRITICAL derruba sem retentar", () => {
    for (const line of ["panic: runtime error", "Fatal error: unknown flag", "fatal error: out of memory", `2026/12/23 15:34:02 CRITICAL: falha`]) {
      const r = run([fail(outOfSync(size(S), line)), OK]);
      assert.equal(r.status, 7, line);
      assert.equal(r.calls.length, 1, line);
    }
  });

  it("arquivo presente só de um lado em sessions/ também retenta", () => {
    for (const msg of ["Path1 file not found in Path2", "Path2 file not found in Path1"]) {
      const r = run([fail(outOfSync(listing(msg, CLAIM))), OK]);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.calls.length, 2, msg);
    }
  });

  it("erro de cópia de arquivo de sessions/ que mudou ou sumiu retenta", () => {
    for (const [line, critical] of [
      [`${S}: Failed to copy: ${UPDATED}`, UPDATED],
      [`${S}: ${MD5}`, MD5],
      [`${CLAIM}: Failed to copy: ${LSTAT}`, LSTAT],
    ]) {
      const r = run([fail(transfer(line, critical)), OK]);
      assert.equal(r.status, 0, `${line}\n${r.stderr}`);
      assert.equal(r.calls.length, 2, line);
    }
  });

  it("teto de tentativas: sessions/ divergindo sempre sai 7", () => {
    const r = run([fail(outOfSync(size(S)))]);
    assert.equal(r.status, 7);
    assert.equal(r.calls.length, 4);
    assert.match(r.stderr, /se esgotaram/);
  });

  it("GDRIVE_DATA_SESSIONS_RETRY_MAX muda o teto; 0 desliga", () => {
    for (const [max, calls] of [["1", 2], ["0", 1]] as const) {
      const r = run([fail(outOfSync(size(S)))], { env: { GDRIVE_DATA_SESSIONS_RETRY_MAX: max } });
      assert.equal(r.status, 7);
      assert.equal(r.calls.length, calls, max);
    }
  });

  it("qualquer coisa fora de sessions/ falha na 1ª, como antes", () => {
    const cases: Record<string, string[]> = {
      "só fora": outOfSync(size("editions/x.md")),
      misturado: outOfSync(size(S), modtime("overnight/x/plan.json")),
      "nome parecido": outOfSync(size("sessions-antigas/a.json")),
      "sessions em subpasta": outOfSync(size("editions/sessions/a.json")),
      "nome com separador": outOfSync(size("a - sessions/b.json")),
      "erro de rede junto": outOfSync(size(S), `${AT}outra.json: Failed to copy: couldn't list directory: dial tcp`),
      "cópia fora de sessions": transfer(`diaria-subscribers/x.db: Failed to copy: ${UPDATED}`, UPDATED),
      "critical sem arquivo correspondente": transfer(`${S}: Failed to copy: ${UPDATED}`, MD5),
      "403 em sessions": transfer(`${S}: Failed to copy: Error 403: forbidden`, "Error 403: forbidden"),
      "formato desconhecido": outOfSync(`${AT}mensagem nova - ${S}`),
      "out of sync sem arquivo": outOfSync(),
      "sem a linha de aborto": [size(S), OOS],
      "sem a linha critical": [size(S), ABORTED],
      "log vazio": [],
    };
    for (const [name, log] of Object.entries(cases)) {
      const r = run([fail(log), OK]);
      assert.equal(r.status, 7, name);
      assert.equal(r.calls.length, 1, name);
    }
  });

  it("divergência fora de sessions/ na 2ª tentativa derruba o resync", () => {
    const r = run([fail(outOfSync(size(S))), fail(outOfSync(size("a.json"))), OK]);
    assert.equal(r.status, 7);
    assert.equal(r.calls.length, 2);
  });

  it("exit diferente de 7 não retenta", () => {
    const r = run([{ log: outOfSync(size(S)), exit: 1 }, OK]);
    assert.equal(r.status, 1);
    assert.equal(r.calls.length, 1);
  });

  it("rodada normal (timer) e --dry-run não retentam", () => {
    for (const args of [[], ["--resync", "--dry-run"]]) {
      const r = run([fail(outOfSync(size(S))), OK], { args });
      assert.equal(r.status, 7, args.join(" "));
      assert.equal(r.calls.length, 1, args.join(" "));
    }
  });

  it("o bisync do Drive inteiro, sem o wrapper de data/, não retenta", () => {
    const r = run([fail(outOfSync(size(S))), OK], { script: "gdrive-bisync.sh" });
    assert.equal(r.status, 7);
    assert.equal(r.calls.length, 1);
  });

  it("401 depois da nova tentativa: o retry de auth mantém o newer", () => {
    const auth = [`${AT}Bisync critical error: couldn't list directory: googleapi: Error 401: authError`, ABORTED];
    const r = run([fail(outOfSync(size(S))), fail(auth), OK]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.calls.length, 3);
    assert.match(r.calls[2], /--resync-mode newer$/);
  });

  it("401 primeiro e sessions/ depois: as duas novas tentativas rodam", () => {
    const auth = [`${AT}Bisync critical error: couldn't list directory: googleapi: Error 401: authError`, ABORTED];
    const r = run([fail(auth), fail(outOfSync(size(S))), OK]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.calls.length, 3);
    assert.equal(r.calls[1], r.calls[0]);
    assert.equal(r.calls[2], `${r.calls[0]} --resync-mode newer`);
  });

  it("filtro (#13688): o novo fica se a nova tentativa sai 0; o anterior volta se esgota", () => {
    for (const [attempts, keepsNew] of [
      [[fail(outOfSync(size(S))), OK], true],
      [[fail(outOfSync(size(S)))], false],
    ] as const) {
      const box = sandbox();
      const state = join(box.sb, "state");
      mkdirSync(state);
      writeFileSync(join(state, "filters.txt"), "- anterior\n");
      const r = run([...attempts], { box });
      const installed = readFileSync(join(state, "filters.txt"), "utf8");
      const versioned = readFileSync(join(DIR, "gdrive-data-bisync-filters.txt"), "utf8");
      assert.equal(installed, keepsNew ? versioned : "- anterior\n", r.stderr);
    }
  });
});
