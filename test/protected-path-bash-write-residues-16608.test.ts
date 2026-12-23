// #16608: resíduos da isenção de pasta temporária e do script criado no mesmo
// comando.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { codeWritesProtectedPath, findProtectedPathWrite } from "../scripts/lib/protected-path-bash-write.mjs";

const CWD = "/home/u/diaria-studio/.claude/worktrees/agent-x";
const SKILL = ".claude/skills/x/SKILL.md";
const opts: Record<string, unknown> = { cwd: CWD, projectDirs: [CWD], readFile: () => null, exists: () => false };
const find = (cmd: string) => findProtectedPathWrite(cmd, opts);
const blocks = (cmd: string) => assert.notEqual(find(cmd), null, `devia bloquear: ${cmd}`);
const passes = (cmd: string) => assert.equal(find(cmd), null, `devia passar: ${cmd}`);
const run = (body: string, file: string, exec: string) => `cat > ${file} <<'EOF'\n${body}\nEOF\n${exec}`;
const py = (body: string) => run(body, "/tmp/r.py", "python3 /tmp/r.py");
const node = (body: string) => run(body, "/tmp/r.mjs", "node /tmp/r.mjs");

const PY_HEAD = [`s = open('${SKILL}').read()`, "import os, tempfile", "d = tempfile.mkdtemp()"].join("\n");
const JS_HEAD = [`const s = readFileSync("${SKILL}");`, 'const d = mkdtempSync(join(tmpdir(), "x-"));'].join("\n");

describe("nome temporário religado deixa de ser temporário (#16608)", () => {
  const python: [string, string][] = [
    ["parâmetro depois de parênteses no default", "def f(a=int(), d='x'):\n    open(os.path.join(d, 'f'), 'w')"],
    ["lambda", "g = lambda d: open(os.path.join(d, 'f'), 'w')"],
    ["tupla", "d, e = s, 1\nopen(os.path.join(d, 'f'), 'w')"],
    ["tupla entre parênteses", "(d, e) = (s, 1)\nopen(os.path.join(d, 'f'), 'w')"],
    ["lista", "[d, e] = [s, 1]\nopen(os.path.join(d, 'f'), 'w')"],
    ["encadeada", "e = d = s\nopen(os.path.join(d, 'f'), 'w')"],
    ["composta", "d += s\nopen(os.path.join(d, 'f'), 'w')"],
    ["walrus", "print(d := s)\nopen(os.path.join(d, 'f'), 'w')"],
    ["anotada", "d: str = s\nopen(os.path.join(d, 'f'), 'w')"],
    ["as", "with contexto(s) as d:\n    open(os.path.join(d, 'f'), 'w')"],
  ];
  for (const [nome, body] of python) {
    it(`Python, ${nome}: bloqueia`, () => blocks(py(`${PY_HEAD}\n${body}`)));
  }

  const js: [string, string][] = [
    ["arrow com parênteses", 'const f = (d) => writeFileSync(join(d, "f"), s);\nf(s);'],
    ["desestruturação de array", '[d] = [s];\nwriteFileSync(join(d, "f"), s);'],
    ["desestruturação de objeto em várias linhas", '({\n  a: d,\n} = s);\nwriteFileSync(join(d, "f"), s);'],
    ["parâmetro de método", 'const o = { m(d) { writeFileSync(join(d, "f"), s); } };'],
    ["catch", 'try { x(); } catch (d) { writeFileSync(join(d, "f"), s); }'],
  ];
  for (const [nome, body] of js) {
    it(`Node, ${nome}: bloqueia`, () => blocks(node(`${JS_HEAD}\n${body}`)));
  }
});

describe("join de Python (#16608)", () => {
  it("argumento absoluto ou não comprovado bloqueia", () => {
    blocks(py(`${PY_HEAD}\nopen(os.path.join(d, '/etc/x'), 'w')`));
    blocks(py(`${PY_HEAD}\nopen(os.path.join(d, s), 'w')`));
    blocks(py(`${PY_HEAD}\nSUB = '/etc'\nopen(os.path.join(d, SUB, 'x'), 'w')`));
    blocks(py(`${PY_HEAD}\np = os.path.join(d, s)\nopen(p, 'w')`));
    blocks(py(`${PY_HEAD}\np = os.path.join(d, '/etc/x')\nopen(p, 'w')`));
    blocks(py(`${PY_HEAD}\nopen(os.path.join(d, f'{s}'), 'w')`));
  });

  it("literal ou nome relativo passa", () => {
    // A escrita é reconhecida: o que libera é o destino comprovado.
    assert.equal(codeWritesProtectedPath(`${PY_HEAD}\nopen(os.path.join(d, 'a', 'b.txt'), 'w')`), true);
    passes(py(`${PY_HEAD}\nopen(os.path.join(d, 'a', 'b.txt'), 'w')`));
    passes(py(`${PY_HEAD}\nSUB = 'a'\np = os.path.join(d, SUB, 'b.txt')  # fixture\nopen(p, 'w')`));
    passes(py(`${PY_HEAD}\nos.makedirs(os.path.join(d, 'a'))`));
  });
});

