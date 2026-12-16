import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { findProtectedPathWrite, codeWritesProtectedPath } from "../scripts/lib/protected-path-bash-write.mjs";

// #15781 — escrita indireta por processo filho (`subprocess.*`, `os.system`,
// `child_process.exec*/spawn*`) com cp/mv num script fora do projeto que
// recebe o caminho protegido como argumento.

const CWD = "/home/u/diaria-studio/.claude/worktrees/agent-x";
const AGENT = ".claude/agents/writer.md";
const find = (cmd: string, opts: Record<string, unknown> = {}) => findProtectedPathWrite(cmd, { cwd: CWD, ...opts });
const blocks = (cmd: string, opts: Record<string, unknown> = {}) => assert.notEqual(find(cmd, opts), null, `devia bloquear: ${cmd}`);
const passes = (cmd: string, opts: Record<string, unknown> = {}) =>
  assert.equal(find(cmd, opts), null, `devia passar: ${cmd}`);

const files: Record<string, string> = {
  "/tmp/py-run.py": `import subprocess, sys\nsubprocess.run(['cp', 'x', sys.argv[1]])\n`,
  "/tmp/py-check-call.py": `import subprocess, sys\nsubprocess.check_call("mv x " + sys.argv[1], shell=True)\n`,
  "/tmp/py-system.py": `import os, sys\nos.system('cp x ' + sys.argv[1])\n`,
  "/tmp/py-popen.py": `import os, sys\nos.popen("tee " + sys.argv[1])\n`,
  "/tmp/py-leitura.py": `import subprocess, sys\nprint(subprocess.run(['cat', sys.argv[1]], capture_output=True).stdout)\n`,
  "/tmp/n-exec.mjs": `import { execSync } from "node:child_process";\nexecSync("cp x " + process.argv[2]);\n`,
  "/tmp/n-spawn.mjs": `import cp from "node:child_process";\ncp.spawnSync("mv", ["x", process.argv[2]]);\n`,
  "/tmp/n-execfile.cjs": `const { execFileSync } = require("child_process");\nexecFileSync("cp", ["x", process.argv[2]]);\n`,
  "/tmp/n-leitura.mjs": `import { execSync } from "node:child_process";\nconsole.log(execSync("cat " + process.argv[2]).toString());\n`,
};
const readFile = (p: string) => files[p] ?? null;

describe("escrita indireta por processo filho em script fora do projeto (#15781)", () => {
  it("Python: subprocess.run com lista cp", () => blocks(`python3 /tmp/py-run.py ${AGENT}`, { readFile }));
  it("Python: subprocess.check_call com mv em string", () => blocks(`python3 /tmp/py-check-call.py ${AGENT}`, { readFile }));
  it("Python: os.system com cp", () => blocks(`python3 /tmp/py-system.py ${AGENT}`, { readFile }));
  it("Python: os.popen com tee", () => blocks(`python3 /tmp/py-popen.py ${AGENT}`, { readFile }));
  it("Node: execSync com cp", () => blocks(`node /tmp/n-exec.mjs x ${AGENT}`, { readFile }));
  it("Node: spawnSync com mv", () => blocks(`node /tmp/n-spawn.mjs x ${AGENT}`, { readFile }));
  it("Node: execFileSync com cp", () => blocks(`node /tmp/n-execfile.cjs x ${AGENT}`, { readFile }));
  it("subprocess/exec só de leitura (cat) segue livre", () => {
    passes(`python3 /tmp/py-leitura.py ${AGENT}`, { readFile });
    passes(`node /tmp/n-leitura.mjs x ${AGENT}`, { readFile });
  });
  it("codeWritesProtectedPath reconhece as formas no código inline", () => {
    assert.ok(codeWritesProtectedPath(`import os\nos.system("cp /tmp/x .claude/hooks/a.mjs")`));
    assert.ok(codeWritesProtectedPath(`subprocess.run(["mv", "/tmp/x", ".claude/hooks/a.mjs"])`));
    assert.ok(codeWritesProtectedPath(`require("child_process").execSync("cp /tmp/x .claude/skills/a/SKILL.md")`));
    assert.equal(codeWritesProtectedPath(`subprocess.run(["cat", ".claude/hooks/a.mjs"])`), false);
  });
});
