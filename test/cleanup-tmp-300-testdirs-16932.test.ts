/**
 * test/cleanup-tmp-300-testdirs-16932.test.ts (#16932) — sobras de teste em
 * /tmp: o que a limpeza pode apagar, e o TMPDIR próprio de cada execução.
 * Tudo num diretório sintético, nunca no /tmp real.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, lutimesSync, mkdirSync, readdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { collectStaleTestDirs, collectStaleTsxCache, collectTestPrefixes, pathsInUse, removeDirs } from "../scripts/cleanup-tmp-300.ts";
import { extractTmpPrefixes, matchTmpPrefix } from "../scripts/lib/tmp-cleanup.ts";
import { tempDir } from "./_helpers/temp-dir.ts";
import { linkNodeAsGh } from "./_helpers/fake-gh.ts";

const DAY = 24 * 60 * 60 * 1000;

function age(path: string, ms: number): void {
  if (lstatSync(path).isDirectory()) for (const n of readdirSync(path)) age(join(path, n), ms);
  const t = new Date(Date.now() - ms);
  lutimesSync(path, t, t);
}

describe("#16932 — prefixos de teste", () => {
  it("extrai literais de tmpdir() e tempDir(), e casa só com o sufixo de 6", () => {
    const src = 'mkdtempSync(join(tmpdir(), "fatia4-")); tempDir(`s5f-${x}`); join(tmpdir(), "claude-")';
    assert.deepEqual(extractTmpPrefixes(src), ["fatia4-", "s5f-"]);
    const p = new Set(["fatia4-"]);
    assert.equal(matchTmpPrefix("fatia4-Ab12cd", p), "fatia4-");
    assert.equal(matchTmpPrefix("fatia4-outra-coisa", p), null);
    assert.equal(matchTmpPrefix("outro-Ab12cd", p), null);
  });

  it("recusa nome fixo, sufixo só de dígitos e o genérico diaria-", () => {
    const src =
      'join(tmpdir(), "x-test-arquivo.json"); join(tmpdir(), `y-test-${n}`); join(tmpdir(), "diaria-"); tempDir("diaria-x-")';
    assert.deepEqual(extractTmpPrefixes(src), ["y-test-", "diaria-x-"]);
    assert.equal(matchTmpPrefix("y-test-261225", new Set(["y-test-"])), null);
    assert.equal(matchTmpPrefix("y-test-2612a5", new Set(["y-test-"])), "y-test-");
  });

  it("os prefixos da issue saem de test/", () => {
    const p = collectTestPrefixes(join(import.meta.dirname));
    for (const prefix of ["fatia3-cli-", "fatia4-", "nightly-chain-", "diaria-invariants-", "bruto-archive-", "yt-pin-15549-"]) {
      assert.ok(p.has(prefix), prefix);
    }
  });
});

describe("#17278 — palavra comum de 6 letras não é sufixo do mkdtemp", () => {
  it("exige dígito ou maiúscula no sufixo", () => {
    const p = new Set(["capa-", "cover-"]);
    assert.equal(matchTmpPrefix("capa-frames", p), null);
    assert.equal(matchTmpPrefix("cover-images", p), null);
    assert.equal(matchTmpPrefix("capa-aB3xYz", p), "capa-");
    assert.equal(matchTmpPrefix("capa-framE1", p), "capa-");
  });

  it("o log lista cada diretório removido", () => {
    const root = tempDir("cleanup-17278-");
    const dirs = [join(root, "um"), join(root, "dois")];
    for (const d of dirs) mkdirSync(d);
    const lines: string[] = [];
    assert.equal(removeDirs(dirs, (l) => lines.push(l)), 2);
    for (const [i, d] of dirs.entries()) {
      assert.equal(existsSync(d), false);
      assert.ok(lines[i].endsWith(d), lines[i]);
    }
  });
});

describe("#16932 — collectStaleTestDirs", () => {
  it("só leva o parado, com prefixo de teste, sem .git e sem uso", () => {
    const root = tempDir("cleanup-16932-");
    const make = (name: string, old = true): string => {
      const dir = join(root, name);
      mkdirSync(join(dir, "sub"), { recursive: true });
      writeFileSync(join(dir, "sub", "f"), "x");
      if (old) age(dir, 2 * DAY);
      return dir;
    };
    const stale = make("x-test-aaaaa1");
    make("x-test-bbbbb1", false);
    make("alheio-ccccc1");
    const busy = make("x-test-ddddd1");
    const repo = make("x-test-eeeee1");
    mkdirSync(join(repo, "sub", ".git"));
    age(repo, 2 * DAY);
    const run = make("diaria-test-run-fffff1");
    mkdirSync(join(run, "fixture", ".git"), { recursive: true });
    age(run, 2 * DAY);
    const freshInside = make("x-test-ggggg1");
    writeFileSync(join(freshInside, "sub", "f"), "novo");
    symlinkSync(stale, join(root, "x-test-hhhhh1"));

    const got = collectStaleTestDirs(root, new Set(["x-test-", "diaria-test-run-"]), [join(busy, "sub")]);
    assert.deepEqual(got.sort(), [run, stale].sort());
  });

  it("pathsInUse enxerga o cwd de um processo vivo", { skip: process.platform !== "linux" && "simula /proc com symlinks e alvos com / (só Linux)" }, () => {
    const root = tempDir("cleanup-16932-proc-");
    const proc = join(root, "proc");
    mkdirSync(join(proc, "123", "fd"), { recursive: true });
    symlinkSync(join(root, "d"), join(proc, "123", "cwd"));
    symlinkSync("/fora/daqui", join(proc, "123", "fd", "0"));
    assert.deepEqual(pathsInUse(root, proc), [join(root, "d")]);
  });

  it("cache do tsx: só arquivo com mais de 1 dia", () => {
    const dir = tempDir("cleanup-16932-tsx-");
    writeFileSync(join(dir, "velho"), "x");
    writeFileSync(join(dir, "novo"), "x");
    mkdirSync(join(dir, "subdir"));
    const t = new Date(Date.now() - 2 * DAY);
    utimesSync(join(dir, "velho"), t, t);
    utimesSync(join(dir, "subdir"), t, t);
    assert.deepEqual(collectStaleTsxCache(dir), [join(dir, "velho")]);
  });
});

describe("#16932 — execução de teste não deixa sobra", () => {
  it("test:file dá TMPDIR próprio ao teste e o apaga na saída", () => {
    const sandbox = tempDir("cleanup-16932-run-");
    const out = join(sandbox, "visto.txt");
    const probe = join(sandbox, "leak.test.ts");
    writeFileSync(
      probe,
      [
        'import { mkdtempSync, writeFileSync } from "node:fs";',
        'import { tmpdir } from "node:os";',
        'import { join } from "node:path";',
        `writeFileSync(${JSON.stringify(out)}, mkdtempSync(join(tmpdir(), "leak-")));`,
      ].join("\n"),
    );
    const { NODE_TEST_CONTEXT: _c, NODE_TEST_WORKER_ID: _w, ...env } = process.env;
    const r = spawnSync(process.execPath, ["--import", "tsx", "scripts/run-test-file.ts", probe], {
      cwd: join(import.meta.dirname, ".."),
      env: { ...env, TMPDIR: sandbox, TEMP: sandbox, TMP: sandbox },
      encoding: "utf8",
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const leaked = readFileSync(out, "utf8");
    assert.match(leaked, /diaria-test-run-.{6}[\\/]leak-/);
    assert.equal(existsSync(leaked), false);
  });

  it("gh falso é symlink do node, não cópia", { skip: process.platform === "win32" && "no Windows o gh falso não é symlink do node" }, () => {
    const gh = join(tempDir("cleanup-16932-gh-"), "gh");
    linkNodeAsGh(gh);
    assert.ok(lstatSync(gh).isSymbolicLink());
  });
});