describe("script comum que grava em mkdtemp continua passando (#16608)", () => {
  it("Node", () => {
    passes(
      node(
        [
          JS_HEAD,
          "if (existsSync(d)) {",
          '  mkdirSync(join(d, "a"), { recursive: true });',
          "}",
          'for (const n of ["a", "b"]) {',
          "  console.log(n);",
          "}",
          'writeFileSync(join(d, "a", "f"), s, { encoding: "utf8" });',
          'spawnSync("ls", [], { cwd: d });',
          "rmSync(d, { recursive: true, force: true });",
        ].join("\n"),
      ),
    );
  });
});

describe("gravação condicional acumula (#16608)", () => {
  const bad = `open('${SKILL}', 'w')`;
  const ok = "print('ok')";
  const write = (body: string, prefix = "") => `${prefix}cat > /tmp/fix.py <<'EOF'\n${body}\nEOF\n`;
  const conditional: [string, string][] = [
    ["||", write(ok, "test -f /tmp/fix.py || ")],
    ["&& com quebra de linha", write(ok, "false &&\n")],
    ["if", `if false; then\n${write(ok)}fi\n`],
    ["for", `for x in; do\n${write(ok)}done\n`],
    ["grupo após ||", `true || {\n${write(ok)}}\n`],
  ];
  for (const [nome, second] of conditional) {
    it(`${nome}: o conteúdo anterior continua valendo`, () => blocks(`${write(bad)}${second}python3 /tmp/fix.py`));
  }
  it("incondicional substitui", () => passes(`${write(bad)}${write(ok)}python3 /tmp/fix.py`));
});

describe("escritas reconhecidas (#16608)", () => {
  const writes = (code: string) => assert.equal(codeWritesProtectedPath(`P = '${SKILL}'\n${code}`), true, code);

  it("um nível de parênteses no alvo", () => {
    writes("open(os.path.join(d, 'f'), 'w')");
    writes("open(os.path.join(d, 'f'), mode='a')");
    writes('fs.openSync(join(d, "f"), "w");');
  });

});

// Sem distinguir origem de destino numa cópia: toda cópia que cita caminho
// protegido segue negada.
describe("cópia com caminho protegido (#16608)", () => {
  const cases: [string, string][] = [
    ["destino protegido", 'copyFileSync(join(dir, "x"), ".claude/hooks/x.mjs");'],
    ["destino protegido em join", 'cpSync(src, join(root, ".claude", "hooks"), { recursive: true });'],
    ["destino vindo de env", 'copyFileSync(".claude/hooks/lib/x.mjs", process.env.DESTINO);'],
    ["destino vindo de argv", 'copyFileSync(".claude/hooks/lib/x.mjs", process.argv[2]);'],
    ["destino em template com variável", 'copyFileSync(".claude/hooks/lib/x.mjs", `${base}/x.mjs`);'],
    ["chdir e destino relativo", 'process.chdir(base);\ncopyFileSync(".claude/hooks/lib/x.mjs", "x.mjs");'],
  ];
  for (const [nome, code] of cases) {
    it(`${nome}: bloqueia`, () => assert.equal(codeWritesProtectedPath(code), true, code));
  }
});

// O padrão de `require(` montado só pesa para script de fora do projeto rodado
// de um cwd que alcança o `.claude/` de outro checkout.
describe("`require(` com outro `require(` dentro conta (#16608)", () => {
  const find16608 = (body: string) =>
    findProtectedPathWrite("node /tmp/r.cjs", { ...opts, cwd: "/home/u/diaria-studio/.claude/worktrees", readFile: () => body });
  it("aninhado ou sem fechar bloqueia", () => {
    for (const body of ["require(pick(require(name)));", "require(x + require(y)"]) assert.notEqual(find16608(body), null, body);
    assert.equal(find16608('const fs = require("node:fs");'), null);
  });
  it("muitos `require(` sem fechar não estouram o tempo", () => {
    const t = performance.now();
    find16608("require(x ".repeat(20000));
    const ms = performance.now() - t;
    assert.ok(ms < 1000, `${ms.toFixed(0)} ms`);
  });
});

// O hook tem prazo curto: o custo precisa crescer linearmente com o código.
describe("tempo com entrada grande (#16608)", () => {
  const timed = (code: string) => {
    const t = performance.now();
    codeWritesProtectedPath(code, "");
    return performance.now() - t;
  };
  for (const unit of ["open(", "open(a(", "open((a)", "openSync(", "openSync(a(", "File.open(", "fileinput "]) {
    it(`muitas repetições de \`${unit}\` sem fechar`, () => {
      const ms = timed(`P = '${SKILL}'\n${unit.repeat(20000)}`);
      assert.ok(ms < 1000, `${ms.toFixed(0)} ms`);
    });
  }

  for (const unit of ["(", "lambda ", "def f(", "a", "x = ", "'\\", "([a]=", "a, "]) {
    it(`levantamento de nomes religados com muito \`${unit}\``, () => {
      const body = `${JS_HEAD}\n${unit.repeat(Math.ceil(60000 / unit.length))}\nwriteFileSync(join(d, "f"), s);`;
      const t = performance.now();
      find(node(body));
      const ms = performance.now() - t;
      assert.ok(ms < 1500, `${ms.toFixed(0)} ms`);
    });
  }
});
