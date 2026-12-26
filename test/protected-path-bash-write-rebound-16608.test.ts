// #16608: formas de religar um nome temporário, e argumentos de `join` com
// variável, que ainda passavam pela isenção de pasta temporária.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { findProtectedPathWrite } from "../scripts/lib/protected-path-bash-write.mjs";

const CWD = "/home/u/diaria-studio/.claude/worktrees/agent-x";
const SKILL = ".claude/skills/x/SKILL.md";
const opts: Record<string, unknown> = { cwd: CWD, projectDirs: [CWD], readFile: () => null, exists: () => false };
const find = (body: string) => findProtectedPathWrite(`cat > /tmp/r.py <<'EOF'\n${body}\nEOF\npython3 /tmp/r.py`, opts);
const HEAD = [`s = open('${SKILL}').read()`, "import os, tempfile", "d = tempfile.mkdtemp()"].join("\n");
const blocks = (body: string) => assert.notEqual(find(`${HEAD}\n${body}`), null, `devia bloquear: ${body}`);
const passes = (body: string) => assert.equal(find(`${HEAD}\n${body}`), null, `devia passar: ${body}`);
const WRITE = "open(os.path.join(d, 'f'), 'w')";

describe("formas de religar o nome temporário (#16608)", () => {
  const cases: [string, string][] = [
    ["múltipla com índice depois do nome", `x = [0]\nd, x[0] = s, 1\n${WRITE}`],
    ["múltipla com nome entre parênteses", `(d), e = s, 1\n${WRITE}`],
    ["from import", `from conf import d\n${WRITE}`],
    ["from import entre parênteses", `from conf import (\n    d,\n)\n${WRITE}`],
    ["import", `import d\n${WRITE}`],
    ["case de match", `match s:\n    case d:\n        ${WRITE}`],
    ["continuação de linha", `d \\\n= s\n${WRITE}`],
    ["comentário com barra antes do import", `# nota \\\nimport d\n${WRITE}`],
    ["import depois de ponto e vírgula", `x = 1; import d\n${WRITE}`],
    ["from import depois de dois-pontos", `if s: from conf import d\n${WRITE}`],
    ["from import com parênteses em comentário", `from conf import (\n    a,  # (nota)\n    d,\n)\n${WRITE}`],
    ["múltipla depois de chamada em várias linhas", `run(\n    ')',\n)\nd, e = s, 1\n${WRITE}`],
    ["múltipla dentro de f-string com aspas aninhadas", `x = f"{"("}"\nd, e = s, 1\ny = ")"\n${WRITE}`],
    ["múltipla com fatia no índice", `x = [0]\nd, x[0:1] = s, [1]\n${WRITE}`],
    ["múltipla com comparação no índice", `x = [0]\nd, x[i == 0] = s, 1\n${WRITE}`],
    ["múltipla com fatia em várias linhas", `x = [0]\nd, x[0:\n1] = s, [1]\n${WRITE}`],
    ["fatia depois de f-string com aspas aninhadas", `y = f"{"("}"\nd, x[0:1] = s, [1]\n${WRITE}`],
    ["múltipla encadeada com comparação", `y = d, x[i == 0] = s, 1\n${WRITE}`],
    ["from import estrela", `from conf import *\n${WRITE}`],
    ["from import estrela sem espaço", `from .conf import*\n${WRITE}`],
    ["case em várias linhas", `match s:\n    case (\n        d,\n    ):\n        ${WRITE}`],
    ["case em várias linhas depois de f-string", `y = f"{"("}"\nmatch s:\n    case [\n        d,\n    ]:\n        ${WRITE}`],
  ];
  for (const [nome, body] of cases) {
    it(`${nome}: bloqueia`, () => blocks(body));
  }
});

describe("argumento de `join` com variável (#16608)", () => {
  const cases: [string, string][] = [
    ["concatenação no argumento", "open(os.path.join(d, 'a' + s), 'w')"],
    ["f-string no argumento", "open(os.path.join(d, f'a/{s}'), 'w')"],
    ["nome ligado a concatenação", "SUB = 'a' + s\nopen(os.path.join(d, SUB), 'w')"],
    ["nome ligado a f-string", "SUB = f'a/{s}'\nopen(os.path.join(d, SUB), 'w')"],
    ["concatenação no join do nome", "p = os.path.join(d, 'a' + s)\nopen(p, 'w')"],
  ];
  for (const [nome, body] of cases) {
    it(`${nome}: bloqueia`, () => blocks(body));
  }
});

describe("o que já passava continua passando (#16608)", () => {
  const cases: [string, string][] = [
    ["kwarg depois do alvo", "open(os.path.join(d, 'f'), 'w', encoding='utf-8')"],
    ["import em uma linha", `from os import path, sep\n${WRITE}`],
    ["múltipla de outros nomes", `x = [0]\na, x[0] = s, 1\n${WRITE}`],
    ["f-string sem interpolação", "open(os.path.join(d, f'a'), 'w')"],
    ["raw com chaves", "open(os.path.join(d, r'a{1}'), 'w')"],
    ["fatia no índice de outros nomes", `x = [0]\na, x[0:1] = s, [1]\n${WRITE}`],
    ["case em várias linhas sem o nome", `match s:\n    case (\n        a,\n    ):\n        ${WRITE}`],
  ];
  for (const [nome, body] of cases) {
    it(`${nome}: passa`, () => passes(body));
  }
});
