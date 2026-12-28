/**
 * #17369 — o guard de commit alheio lê a AST do `unbash` 6. O formato mudou
 * (heredoc é nó `HereDoc` em `prefix`/`suffix`, redirect de composto é nó
 * `Redirected`, `elif` e `operands` são listas), e um campo lido no nome
 * antigo faria o trecho sumir da leitura em silêncio.
 *
 * Os casos usam heredoc SEM aspas ou substituição que só a AST enxerga.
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
  shellEntries,
  isGitCommitCommand,
  setShellParserForTest,
}: {
  commandHasGitCommit: (command: string) => boolean;
  parserEntries: (command: string) => Entry[] | null;
  shellEntries: (command: string) => Entry[];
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

describe("#17369: formas do unbash 6 lidas pela AST", () => {
  const forms: Record<string, string> = {
    "condição de elif": `if false; then :; elif ${S}; then :; fi`,
    "corpo de elif": `if false; then :; elif a; then ${H}\nfi`,
    "[[ && ]] de 3 operandos": `[[ -n a && -z b && ${S} == c ]]`,
    "operando de \${}": `echo \${a:-${S}}`,
    "padrão de substituição em \${}": `echo \${a/${S}/b}`,
    "argumento de export": `export V="${S}"`,
    "array de local": `local -a v=(1 ${S})`,
    "índice em argumento de declare": `bash <<<'declare a[${S}]=1'`,
    "redirect de composto": `{ cat; } <<E\n${S}\nE`,
    "redirect de função": `f() { cat; } <<E\n${S}\nE`,
    "heredoc de coproc": `coproc cat <<E\n${S}\nE`,
    extglob: `echo @(${S})`,
    "erro de sintaxe depois do heredoc": `${H}\n;; esac`,
    "erro de sintaxe na mesma linha do resto": `${H}\necho )`,
    "script dado a shell com erro depois": `bash <<<'cat <<E\n${S}\nE\necho )'`,
  };
  for (const [name, command] of Object.entries(forms)) {
    it(name, () => {
      assert.ok(astCommits(command) >= 1, JSON.stringify(command));
      assert.equal(commandHasGitCommit(command), true);
    });
  }

  it("delimitador com aspas, inteiras ou em parte, não expande o corpo", () => {
    for (const [delim, end] of [["'E'", "E"], ['"E"', "E"], ["\\E", "E"], ["E'x'", "Ex"], ['E"O"F', "EOF"]]) {
      const c = `cat <<${delim}\n${S}\n${end}`;
      assert.equal(commandHasGitCommit(c), false, JSON.stringify(c));
    }
  });

  it("muitas substituições sem fechar ficam só com o tokenizador (custo no unbash 6)", () => {
    const c = `git commit ${"$(a ".repeat(300)}`;
    assert.equal(parserEntries(c), null);
    assert.equal(commandHasGitCommit(c), true);
  });
});

describe("#17369: campo ausente na AST cai no tokenizador, não some", () => {
  /** Parser real com o campo `key` apagado de todo nó do tipo `type`. */
  const without = (type: string, key: string) => (source: string) => {
    const strip = (node: unknown): unknown => {
      if (Array.isArray(node)) return node.map(strip);
      if (!node || typeof node !== "object") return node;
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(node)) out[k] = strip((node as Record<string, unknown>)[k]);
      // `parts` é getter do protótipo nas classes do unbash.
      if ("parts" in node && !("parts" in out)) out.parts = strip((node as { parts?: unknown }).parts);
      if ("script" in node && !("script" in out)) out.script = strip((node as { script?: unknown }).script);
      if (out.type === type) delete out[key];
      return out;
    };
    return strip(parse(source));
  };
  const cases: [string, string, string][] = [
    ["If", "elif", `if a; then b; fi; echo`],
    ["If", "then", `if a; then b; fi`],
    ["Command", "suffix", `echo a`],
    ["Command", "prefix", `echo a`],
    ["Word", "value", `echo a`],
    ["HereDoc", "delimiter", `cat <<E\nx\nE`],
    ["HereDoc", "body", `cat <<E\nx\nE`],
    ["TestLogical", "operands", `[[ a && b ]]`],
    ["DoubleQuoted", "parts", `echo "a"`],
    ["CommandExpansion", "script", `echo $(a)`],
  ];
  for (const [type, key, head] of cases) {
    it(`${type}.${key}`, () => {
      const command = `${head}\n${C}`;
      const previous = setShellParserForTest(without(type, key));
      try {
        const entries = parserEntries(command);
        // Ou a AST é descartada, ou o statement afetado veio do tokenizador:
        // em nenhum caso o commit some.
        if (entries !== null) assert.ok(astCommits(command) >= 1, JSON.stringify(entries));
        else assert.ok(shellEntries(command).length > 0);
        assert.equal(commandHasGitCommit(command), true);
      } finally {
        setShellParserForTest(previous);
      }
    });
  }
});
