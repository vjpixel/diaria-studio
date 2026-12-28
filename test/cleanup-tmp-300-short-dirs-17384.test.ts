/**
 * test/cleanup-tmp-300-short-dirs-17384.test.ts (#17384) — pastas
 * `claude-{uid}/s/{número}`. Tudo em diretório sintético, nunca no /tmp real.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, lutimesSync, mkdirSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join, win32 } from "node:path";
import {
  describeShortDirPlan,
  hasPathAtOrUnder,
  listShortDirs,
  planShortDirs,
  readPathsInUse,
  removeDirs,
} from "../scripts/cleanup-tmp-300.ts";
import { shortSessionDirName } from "../scripts/lib/tmp-cleanup.ts";
import { tempDir } from "./_helpers/temp-dir.ts";

const DAY = 24 * 60 * 60 * 1000;

function age(path: string, ms: number = 3 * DAY): void {
  if (lstatSync(path).isDirectory()) for (const n of readdirSync(path)) age(join(path, n), ms);
  const t = new Date(Date.now() - ms);
  lutimesSync(path, t, t);
}

function make(claudeDir: string, name: string): string {
  const dir = join(claudeDir, "s", name);
  mkdirSync(join(dir, "scratchpad"), { recursive: true });
  writeFileSync(join(dir, "scratchpad", "f"), "x");
  age(dir);
  return dir;
}

const paths = (entries: readonly { path: string }[]): string[] => entries.map((e) => e.path).sort();

describe("#17384 — pastas s/{número}", () => {
  it("lista a parada e preserva recente, ativa, em uso e com .git", () => {
    const root = tempDir("cleanup-17384-");
    const stale = make(root, "100000000001");
    const young = make(root, "100000000002");
    writeFileSync(join(young, "scratchpad", "f"), "novo");
    const busy = make(root, "100000000003");
    const active = make(root, shortSessionDirName("sessao-viva"));
    const clone = make(root, "100000000004"); // .git pasta, fundo
    mkdirSync(join(clone, "scratchpad", "a", "b", "repo", ".git"), { recursive: true });
    age(clone);
    const worktree = make(root, "100000000005"); // .git arquivo
    writeFileSync(join(worktree, "scratchpad", ".git"), "gitdir: /x");
    age(worktree);

    const plan = planShortDirs(
      listShortDirs(root),
      new Set([shortSessionDirName("sessao-viva")]),
      [join(busy, "scratchpad")],
    );
    assert.deepEqual(paths(plan.remove), [stale]);
    assert.deepEqual(paths(plan.young), [young]);
    assert.deepEqual(paths(plan.inUse), [busy]);
    assert.deepEqual(paths(plan.active), [active]);
    assert.deepEqual(paths(plan.git), [clone, worktree].sort());
    const log = describeShortDirPlan(plan).join("\n");
    assert.match(log, /1 candidatas a remoção/);
    assert.ok(log.includes(`ligado a outro): ${join(clone, "scratchpad", "a", "b", "repo")}`), log);
  });

  it("sem verificação de processos, nada sai", () => {
    const root = tempDir("cleanup-17384-noproc-");
    const stale = make(root, "100000000001");
    assert.equal(readPathsInUse(root, join(root, "nao-existe")), null);
    mkdirSync(join(root, "proc-vazio", "123"), { recursive: true });
    assert.equal(readPathsInUse(root, join(root, "proc-vazio")), null);
    const plan = planShortDirs(listShortDirs(root), new Set(), null);
    assert.deepEqual(plan.remove, []);
    assert.deepEqual(paths(plan.unverified), [stale]);
  });

  it("ignora entrada não numérica, arquivo, symlink e o resto do claudeDir", () => {
    const root = tempDir("cleanup-17384-names-");
    const ok = make(root, "100000000001");
    make(root, "abc");
    make(root, "12-ab");
    writeFileSync(join(root, "s", "100000000009"), "arquivo");
    const outside = tempDir("cleanup-17384-fora-");
    symlinkSync(outside, join(root, "s", "100000000002"));
    mkdirSync(join(root, "bash-edit-diff", "123"), { recursive: true });
    assert.deepEqual(listShortDirs(root), [ok]);

    const linked = tempDir("cleanup-17384-slink-");
    symlinkSync(join(root, "s"), join(linked, "s"));
    assert.deepEqual(listShortDirs(linked), []);
  });

  it("não segue symlink ao medir a idade nem ao apagar", () => {
    const root = tempDir("cleanup-17384-link-");
    const data = tempDir("cleanup-17384-data-");
    writeFileSync(join(data, "precioso"), "x"); // recente e com .git: seguir o link preservaria
    mkdirSync(join(data, ".git"));
    const dir = make(root, "100000000001");
    symlinkSync(data, join(dir, "scratchpad", "data"));
    symlinkSync(join(data, "precioso"), join(dir, "scratchpad", "arquivo"));
    age(dir);

    const plan = planShortDirs(listShortDirs(root), new Set(), []);
    assert.deepEqual(paths(plan.remove), [dir]);
    assert.equal(removeDirs(plan.remove.map((e) => e.path), () => {}), 1);
    assert.equal(existsSync(dir), false);
    assert.equal(existsSync(join(data, "precioso")), true);
    assert.equal(existsSync(join(data, ".git")), true);
  });

  it("preserva pasta com processo vivo dentro (cwd real)", { skip: process.platform !== "linux" && "depende de /proc e do cwd de processo vivo (só Linux)" }, async () => {
    const root = realpathSync(tempDir("cleanup-17384-proc-"));
    const busy = make(root, "100000000001");
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { cwd: join(busy, "scratchpad") });
    await once(child, "spawn");
    try {
      const plan = planShortDirs(listShortDirs(root), new Set(), readPathsInUse(root));
      assert.deepEqual(plan.remove, []);
      assert.deepEqual(paths(plan.inUse), [busy]);
    } finally {
      child.kill();
      await once(child, "exit");
    }
  });

  it("#17522: o caminho em uso casa com o separador do Windows", () => {
    const dir = win32.join("C:\\tmp", "s", "1");
    assert.equal(hasPathAtOrUnder([win32.join(dir, "scratchpad")], dir, win32.sep), true);
    assert.equal(hasPathAtOrUnder([dir], dir, win32.sep), true);
    assert.equal(hasPathAtOrUnder([`${dir}2`], dir, win32.sep), false);
  });

  it("o nome da pasta deriva do session_id (sha256, 12 dígitos)", () => {
    // Par observado no harness 2.1.354.
    assert.equal(shortSessionDirName("e5253f7c-6cf6-4a87-8c91-d181a9e20df1"), "159663016232");
  });
});
