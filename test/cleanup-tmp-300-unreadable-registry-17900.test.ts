/**
 * test/cleanup-tmp-300-unreadable-registry-17900.test.ts (#17900) — com o
 * registro de sessões ilegível, não sai pasta de sessão, `.output` nem pasta
 * `s/`; o resto da limpeza segue. O script roda com cwd num repositório
 * temporário (é dele que sai o registro) e só contra `--claude-dir`/`--tmp-root`
 * sintéticos.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, lutimesSync, mkdirSync, readdirSync, realpathSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { tempDir } from "./_helpers/temp-dir.ts";

const SCRIPT = resolve(import.meta.dirname, "..", "scripts", "cleanup-tmp-300.ts");
const linuxOnly = { skip: process.platform !== "linux" && "sem /proc o script não apaga nenhuma pasta s/ (só Linux)" };

function age(path: string): void {
  if (lstatSync(path).isDirectory()) for (const n of readdirSync(path)) age(join(path, n));
  const t = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
  lutimesSync(path, t, t);
}

function file(path: string, content = "x"): string {
  mkdirSync(resolve(path, ".."), { recursive: true });
  writeFileSync(path, content);
  return path;
}

function fixture() {
  const repo = realpathSync(tempDir("cleanup-17900-repo-"));
  const claudeDir = realpathSync(tempDir("cleanup-17900-claude-"));
  const tmpRoot = realpathSync(tempDir("cleanup-17900-tmp-"));
  const { GIT_DIR: _d, GIT_WORK_TREE: _w, ...env } = process.env;
  const init = spawnSync("git", ["init", "-q", repo], { env, encoding: "utf8" });
  assert.equal(init.status, 0, init.stderr);

  const sessionDir = join(claudeDir, "-proj", "dead-session");
  file(join(sessionDir, "f"));
  age(sessionDir);
  const shortDir = join(claudeDir, "s", "100000000001");
  file(join(shortDir, "f"));
  age(shortDir);
  // Pasta de sessão recente com um .output velho e grande (esparso).
  const output = file(join(claudeDir, "-proj", "young-session", "tasks", "t.output"));
  truncateSync(output, 60 * 1024 * 1024);
  lutimesSync(output, new Date(0), new Date(0));

  const testDir = join(tmpRoot, "diaria-test-run-abc123");
  file(join(testDir, "f"));
  age(testDir);
  const tsxFile = file(join(tmpRoot, `tsx-${process.getuid?.() ?? 1000}`, "cache"));
  age(tsxFile);

  const run = (nodeArgs: string[] = [], extra: string[] = []) => {
    const res = spawnSync(
      process.execPath,
      ["--import", import.meta.resolve("tsx"), ...nodeArgs, SCRIPT, "--claude-dir", claudeDir, "--tmp-root", tmpRoot, ...extra],
      { cwd: repo, env, encoding: "utf8", timeout: 120_000 },
    );
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.ok(res.stdout.includes(`tmpRoot=${tmpRoot} `), res.stdout);
    return res.stdout;
  };
  const broken = join(repo, "data", "sessions", "develop-300-broken.json");
  return { repo, broken, sessionDir, shortDir, output, testDir, tsxFile, run };
}

describe("#17900 — registro de sessões ilegível", linuxOnly, () => {
  it("controle: com o registro legível, tudo sai", () => {
    const f = fixture();
    f.run();
    for (const p of [f.sessionDir, f.shortDir, f.output, f.testDir, f.tsxFile]) assert.equal(existsSync(p), false, p);
  });

  it("arquivo ilegível: preserva o que depende de sessão, no ensaio e de verdade", () => {
    const f = fixture();
    file(f.broken, "{");
    const dry = f.run([], ["--dry-run"]);
    assert.match(dry, /preservando pastas de sessão.*develop-300-broken\.json/);
    for (const p of [f.sessionDir, f.shortDir, f.output]) assert.ok(!dry.includes(p), dry);
    assert.ok(dry.includes(`removeria diretório de teste ${f.testDir}`), dry);

    const out = f.run();
    assert.match(out, /preservando pastas de sessão.*develop-300-broken\.json/);
    for (const p of [f.sessionDir, f.shortDir, f.output]) assert.equal(existsSync(p), true, p);
    for (const p of [f.testDir, f.tsxFile]) assert.equal(existsSync(p), false, p);
  });

  it("arquivo que corrompe depois do plano: a reconferência preserva o que falta", () => {
    const f = fixture();
    mkdirSync(resolve(f.broken, ".."), { recursive: true });
    // Corrompe o registro logo depois da 1ª remoção (a pasta de sessão).
    const hook = file(
      join(f.repo, "corrupt.mjs"),
      `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const rm = fs.rmSync;
fs.rmSync = (path, opts) => {
  rm(path, opts);
  if (path === ${JSON.stringify(f.sessionDir)}) fs.writeFileSync(${JSON.stringify(f.broken)}, "{");
};
syncBuiltinESMExports();
`,
    );
    const out = f.run(["--import", pathToFileURL(hook).href]);
    assert.match(out, /preservando pastas de sessão/);
    assert.equal(existsSync(f.sessionDir), false, out);
    for (const p of [f.shortDir, f.output]) assert.equal(existsSync(p), true, out);
    assert.equal(existsSync(f.testDir), false, out);
  });

  it("registro inteiro inalcançável (data/ quebrado) também preserva", () => {
    const f = fixture();
    symlinkSync(join(f.repo, "sumiu"), join(f.repo, "data"));
    const out = f.run();
    assert.match(out, /preservando pastas de sessão.*NÃO VERIFICÁVEL/);
    for (const p of [f.sessionDir, f.shortDir, f.output]) assert.equal(existsSync(p), true, p);
    assert.equal(existsSync(f.testDir), false, out);
  });
});
