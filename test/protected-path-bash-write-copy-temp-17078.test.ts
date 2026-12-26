// #17078: a isenção de "cópia só para pasta temporária" (#16608) deixava passar
// estes comandos e foi revertida. Os casos conferem o comando inteiro: o que
// escapava (expansão do shell, ambiente, argumento do processo filho) está fora
// do código analisado.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { findProtectedPathWrite } from "../scripts/lib/protected-path-bash-write.mjs";

const CWD = "/home/u/diaria-studio/.claude/worktrees/agent-x";
const HOOK = ".claude/hooks/lib/x.mjs";
const OPTS = { cwd: CWD, projectDirs: [CWD], exists: () => false, readFile: () => null };

const HEAD = [
  "import { spawnSync } from 'node:child_process'",
  "import { copyFileSync, mkdtempSync } from 'node:fs'",
  "import { tmpdir } from 'node:os'",
  "import { join } from 'node:path'",
  "const dir = mkdtempSync(join(tmpdir(), 'x-'))",
];
const code = (...lines: string[]) => [...HEAD, ...lines].join("\n");
const COPY = code(`copyFileSync('${HOOK}', join(dir, 'x.mjs'))`);
const script = (body: string, delim = "'EOF'") => `cat > /tmp/r.mjs <<${delim}\n${body}\nEOF\n`;

const blocks = (command: string) =>
  assert.notEqual(findProtectedPathWrite(command, OPTS), null, `devia bloquear:\n${command}`);

describe("cópia de caminho protegido não tem isenção (#17078)", () => {
  for (const [nome, segment] of [
    ["variável", "$X"],
    ["$(...)", "$(printf %s ../..)"],
    ["crase", "`printf %s ../..`"],
  ]) {
    const expandido = code(`copyFileSync('${HOOK}', join(dir, '${segment}'))`);
    it(`expansão do shell (${nome}) em node -e com aspas duplas`, () => {
      blocks(`node -e "${expandido}"`);
    });
    it(`expansão do shell (${nome}) em heredoc sem aspas`, () => {
      blocks(`${script(expandido, "EOF")}node /tmp/r.mjs`);
    });
  }

  it("TMPDIR em pasta protegida, como prefixo do comando", () => {
    blocks(`${script(COPY)}TMPDIR=.claude/hooks node /tmp/r.mjs`);
  });

  it("TMPDIR em pasta protegida, por export", () => {
    blocks(`${script(COPY)}export TMPDIR=.claude/hooks && node /tmp/r.mjs`);
  });

  it("script copiado rodado com caminho protegido como argumento", () => {
    const run = code(
      "copyFileSync('scripts/y.mjs', join(dir, 'y.mjs'))",
      `spawnSync(process.execPath, [join(dir, 'y.mjs'), '${HOOK}'])`,
    );
    blocks(`${script(run)}node /tmp/r.mjs`);
  });
});
