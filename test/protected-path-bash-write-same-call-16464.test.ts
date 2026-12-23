// #16464: script criado e executado no MESMO comando Bash. No PreToolUse o
// arquivo ainda não existe; o conteúdo sai do próprio comando.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { findProtectedPathWrite } from "../scripts/lib/protected-path-bash-write.mjs";

const CWD = "/home/u/diaria-studio/.claude/worktrees/agent-x";
const SKILL = ".claude/skills/x/SKILL.md";
const opts: Record<string, unknown> = { cwd: CWD, projectDirs: [CWD], readFile: () => null, exists: () => false };
const find = (cmd: string) => findProtectedPathWrite(cmd, opts);
const blocks = (cmd: string) => assert.notEqual(find(cmd), null, `devia bloquear: ${cmd}`);
const passes = (cmd: string) => assert.equal(find(cmd), null, `devia passar: ${cmd}`);

const HELPER = [
  "def sub(path, old, new):",
  "    s = open(path, encoding='utf-8', newline='').read()",
  "    open(path, 'w', encoding='utf-8', newline='').write(s.replace(old, new, 1))",
].join("\n");
const LITERAL = `${HELPER}\nsub('${SKILL}', 'a', 'b')`;
const VARIABLE = `${HELPER}\nP = '${SKILL}'\nsub(P, 'a', 'b')`;

const run = (body: string, file: string, exec: string) => `cat > ${file} <<'EOF'\n${body}\nEOF\n${exec}`;

