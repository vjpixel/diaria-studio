/**
 * #17815 — `branch-cleanup.ts` não remove worktree que é cwd de processo vivo
 * e copia a `data/` própria para o checkout principal antes de remover.
 * Tudo num repo git temporário, com `gh` falso.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { fakeGhEnv, writeFakeGh } from "./_helpers/fake-gh.ts";

const CLI = resolve(import.meta.dirname, "..", "scripts/branch-cleanup.ts");
const base = realpathSync(mkdtempSync(join(tmpdir(), "branch-cleanup-17815-")));
after(() => rmSync(base, { recursive: true, force: true }));

describe("#17815 — branch-cleanup --push", { skip: process.platform !== "linux" && "usa /proc" }, () => {
  it("preserva o worktree ocupado e resgata data/ do removido no principal", async () => {
    const main = join(base, "main");
    const caller = join(base, "caller");
    const busy = join(base, "busy");
    const gone = join(base, "gone");
    mkdirSync(main);
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", main, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { encoding: "utf8" });
    git("init", "-q", "-b", "master");
    writeFileSync(join(main, ".gitignore"), "data/\n");
    git("add", ".gitignore");
    git("commit", "-q", "-m", "base");
    mkdirSync(join(main, "data"));
    git("worktree", "add", "-q", caller, "-b", "caller");
    git("worktree", "add", "-q", busy, "-b", "busy");
    git("worktree", "add", "-q", gone, "-b", "gone");
    mkdirSync(join(gone, "data"));
    writeFileSync(join(gone, "data", "nota.txt"), "só aqui\n");
    const sha = git("rev-parse", "HEAD").trim();

    const bin = join(base, "bin");
    mkdirSync(bin);
    const prs = ["busy", "gone"].map((b) => ({ headRefName: b, state: "MERGED", headRefOid: sha, isCrossRepository: false }));
    writeFakeGh(bin, `#!/usr/bin/env bash\necho '${JSON.stringify(prs)}'\n`);
    const env = fakeGhEnv(bin, { HOME: base });
    delete env.CLAUDE_CONFIG_DIR;

    const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: busy, stdio: "ignore" });
    try {
      await new Promise((ok) => holder.once("spawn", ok));
      const r = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), CLI, "--push"], {
        cwd: caller,
        env,
        encoding: "utf8",
      });
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.equal(existsSync(busy), true, r.stdout);
      assert.equal(existsSync(gone), false, r.stdout + r.stderr);
      const rescueRoot = join(main, "data", "worktree-rescue");
      const copies = readdirSync(rescueRoot, { recursive: true }).map(String);
      assert.ok(copies.some((p) => p.endsWith(join("files", "nota.txt"))), copies.join(", "));
      assert.equal(existsSync(join(caller, "data")), false);
    } finally {
      holder.kill("SIGKILL");
    }
  });
});
