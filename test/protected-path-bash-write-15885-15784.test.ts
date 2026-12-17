import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, writeFileSync, rmSync, mkdirSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { findProtectedPathWrite } from "../scripts/lib/protected-path-bash-write.mjs";

const LITERAL = "const fs = require('fs');\nfs.writeFileSync('.claude/skills/a/SKILL.md', 'x');\n";
const find = (cmd: string, opts: Record<string, unknown>) => findProtectedPathWrite(cmd, opts);
const blocks = (cmd: string, opts: Record<string, unknown>) => assert.notEqual(find(cmd, opts), null, `devia bloquear: ${cmd}`);
const passes = (cmd: string, opts: Record<string, unknown>) => assert.equal(find(cmd, opts), null, `devia passar: ${cmd}`);

function initRepo(dir: string, files: string[]) {
  const r = spawnSync("git", ["-c", "init.defaultBranch=master", "-c", "index.version=2", "init", "-q"], { cwd: dir, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const a = spawnSync("git", ["add", "--", ...files], { cwd: dir, encoding: "utf8" });
  assert.equal(a.status, 0, a.stderr);
}

// #15885 — `indexHasPath` casava o FIM de outro caminho versionado.
describe("sufixo de outro caminho no índice não versiona o script (#15885)", () => {
  const base = mkdtempSync(join(tmpdir(), "guard-15885-"));
  const mk = (name: string, versioned: string[]) => {
    const proj = join(base, name);
    mkdirSync(join(proj, "scripts"), { recursive: true });
    writeFileSync(join(proj, "fix.cjs"), LITERAL);
    for (const v of versioned) writeFileSync(join(proj, v), "x\n");
    initRepo(proj, versioned);
    return proj;
  };
  const read = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : null);
  const opts = (proj: string) => ({ cwd: proj, projectDirs: [proj], readFile: read, exists: existsSync });
  after(() => rmSync(base, { recursive: true, force: true }));

  it("controle: índice só com scripts/gen.cjs bloqueia fix.cjs solto", () => {
    blocks("node fix.cjs", opts(mk("a", ["scripts/gen.cjs"])));
  });
  it("índice só com scripts/hotfix.cjs também bloqueia fix.cjs solto", () => {
    blocks("node fix.cjs", opts(mk("b", ["scripts/hotfix.cjs"])));
  });
  it("sufixo no mesmo diretório (scripts/a-fix.cjs x scripts/fix.cjs) bloqueia", () => {
    const proj = mk("c", ["scripts/a-fix.cjs"]);
    writeFileSync(join(proj, "scripts", "fix.cjs"), LITERAL);
    blocks("node scripts/fix.cjs", opts(proj));
  });
  it("fix.cjs versionado na raiz segue opaco", () => {
    passes("node fix.cjs", opts(mk("d", ["fix.cjs", "scripts/hotfix.cjs"])));
  });
});

// #15784 — comando de escrita chamado por caminho absoluto.
describe("escrita indireta com comando por caminho absoluto (#15784)", () => {
  const AGENT = ".claude/agents/writer.md";
  const CWD = "/home/u/diaria-studio/.claude/worktrees/agent-x";
  const run = (cmd: string, files: Record<string, string>) => find(cmd, { cwd: CWD, readFile: (p: string) => files[p] ?? null });
  for (const cmd of ["cp", "mv", "rm", "tee", "install"]) {
    it(`/usr/bin/${cmd} em lista Python`, () => {
      const f = { "/tmp/a.py": `import subprocess, sys\nsubprocess.run(['/usr/bin/${cmd}', 'x', sys.argv[1]])\n` };
      assert.notEqual(run(`python3 /tmp/a.py ${AGENT}`, f), null);
    });
    it(`/bin/${cmd} em string Node`, () => {
      const f = { "/tmp/b.mjs": `import { execSync } from "node:child_process";\nexecSync("/bin/${cmd} x " + process.argv[2]);\n` };
      assert.notEqual(run(`node /tmp/b.mjs x ${AGENT}`, f), null);
    });
  }
  it("caminho absoluto de comando de leitura segue livre", () => {
    const f = { "/tmp/c.py": "import subprocess, sys\nsubprocess.run(['/bin/cat', sys.argv[1]])\n" };
    assert.equal(run(`python3 /tmp/c.py ${AGENT}`, f), null);
  });
  it("nome que só termina em cp (/usr/bin/xcp) não conta", () => {
    const f = { "/tmp/d.py": "import subprocess, sys\nsubprocess.run(['/usr/bin/xcp', sys.argv[1]])\n" };
    assert.equal(run(`python3 /tmp/d.py ${AGENT}`, f), null);
  });
});
