/**
 * #18108: `.git/index.lock` órfão fazia o pull do checkout principal falhar sem
 * dizer o que era. Git real, repositórios temporários, sem rede. O lock nunca é
 * apagado, nem em uso nem órfão.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn as spawnChild, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeIndexLock, findIndexLockOwners, indexLockNoteFromStderr, type ProcReader } from "../scripts/lib/git-index-lock.ts";
import { pullMaster } from "../scripts/pull-master.ts";
import { createRealTrainRunner } from "../scripts/lib/merge-train-live.ts";
import { syncCode, type SpawnFn } from "../scripts/lib/git-sync.ts";
import { gitEnv } from "../scripts/lib/git-env.ts";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: gitEnv() });
}

/** Par origin/clone com o origin um commit à frente e um lock no clone. */
function setup(ageMs: number): { base: string; local: string; lock: string } {
  const base = mkdtempSync(join(tmpdir(), "index-lock-18108-"));
  const origin = join(base, "origin");
  const local = join(base, "local");
  git(base, "init", "-q", "-b", "master", "origin");
  git(origin, "config", "user.email", "t@example.com");
  git(origin, "config", "user.name", "t");
  writeFileSync(join(origin, "a.txt"), "1\n");
  git(origin, "add", "-A");
  git(origin, "commit", "-q", "-m", "init");
  git(base, "clone", "-q", origin, "local");
  writeFileSync(join(origin, "a.txt"), "2\n");
  git(origin, "commit", "-q", "-am", "dois");
  const lock = join(local, ".git", "index.lock");
  writeFileSync(lock, "");
  const when = new Date(Date.now() - ageMs);
  utimesSync(lock, when, when);
  return { base, local, lock };
}

const HOUR = 3_600_000;
const linuxOnly = { skip: process.platform !== "linux" && "detecção de dono usa /proc" };

describe("index.lock no pull do checkout principal (#18108)", () => {
  it("lock órfão: a mensagem traz idade e o que fazer, e o lock fica", linuxOnly, () => {
    const { base, local, lock } = setup(2 * HOUR);
    try {
      const r = pullMaster(createRealTrainRunner(local));
      assert.equal(r.ok, false);
      assert.match(r.message, /index\.lock ÓRFÃO: .*index\.lock \(idade 2 h\), sem processo dono/);
      assert.match(r.message, /mv "/);
      assert.ok(existsSync(lock));
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("lock em uso: diz EM USO, não sugere mover, e o lock fica", linuxOnly, () => {
    const { base, local, lock } = setup(2 * HOUR);
    const fd = openSync(lock, "r+");
    try {
      const r = pullMaster(createRealTrainRunner(local));
      assert.equal(r.ok, false);
      assert.match(r.message, new RegExp(`index\\.lock EM USO: .*PID\\(s\\) .*\\b${process.pid}\\b`));
      assert.doesNotMatch(r.message, /mv "|ÓRFÃO/);
      assert.ok(existsSync(lock));
    } finally {
      closeSync(fd);
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("sync-code: o mesmo diagnóstico chega à mensagem e aos warnings", linuxOnly, () => {
    const { base, local, lock } = setup(2 * HOUR);
    try {
      const spawn: SpawnFn = (cmd, args) => {
        const r = spawnSync(cmd, args, { cwd: local, encoding: "utf8", env: gitEnv() });
        return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
      };
      const r = syncCode(spawn, { path: "teste", acquire: () => true, release: () => {} }, local);
      assert.match(r.message, /index\.lock ÓRFÃO/);
      assert.ok(r.warnings.some((w) => w.includes("#18108") && w.includes("ÓRFÃO")), r.warnings.join("\n"));
      assert.ok(existsSync(lock));
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("git ocioso no checkout sem o lock aberto: nem EM USO nem órfão, sem espera indefinida", linuxOnly, async () => {
    const { base, local, lock } = setup(2 * HOUR);
    const idle = spawnChild("git", ["cat-file", "--batch"], { cwd: local, stdio: ["pipe", "ignore", "ignore"], env: gitEnv() });
    try {
      await new Promise((ok) => idle.once("spawn", ok));
      await new Promise((ok) => setTimeout(ok, 200));
      const msg = describeIndexLock(lock)!;
      assert.match(msg, new RegExp(`PID ${idle.pid} \`git cat-file\``));
      assert.match(msg, /pode ou não ser o dono.*não adianta esperar.*mv "/);
      assert.doesNotMatch(msg, /EM USO|ÓRFÃO/);
      assert.ok(existsSync(lock));
    } finally {
      idle.kill();
      rmSync(base, { recursive: true, force: true });
    }
  });

  for (const denied of ["cwd", "fd"]) {
    it(`git de outro usuário (${denied} com EACCES): não deu para conferir, nunca órfão`, () => {
      const { base, lock } = setup(2 * HOUR);
      const eacces = () => {
        throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      };
      const proc: ProcReader = {
        readdir: (p) => (p === "/proc" ? ["4242"] : denied === "fd" ? eacces() : []),
        readlink: () => (denied === "cwd" ? eacces() : "/outro/lugar"),
        readFile: () => "git\n",
      };
      try {
        assert.equal(findIndexLockOwners(lock, proc, "linux"), null);
        const msg = describeIndexLock(lock, { findOwners: (p) => findIndexLockOwners(p, proc, "linux") })!;
        assert.match(msg, /não deu para conferir/);
        assert.doesNotMatch(msg, /ÓRFÃO/);
        // Processo ilegível que não é git não vira dúvida.
        const other: ProcReader = { ...proc, readFile: () => "sshd\n" };
        assert.deepEqual(findIndexLockOwners(lock, other, "linux"), { open: [], inCheckout: [] });
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    });
  }

  it("recente ou sem como conferir o dono: não afirma que é órfão", () => {
    const { base, lock } = setup(10_000);
    try {
      assert.match(describeIndexLock(lock, { findOwners: () => ({ open: [], inCheckout: [] }) })!, /recente.*Espere/);
      const unknown = describeIndexLock(lock, { findOwners: () => null })!;
      assert.match(unknown, /não deu para conferir/);
      assert.doesNotMatch(unknown, /ÓRFÃO/);
      assert.match(indexLockNoteFromStderr(`fatal: Unable to create '${lock}': File exists.`, { findOwners: () => ({ open: [42], inCheckout: [] }) })!, /EM USO.*PID\(s\) 42/);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("stderr sem lock, ou lock que já sumiu: sem nota", () => {
    assert.equal(indexLockNoteFromStderr("fatal: Not possible to fast-forward, aborting."), null);
    assert.equal(indexLockNoteFromStderr("error: Unable to create '/nao/existe/index.lock': File exists."), null);
  });
});
