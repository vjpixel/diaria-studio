// #16608: cópia de arquivo protegido (origem) para pasta temporária (destino).
// A isenção é uma lista do que pode; os casos adversariais abaixo têm de seguir
// bloqueados.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { codeWritesProtectedPath, findProtectedPathWrite } from "../scripts/lib/protected-path-bash-write.mjs";

const CWD = "/home/u/diaria-studio/.claude/worktrees/agent-x";
const HOOK = ".claude/hooks/lib/x.mjs";

const HEAD = [
  'import { test } from "node:test";',
  'import assert from "node:assert/strict";',
  'import { spawnSync } from "node:child_process";',
  'import { copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";',
  'import { tmpdir } from "node:os";',
  'import { dirname, join } from "node:path";',
  'import { fileURLToPath } from "node:url";',
  'const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");',
  'const dir = mkdtempSync(join(tmpdir(), "x-"));',
].join("\n");

const COPY = `copyFileSync(join(ROOT, "${HOOK}"), join(dir, "x.mjs"));`;
const code = (...lines: string[]) => [HEAD, ...lines].join("\n");
const passes = (c: string) => assert.equal(codeWritesProtectedPath(c), false, `devia passar:\n${c}`);
const blocks = (c: string) => assert.equal(codeWritesProtectedPath(c), true, `devia bloquear:\n${c}`);

describe("origem protegida com todos os destinos temporários passa (#16608)", () => {
  it("copyFileSync com várias cópias, subpasta, execução e limpeza", () => {
    passes(
      code(
        "/* teste que copia o hook */",
        'test("copia e roda", () => {',
        "  try {",
        `    mkdirSync(dirname(join(dir, "${HOOK}")), { recursive: true });`,
        `    copyFileSync(join(ROOT, "${HOOK}"), join(dir, "${HOOK}")); // origem só lida`,
        `    const hook = join(dir, "y.mjs");`,
        `    copyFileSync("${HOOK}", hook);`,
        '    const r = spawnSync(process.execPath, [hook, "check"], { encoding: "utf8" });',
        "    assert.equal(r.status, 0);",
        "  } finally {",
        "    rmSync(dir, { recursive: true, force: true });",
        "  }",
        "});",
      ),
    );
  });

  it("cpSync da árvore", () => {
    passes(code('cpSync(join(ROOT, ".claude", "hooks"), join(dir, "hooks"), { recursive: true });'));
  });

  it("script novo rodado pelo runner de teste", () => {
    const o = { cwd: CWD, projectDirs: [], exists: () => false, readFile: () => code(COPY) };
    assert.equal(findProtectedPathWrite("npx tsx --test test/novo.test.ts", o), null);
  });

  it("script criado no mesmo comando", () => {
    const o = { cwd: CWD, projectDirs: [CWD], exists: () => false, readFile: () => null };
    assert.equal(findProtectedPathWrite(`cat > /tmp/r.mjs <<'EOF'\n${code(COPY)}\nEOF\nnode /tmp/r.mjs`, o), null);
  });

  it("de um cwd protegido não há isenção", () => {
    assert.equal(codeWritesProtectedPath(code(COPY), "/home/u/diaria-studio/.claude/hooks"), true);
  });
});

