/**
 * #17730: `--dry-run=1` chegava ao rclone (que simula) com `DRY_RUN=0` no
 * script, e a rodada simulada carimbava sucesso. Roda os `.sh` reais com um
 * `rclone` falso e tudo dentro de uma pasta temporária; nunca toca o remote.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const SYSTEMD = join(import.meta.dirname, "..", "scripts", "systemd");

function run(script: string, args: string[], extraEnv: Record<string, string> = {}) {
  const sb = mkdtempSync(join(tmpdir(), "gdrive-dry-"));
  try {
    const local = join(sb, "GoogleDrive");
    mkdirSync(local);
    writeFileSync(join(local, ".diaria-bisync-sentinel"), "");
    // Pasta própria: sem ela o script de data/ usaria o disco real do `300`.
    const dataLocal = join(sb, "data-local");
    mkdirSync(dataLocal);
    writeFileSync(join(dataLocal, ".diaria-bisync-sentinel"), "");
    const stateDir = join(sb, "state");
    const log = join(sb, "rclone.log");
    const rclone = join(sb, "rclone");
    const envLog = join(sb, "rclone.env");
    writeFileSync(rclone, `#!/bin/sh\necho "$@" >> "${log}"\necho "\${RCLONE_DRY_RUN-ausente}" >> "${envLog}"\n`);
    chmodSync(rclone, 0o755);
    const r = spawnSync("/bin/sh", [join(SYSTEMD, script), ...args], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: sb,
        RCLONE_BIN: rclone,
        GDRIVE_MOUNT: sb,
        GDRIVE_LOCAL: local,
        GDRIVE_MOUNTPOINT_CMD: "true",
        GDRIVE_STATE_DIR: stateDir,
        GDRIVE_DATA_STATE_DIR: stateDir,
        GDRIVE_DATA_MOUNT: sb,
        GDRIVE_DATA_LOCAL: dataLocal,
        GDRIVE_DATA_MOUNTPOINT_CMD: "true",
        ...extraEnv,
      },
    });
    const rcloneArgs = existsSync(log) ? readFileSync(log, "utf8") : "";
    const rcloneEnv = existsSync(envLog) ? readFileSync(envLog, "utf8").trim().split("\n") : [];
    return { status: r.status, stderr: r.stderr, rclone: existsSync(log), state: existsSync(stateDir), rcloneEnv, rcloneArgs };
  } finally {
    rmSync(sb, { recursive: true, force: true });
  }
}

describe("#17730 gdrive-bisync: dry-run com valor é recusado", { skip: process.platform === "win32" }, () => {
  for (const script of ["gdrive-bisync.sh", "gdrive-data-bisync.sh"]) {
    for (const args of [["--dry-run=1"], ["--dry-run=false"], ["--resync", "--dry-run=true"], ["-vn"], ["-n=true"]]) {
      it(`${script} ${args.join(" ")}: exit 2, sem rclone e sem carimbo`, () => {
        const r = run(script, args);
        assert.equal(r.status, 2, r.stderr);
        assert.match(r.stderr, /#17730/);
        assert.equal(r.rclone, false);
        assert.equal(r.state, false);
      });
    }
  }

  it("valor de filtro que começa com `-` e tem n não é lido como grupo curto", () => {
    for (const script of ["gdrive-bisync.sh", "gdrive-data-bisync.sh"]) {
      const r = run(script, ["--filter", "- *.json"]);
      assert.notEqual(r.status, 2, `${script}: ${r.stderr}`);
      assert.doesNotMatch(r.stderr, /#17730/);
    }
    assert.equal(run("gdrive-bisync.sh", ["--filter", "- *.json"]).rclone, true);
  });

  it("--dry-run e -n sozinhos continuam chegando ao rclone", () => {
    for (const flag of ["--dry-run", "-n"]) {
      const r = run("gdrive-bisync.sh", [flag]);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.rclone, true);
    }
  });

  // #17747: o rclone lê a variável e simula; o script não pode carimbar sucesso.
  it("RCLONE_DRY_RUN ligado sem --dry-run: exit 2, sem rclone e sem carimbo", () => {
    for (const script of ["gdrive-bisync.sh", "gdrive-data-bisync.sh"]) {
      for (const value of ["true", "1", "TRUE", "sim"]) {
        const r = run(script, [], { RCLONE_DRY_RUN: value });
        assert.equal(r.status, 2, `${script} ${value}: ${r.stderr}`);
        assert.match(r.stderr, /RCLONE_DRY_RUN/);
        assert.equal(r.rclone, false);
        assert.equal(r.state, false);
      }
    }
  });

  it("RCLONE_DRY_RUN desligado, ou junto de --dry-run, segue como antes", () => {
    for (const value of ["", "false", "0"]) {
      const r = run("gdrive-bisync.sh", [], { RCLONE_DRY_RUN: value });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.rclone, true);
    }
    const r = run("gdrive-bisync.sh", ["--dry-run"], { RCLONE_DRY_RUN: "true" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.rclone, true);
  });

  // O rclone real aborta com a variável definida e vazia.
  it("RCLONE_DRY_RUN vazio não chega ao rclone", () => {
    for (const script of ["gdrive-bisync.sh", "gdrive-data-bisync.sh"]) {
      for (const args of [[], ["--dry-run"]]) {
        const r = run(script, args, { RCLONE_DRY_RUN: "" });
        assert.equal(r.status, 0, `${script}: ${r.stderr}`);
        assert.ok(r.rcloneEnv.length > 0, `${script}: rclone não rodou`);
        assert.doesNotMatch(r.rcloneArgs, /\/mnt\/hd-sata/, `${script}: usou a pasta real`);
        assert.deepEqual([...new Set(r.rcloneEnv)], ["ausente"], script);
      }
    }
  });
});
