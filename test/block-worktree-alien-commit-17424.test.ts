/**
 * #17424 — resíduos da leitura do guard de commit alheio com o `unbash` 6:
 * erro de sintaxe (`<<` sem palavra, dois erros), campo obrigatório ausente,
 * teto de substituições abertas e heredoc dentro de índice/array.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = resolve(fileURLToPath(new URL("..", import.meta.url)));
const HOOK = join(REPO, ".claude", "hooks", "block-worktree-alien-commit.mjs");
type Entry = { type: string; words?: string[] };
// Import dinâmico por URL: o hook é `.mjs` sem declaração de tipos (TS7016).
const {
  commandHasGitCommit,
  parserEntries,
  isGitCommitCommand,
  setShellParserForTest,
}: {
  commandHasGitCommit: (command: string) => boolean;
  parserEntries: (command: string) => Entry[] | null;
  isGitCommitCommand: (words: string[]) => boolean;
  setShellParserForTest: (parse: unknown) => unknown;
} = await import(pathToFileURL(HOOK).href);
const { parse } = createRequire(import.meta.url)("unbash") as { parse: (source: string) => unknown };

const C = "git -C ../wt commit -m a";
const S = `$(${C})`;
const H = `cat <<E\n${S}\nE`;

function astCommits(c: string): number {
  const entries = parserEntries(c) ?? [];
  return entries.filter((e) => e.type === "seg" && isGitCommitCommand(e.words ?? [])).length;
}

function assertSeen(command: string): void {
  assert.ok(astCommits(command) >= 1, JSON.stringify(command));
  assert.equal(commandHasGitCommit(command), true);
}

describe("#17424: erro de sintaxe não apaga o que veio antes", () => {
  it("`<<` sem palavra no fim", () => assertSeen(`${H}\ncat <<`));
  it("`<<` sem palavra com texto depois", () => assertSeen(`${H}\ncat <<\necho fim`));
  it("heredoc entre dois erros de sintaxe", () => assertSeen(`echo )\n${H}\necho )\n`));
});

describe("#17424: heredoc e here-string em índice, array e $[ ]", () => {
  const sub = `$(${H}\n)`;
  const shell = `$(bash <<<'${C}')`;
  for (const inner of [sub, shell]) {
    for (const command of [`a[${inner}]=1`, `v=( ${inner} )`, `echo $[ ${inner} ]`, `echo \${a[${inner}]}`]) {
      it(JSON.stringify(command), () => assertSeen(command));
    }
  }
});

describe("#17424: teto de substituições abertas", () => {
  const open = "$(a ".repeat(300);
  const closers = ")".repeat(600);
  for (const [name, padding] of [
    ["aspas simples", `'${closers}'`],
    ["aspas duplas", `"${closers}"`],
    ["comentário", `# ${closers}\n`],
    ["escape", "\\)".repeat(600)],
  ]) {
    it(`\`)\` em ${name} não compensa abertura`, () => {
      for (const command of [`git commit ${open}${padding}`, `git commit ${padding} ${open}`]) {
        assert.equal(parserEntries(command), null);
        assert.equal(commandHasGitCommit(command), true);
      }
    });
  }

  it("substituições fechadas e `$(` entre aspas simples não contam", () => {
    for (const command of ["echo $(a) ".repeat(300), `echo '${open}'`, `echo "${"$(a) ".repeat(300)}"`]) {
      assert.notEqual(parserEntries(command), null);
    }
  });
});

describe("#17424: campo obrigatório ausente cai no tokenizador", () => {
  /** Parser real com o campo `key` apagado de todo nó do tipo `type`. */
  const without = (type: string, key: string) => (source: string) => {
    const strip = (node: unknown): unknown => {
      if (Array.isArray(node)) return node.map(strip);
      if (!node || typeof node !== "object") return node;
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(node)) out[k] = strip((node as Record<string, unknown>)[k]);
      // `parts` e `script` são getters do protótipo nas classes do unbash.
      if ("parts" in node && !("parts" in out)) out.parts = strip((node as { parts?: unknown }).parts);
      if ("script" in node && !("script" in out)) out.script = strip((node as { script?: unknown }).script);
      if (out.type === type) delete out[key];
      return out;
    };
    return strip(parse(source));
  };
  const cases: [string, string, string][] = [
    ["Assignment", "value", `x=${S}`],
    ["TestUnary", "operand", `[[ -n ${S} ]]`],
    ["TestBinary", "left", `[[ ${S} == c ]]`],
    ["TestBinary", "right", `[[ c == ${S} ]]`],
    ["TestNot", "operand", `[[ ! ${S} ]]`],
    ["TestGroup", "expression", `[[ ( ${S} ) ]]`],
    ["ArithmeticBinary", "left", `(( ${S} + 1 ))`],
    ["ArithmeticBinary", "right", `(( 1 + ${S} ))`],
    ["ArithmeticUnary", "operand", `(( -${S} ))`],
    ["ArithmeticTernary", "consequent", `(( 1 ? ${S} : 2 ))`],
    ["ArithmeticGroup", "expression", `(( (${S}) ))`],
  ];
  for (const [type, key, command] of cases) {
    it(`${type}.${key}`, () => {
      assertSeen(command);
      const previous = setShellParserForTest(without(type, key));
      try {
        // AST descartada (`null`) ou statement lido pelo tokenizador.
        if (parserEntries(command) !== null) assert.ok(astCommits(command) >= 1, JSON.stringify(parserEntries(command)));
        assert.equal(commandHasGitCommit(command), true);
      } finally {
        setShellParserForTest(previous);
      }
    });
  }
});