describe("casos adversariais seguem bloqueados (#16608)", () => {
  const cases: [string, string[]][] = [
    // múltiplas cópias
    ["segunda cópia com destino protegido", [COPY, `copyFileSync(join(ROOT, "x"), "${HOOK}");`]],
    ["duas cópias na mesma linha", [`${COPY} copyFileSync(join(dir, "x.mjs"), join(ROOT, "${HOOK}"));`]],
    ["destino na raiz do projeto", [`copyFileSync(join(dir, "x"), join(ROOT, "${HOOK}"));`]],
    // caminho relativo
    ["destino relativo literal", [`copyFileSync(join(ROOT, "${HOOK}"), "x.mjs");`]],
    ["destino relativo por join", [`copyFileSync(join(ROOT, "${HOOK}"), join(".", "x.mjs"));`]],
    ["destino com `..`", [`copyFileSync(join(ROOT, "${HOOK}"), join(dir, "..", "x.mjs"));`]],
    ["`..` escapado", [`copyFileSync("${HOOK}", join(dir, "\\x2e\\x2e", "x"));`]],
    ["segmento variável", [COPY, 'copyFileSync("a", join(dir, process.argv[2]));']],
    ["prefixo do mkdtemp com barra", ['const e = mkdtempSync(join(tmpdir(), "../x-"));', `copyFileSync("${HOOK}", join(e, "x"));`]],
    ["destino em tmpdir() compartilhado", [`copyFileSync("${HOOK}", join(tmpdir(), "x"));`]],
    ["mkdir do pai do temporário", [COPY, "mkdirSync(dirname(join(dir)), { recursive: true });"]],
    // variável religada
    ["segunda declaração do nome", [COPY, "const dir = ROOT;"]],
    ["let sombreando", [COPY, "{", "let dir = ROOT;", "}"]],
    ["atribuição a nome de destino", [COPY, "dir = ROOT;"]],
    ["parâmetro", ['test("a", (dir) => {', COPY, "});"]],
    ["parâmetro de arrow própria", [COPY, "const f = (dir) => copyFileSync(dir, dir);"]],
    ["desestruturação", [COPY, "[dir] = [ROOT];"]],
    ["laço", ["for (const d of [ROOT]) {", `copyFileSync("${HOOK}", join(d, "x"));`, "}"]],
    ["`join` redeclarado", [COPY, "const join = (a, b) => b;"]],
    ["`join` importado de outro módulo", ['import { x as join } from "./mal.mjs";', COPY]],
    ["TMPDIR trocado", ["process.env.TMPDIR = ROOT;", COPY]],
    ["chdir", [COPY, "process.chdir(ROOT);"]],
    // symlink
    ["symlinkSync antes da cópia", ['symlinkSync(ROOT, join(dir, "l"));', `copyFileSync("${HOOK}", join(dir, "l", "x"));`]],
    ["symlinkSync importado", ['import { symlinkSync } from "node:fs";', 'symlinkSync(ROOT, join(dir, "l"));', COPY]],
    ["cpSync seguido de escrita que seguiria o link", ['cpSync(join(ROOT, ".claude", "hooks"), join(dir, "c"), { recursive: true });', 'writeFileSync(join(dir, "c", "l"), "x");']],
    ["segundo cpSync depois de um recursivo", ['cpSync(join(ROOT, ".claude", "hooks"), join(dir, "c"), { recursive: true });', 'cpSync(join(ROOT, "x"), join(dir, "c", "l"));']],
    ["ln por processo filho", ['spawnSync("ln", ["-s", ROOT, join(dir, "l")]);', COPY]],
    // outras formas de escrever
    ["apelido da API", [COPY, "const c = copyFileSync;", 'c("x", join(ROOT, "y"));']],
    ["acesso computado", [COPY, 'fs["write" + "FileSync"]("x", "y");']],
    ["eval", [COPY, 'eval("x");']],
    ["import do projeto", ['import { grava } from "./helper.ts";', COPY, "grava();"]],
    ["import dinâmico", [COPY, 'await import(join(dir, "x.mjs"));']],
    ["script escrito e executado", ['writeFileSync(join(dir, "m.mjs"), "x");', COPY, 'spawnSync(process.execPath, [join(dir, "m.mjs")]);']],
    ["spawn de script do projeto", [COPY, 'spawnSync(process.execPath, [join(ROOT, "x.mjs")]);']],
    ["spawn com flag -e", [COPY, 'spawnSync(process.execPath, ["-e", "x"]);']],
    ["rm fora do temporário", [COPY, "rmSync(ROOT, { recursive: true, force: true });"]],
    ["template", [COPY, "const m = `a`;"]],
    ["regex que esconderia aspas", [COPY, "x.match(/'/); rmSync(ROOT); //'"]],
    ["comentário terminado por U+2028", [`${COPY} //\u2028rmSync(ROOT);`]],
  ];
  for (const [nome, lines] of cases) {
    it(`${nome}: bloqueia`, () => blocks(code(...lines)));
  }

  it("declaração só em comentário não comprova o destino", () => {
    blocks(code('/*\nconst e = mkdtempSync(join(tmpdir(), "x-"));\n*/', `copyFileSync("${HOOK}", join(e, "x"));`));
  });

  it("sem import de node:fs não há isenção", () => {
    blocks(`copyFileSync("${HOOK}", x);`);
  });
});

describe("tempo com entrada grande (#16608)", () => {
  for (const unit of [", \"a\"", "(", " ", "a.", "\"", "/*"]) {
    it(`muito \`${unit}\``, () => {
      const t = performance.now();
      codeWritesProtectedPath(code(COPY, `assert.equal(r${unit.repeat(20000)}`, `copyFileSync(join(dir${unit.repeat(5000)}`));
      const ms = performance.now() - t;
      assert.ok(ms < 1000, `${ms.toFixed(0)} ms`);
    });
  }
});