describe("escrita por script criado no mesmo comando (#16464)", () => {
  for (const [nome, body] of [["literal passado à função", LITERAL], ["caminho em variável", VARIABLE]]) {
    it(`${nome}: bloqueia`, () => {
      blocks(run(body, "/tmp/fix.py", "python3 /tmp/fix.py"));
      blocks(run(body, "~/.cache/fix.py", "python3 ~/.cache/fix.py"));
      blocks(`S=/tmp/s/scratchpad; ${run(body, "$S/fix.py", "python3 $S/fix.py")}`);
      blocks(`cd /tmp && ${run(body, "fix.py", "timeout 60 python3 fix.py")}`);
      blocks(`cat > /tmp/fix.py <<'EOF' && python3 /tmp/fix.py\n${body}\nEOF`);
      blocks(`tee /tmp/fix.py > /dev/null <<'EOF'\n${body}\nEOF\npython3 /tmp/fix.py`);
      blocks(run(body, "/tmp/fix.py", "python3 < /tmp/fix.py"));
      blocks(run(body, "/tmp/fix.py", "cat /tmp/fix.py | python3"));
    });
  }

  it("Node: writeFileSync com o caminho em variável", () => {
    const body = `import { writeFileSync } from "node:fs";\nconst P = "${SKILL}";\nconst w = (p) => writeFileSync(p, "x");\nw(P);`;
    blocks(run(body, "/tmp/fix.mjs", "node /tmp/fix.mjs"));
  });

  it("helper carregado por exec, criado no mesmo comando", () => {
    blocks(run(HELPER, "/tmp/helper.py", `python3 -c "exec(open('/tmp/helper.py').read()); sub('${SKILL}','a','b')"`));
  });

  it("shell script criado no mesmo comando", () => {
    blocks(run(`sed -i s/a/b/ ${SKILL}`, "/tmp/fix.sh", "bash /tmp/fix.sh"));
    blocks(run(`sed -i s/a/b/ ${SKILL}`, "/tmp/fix.sh", "/tmp/fix.sh"));
  });

  it("só lê .claude/ e grava em outro lugar: passa", () => {
    const read = `s = open('${SKILL}').read()`;
    passes(run(`${read}\nopen('/tmp/out.txt', 'w').write(s)`, "/tmp/r.py", "python3 /tmp/r.py"));
    passes(run(`${read}\nOUT = '/tmp/out.txt'\nopen(OUT, 'w').write(s)`, "/tmp/r.py", "python3 /tmp/r.py"));
    passes(run(`${read}\nfrom pathlib import Path\nPath('/tmp/o').write_text(s)`, "/tmp/r.py", "python3 /tmp/r.py"));
    passes(run(`${read}\nprint(len(s))`, "/tmp/r.py", "python3 /tmp/r.py"));
    passes(run(`const s = readFileSync("${SKILL}");\nwriteFileSync("/tmp/out.txt", s);`, "/tmp/r.mjs", "node /tmp/r.mjs"));
    passes(run(`grep -c a ${SKILL} > /tmp/n.txt`, "/tmp/r.sh", "bash /tmp/r.sh"));
  });

  it("fixture em diretório temporário criado pelo script: passa", () => {
    const body = [
      'const dir = mkdtempSync(join(tmpdir(), "x-"));',
      'mkdirSync(join(dir, "a"), { recursive: true });',
      `writeFileSync(join(dir, "a", "f"), "${SKILL}");`,
      "rmSync(dir, { recursive: true });",
    ].join("\n");
    passes(run(body, "/tmp/r.mjs", "node /tmp/r.mjs"));
    blocks(run(`${body}\nwriteFileSync(join(dir, "..", "f"), "x");`, "/tmp/r.mjs", "node /tmp/r.mjs"));
    blocks(run(`${body}\nwriteFileSync(join(root, "${SKILL}"), "x");`, "/tmp/r.mjs", "node /tmp/r.mjs"));
  });

  it("destino que não dá para conferir bloqueia", () => {
    const read = `P = '${SKILL}'`;
    blocks(run(`${read}\nOUT = '/tmp/x'\nOUT = P\nopen(OUT, 'w').write('x')`, "/tmp/r.py", "python3 /tmp/r.py"));
    blocks(run(`${read}\npath = '/tmp/x'\ndef f(path):\n    open(path, 'w')\nf(P)`, "/tmp/r.py", "python3 /tmp/r.py"));
    blocks(run(`${read}\nimport os\nos.chdir('.claude')\nopen('skills/x', 'w')`, "/tmp/r.py", "python3 /tmp/r.py"));
  });

  it("`>` substitui o conteúdo gravado antes; `>>` acumula", () => {
    const harmless = "print('ok')";
    const write = (op: string, body: string) => `cat ${op} /tmp/fix.py <<'EOF'\n${body}\nEOF\n`;
    passes(`${write(">", LITERAL)}${write(">", harmless)}python3 /tmp/fix.py`);
    blocks(`${write(">", LITERAL)}${write(">>", harmless)}python3 /tmp/fix.py`);
    blocks(`${write(">", harmless)}${write(">", LITERAL)}python3 /tmp/fix.py`);
    passes(`tee /tmp/fix.py <<'EOF'\n${LITERAL}\nEOF\ntee /tmp/fix.py <<'EOF'\n${harmless}\nEOF\npython3 /tmp/fix.py`);
    // Mesmo arquivo gravado por dois jeitos de escrever o caminho.
    blocks(`cd /tmp && cat > fix.py <<'EOF'\n${harmless}\nEOF\ncat > /tmp/fix.py <<'EOF'\n${LITERAL}\nEOF\npython3 fix.py`);
  });

  it("source, `.` e node com --import/--test", () => {
    const sh = `sed -i s/a/b/ ${SKILL}`;
    blocks(run(sh, "/tmp/fix.sh", "source /tmp/fix.sh"));
    blocks(run(sh, "/tmp/fix.sh", ". /tmp/fix.sh"));
    const body = `const P = "${SKILL}";\nconst w = (p) => writeFileSync(p, "x");\nw(P);`;
    blocks(run(body, "/tmp/fix.ts", "node --import tsx /tmp/fix.ts"));
    blocks(run(body, "/tmp/fix.ts", "node --import=tsx --test /tmp/outro.ts /tmp/fix.ts"));
    blocks(run(body, "/tmp/pre.mjs", "node --import /tmp/pre.mjs /tmp/outro.mjs"));
    passes(run(body, "/tmp/dados.ts", "node --import tsx /tmp/outro.ts /tmp/dados.ts"));
  });

  // O hook tem prazo de 2 s: a análise precisa crescer linearmente.
  const timed = (cmd: string) => {
    const t = performance.now();
    const finding = find(cmd);
    return { finding, ms: performance.now() - t };
  };

  it("linha minificada cheia de `for` não estoura o tempo", () => {
    // O nome temporário obriga a levantar os nomes religados na linha.
    const line = `const P = "${SKILL}";const d=tmpdir();` + "for(var a=0;a<b;a++){c=a};".repeat(120) + "writeFileSync(c, a);";
    const { finding, ms } = timed(run(line, "/tmp/min.js", "node /tmp/min.js"));
    assert.notEqual(finding, null);
    assert.ok(ms < 1500, `${ms.toFixed(0)} ms`);
  });

  const pairs = (n: number) =>
    [`s = open('${SKILL}').read()`, ...Array.from({ length: n }, (_, i) => `p${i} = '/tmp/a'\nopen(p${i}, 'w')`)].join("\n");

  it("milhares de atribuições não crescem com o quadrado", () => {
    const { finding, ms } = timed(run(pairs(4000), "/tmp/many.py", "python3 /tmp/many.py"));
    assert.equal(finding, null);
    assert.ok(ms < 1500, `${ms.toFixed(0)} ms`);
  });

  it("espaços repetidos depois da atribuição não estouram o tempo", () => {
    const body = `s = open('${SKILL}').read()\np = '/tmp/a'${" ".repeat(6000)}z\nopen(p, 'w')`;
    const { finding, ms } = timed(run(body, "/tmp/sp.py", "python3 /tmp/sp.py"));
    assert.notEqual(finding, null);
    assert.ok(ms < 1500, `${ms.toFixed(0)} ms`);
  });

  it("espaços repetidos depois de `function` não estouram o tempo", () => {
    const body = `const P = "${SKILL}";const d = tmpdir();\nfunction${" ".repeat(60000)};writeFileSync(P, "x");`;
    const { finding, ms } = timed(run(body, "/tmp/fn.js", "node /tmp/fn.js"));
    assert.notEqual(finding, null);
    assert.ok(ms < 1500, `${ms.toFixed(0)} ms`);
  });

  it("acima do tamanho máximo bloqueia e diz o motivo", () => {
    const finding = find(run(pairs(9000), "/tmp/many.py", "python3 /tmp/many.py"));
    assert.match(String(finding?.kind), /grande demais/);
  });

  it("escrever o script sem rodá-lo, ou rodar outro arquivo, passa", () => {
    passes(`cat > /tmp/fix.py <<'EOF'\n${LITERAL}\nEOF`);
    passes(run(LITERAL, "/tmp/fix.py", "python3 /tmp/outro.py"));
  });
});
