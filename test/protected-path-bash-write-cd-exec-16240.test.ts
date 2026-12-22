import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { findProtectedPathWrite } from "../scripts/lib/protected-path-bash-write.mjs";

// #16240 — `cd {worktree}/.claude && python3 -I - <<'EOF'` com a escrita num
// helper do scratchpad carregado por `exec(open(...))`: o código inline não
// tinha API de escrita e o helper nunca era lido.

const REPO = "/r";
const W = `${REPO}/.claude/worktrees/agent-a`;
const S = "/tmp/claude-1000/s/1/scratchpad";

const FILES: Record<string, string> = {
  [`${S}/helper.py`]: "def sub(f, a, b):\n    t = open(f).read()\n    open(f, 'w').write(t.replace(a, b))\n",
  [`${S}/leitor.py`]: "def show(f):\n    print(open(f).read())\n",
  [`${S}/wrapper.py`]: `exec(open("${S}/helper.py").read())\nsub("hooks/x.mjs", "a", "b")\n`,
};

const find = (cmd: string, cwd = W) =>
  findProtectedPathWrite(cmd, { cwd, projectDirs: [REPO], readFile: (p: string) => FILES[p] ?? null });
const blocks = (cmd: string, cwd?: string) => assert.notEqual(find(cmd, cwd), null, `devia bloquear: ${cmd}`);
const passes = (cmd: string, cwd?: string) => assert.equal(find(cmd, cwd), null, `devia passar: ${cmd}`);

const py = (code: string) => `python3 -I - <<'EOF'\n${code}\nEOF`;
const viaHelper = (target: string, load = `exec(open("${S}/helper.py").read())`) => py(`${load}\nsub("${target}", "a", "b")`);

describe("cd para .claude/ + escrita por caminho relativo (#16240)", () => {
  it("a forma da issue é negada", () => {
    blocks(`cd ${W}/.claude && ${viaHelper("hooks/lib/gh-target-repo.mjs")}`);
  });
  it("cwd da sessão já dentro de .claude/", () => {
    blocks(viaHelper("hooks/lib/x.mjs"), `${W}/.claude`);
    blocks(viaHelper("x.mjs"), `${W}/.claude/hooks/lib`);
  });
  it("escrita direta por caminho relativo", () => {
    blocks(`cd ${W}/.claude && ${py('open("hooks/lib/x.mjs", "w").write("x")')}`);
    blocks(`cd .claude && echo x > hooks/x.mjs`);
    blocks(`cd .claude && sed -i s/a/b/ skills/a/SKILL.md`);
  });
  it("alvo protegido literal com a escrita no helper, sem cd", () => {
    blocks(viaHelper(".claude/hooks/x.mjs"));
  });
  it("outras formas de executar o helper", () => {
    const h = `${S}/helper.py`;
    for (const load of [
      `exec(open('${h}', encoding='utf-8').read())`,
      `exec(compile(open("${h}").read(), "helper", "exec"))`,
      `exec(Path("${h}").read_text())`,
      `import runpy; runpy.run_path("${h}")`,
    ]) {
      blocks(`cd ${W}/.claude && ${viaHelper("hooks/x.mjs", load)}`);
      blocks(viaHelper(".claude/hooks/x.mjs", load));
    }
    blocks(`cd .claude && python3 -c "exec(open('${h}').read())"`);
    blocks(`python3 ${S}/wrapper.py`, `${W}/.claude`);
  });
  it("helper ilegível carregado de dentro de .claude/", () => {
    blocks(`cd .claude && ${viaHelper("hooks/x.mjs", `exec(open("${S}/sumiu.py").read())`)}`);
  });
});

describe("formas que seguem livres (#16240)", () => {
  it("leitura dentro de .claude/", () => {
    passes(`cd .claude && grep -rn foo hooks/`);
    passes(`cd ${W}/.claude && cat hooks/x.mjs | head -20`);
    passes(`cd .claude && ${py('print(open("hooks/x.mjs").read())')}`);
    passes(`cd .claude && ${py(`exec(open("${S}/leitor.py").read())\nshow("hooks/x.mjs")`)}`);
  });
  it("helper que grava, usado fora de .claude/ e sem citar caminho protegido", () => {
    passes(viaHelper("scripts/x.ts"));
    passes(`cd ${W} && ${viaHelper("docs/x.md")}`);
    passes(viaHelper("x.txt", `exec(open("${S}/sumiu.py").read())`));
  });
  it("rodar teste que importa hook", () => {
    passes(`cd ${W} && npx tsx --test test/block-gh-comment-secrets.test.ts`);
  });
});
