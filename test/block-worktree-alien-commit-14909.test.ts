/**
 * #14909/#14910 — o guard de commit alheio
 * (`.claude/hooks/block-worktree-alien-commit.mjs`) passa a ler o comando
 * pela AST do `unbash` (dependência direta fixada), com o tokenizador próprio
 * como segunda leitura e como fallback.
 *
 * - #14910: corpo de heredoc SEM aspas é expandido pelo bash, e o `$( … )` /
 *   crase de dentro roda mesmo com um comando que não é shell
 *   (`cat <<E⏎$(git commit)⏎E`). Com aspas (`<<'E'`) é texto.
 * - Resíduo de ANSI-C do 2º review da #14908:
 *   `echo ${x:-$'\''} ; echo "${y:-"'"}$(git commit)'"`.
 * - Fallback: parser ausente (import que falhou), parser que lança e parser
 *   que reporta erro de sintaxe deixam o resultado do tokenizador, nunca
 *   menos.
 * - Oráculo: bash real com um `git` falso no PATH que grava onde rodou. O
 *   fuzz diferencial (seed fixa) confere que todo commit que o bash executa
 *   é visto pelo guard, no diretório em que roda.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { claimWorktree } from "../scripts/lib/session-registry.ts";

const REPO = resolve(fileURLToPath(new URL("..", import.meta.url)));
const HOOK = join(REPO, ".claude", "hooks", "block-worktree-alien-commit.mjs");
type Entry = { type: string; words?: string[] };
// Import dinâmico por URL: o hook é `.mjs` sem declaração de tipos (TS7016).
const hookModule: {
  commandHasGitCommit: (command: string) => boolean;
  commitTargetDirs: (command: string, baseCwd: string, platform?: string) => string[];
  parserEntries: (command: string) => Entry[] | null;
  shellEntries: (command: string) => Entry[];
  isGitCommitCommand: (words: string[]) => boolean;
  shellParserLoaded: () => boolean;
  setShellParserForTest: (parse: unknown) => unknown;
  BLOCK_REASON_CLAIM: string;
} = await import(pathToFileURL(HOOK).href);
const {
  commandHasGitCommit,
  commitTargetDirs,
  parserEntries,
  shellEntries,
  isGitCommitCommand,
  shellParserLoaded,
  setShellParserForTest,
  BLOCK_REASON_CLAIM,
} = hookModule;

/** A leitura da AST (não só a união com o tokenizador) tem o segmento
 * `git … commit` (#14913, H3). */
function assertAstCommit(c: string): void {
  const entries = parserEntries(c);
  assert.notEqual(entries, null, `AST descartada: ${JSON.stringify(c)}`);
  assert.ok(
    entries!.some((e) => e.type === "seg" && isGitCommitCommand(e.words ?? [])),
    `AST sem o commit: ${JSON.stringify(c)}`,
  );
}

const base = resolve(tmpdir(), "base-14909");
const wt = [resolve(base, "../wt")];
const C = "git -C ../wt commit -m a";
const B = "`" + C + "`";

function assertCommitAt(c: string, dirs: string[]): void {
  assert.equal(commandHasGitCommit(c), true, JSON.stringify(c));
  assert.deepEqual(commitTargetDirs(c, base), dirs, JSON.stringify(c));
}

function assertNoCommit(c: string): void {
  assert.equal(commandHasGitCommit(c), false, JSON.stringify(c));
  assert.deepEqual(commitTargetDirs(c, base), [], JSON.stringify(c));
}

/** Roda `fn` com o parser trocado e restaura o de antes. */
function withParser<T>(parse: unknown, fn: () => T): T {
  const previous = setShellParserForTest(parse);
  try {
    return fn();
  } finally {
    setShellParserForTest(previous);
  }
}

describe("#14909: parser carregado", () => {
  it("o `unbash` é dependência direta fixada e o hook o carrega", () => {
    const pkg = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8"));
    assert.match(pkg.dependencies?.unbash ?? "", /^\d+\.\d+\.\d+$/, "unbash em dependencies, versão exata");
    assert.equal(shellParserLoaded(), true);
    assert.notEqual(parserEntries("git commit -m a"), null);
  });
});

describe("#14910: corpo de heredoc sem aspas é expandido", () => {
  it("formas da issue", () => {
    const cases = [
      `cat <<E\n$(${C})\nE`,
      `cat <<-E\n\t$(${C})\n\tE`,
      `cat <<E\n"\${y}"\n$(${C})\nE`,
      `cat <<E\n"\${y/'a'}"\n$(${C})\nE`,
      `cat <<E\n${B}\nE`,
      `cat <<E\n\`echo a\` $(${C})\nE`,
      // Dentro de `${ … }` do corpo e com texto em volta.
      `cat > f <<E\nmsg: \${x:-$(${C})}\nE`,
      // O `cd` da substituição vale só para ela.
      `cat <<E\n$(cd ../wt; git commit -m a)\nE`,
    ];
    for (const c of cases) {
      assertCommitAt(c, wt);
      assertAstCommit(c);
    }
  });

  it("com aspas, escapado ou `\\$(`, o corpo é texto", () => {
    assertNoCommit(`cat <<'E'\n$(${C})\nE`);
    assertNoCommit(`cat <<"E"\n$(${C})\nE`);
    assertNoCommit(`cat <<\\E\n$(${C})\nE`);
    assertNoCommit(`cat <<E\n\\$(${C})\nE`);
    assertNoCommit(`cat <<E\n${C}\nE`);
    // A mensagem de commit das rodadas segue um commit só, no de partida.
    assertCommitAt(`git commit -m "$(cat <<'EOF'\nfix: x $(${C})\nEOF\n)"`, [base]);
  });
});

describe("#14909: resíduo de ANSI-C", () => {
  const ansiC = [`echo \${x:-$'\\''} ; echo "\${y:-"'"}$(${C})'"`, `echo \${x:-$'\\''} ; ${C}`];
  it("`$'\\''` dentro de `${ … }` não esconde o commit de depois", () => {
    for (const c of ansiC) {
      assertCommitAt(c, wt);
      assertAstCommit(c);
    }
  });

  it("o tokenizador sozinho também vê (correção em `scanParamExpansion`)", () => {
    withParser(null, () => {
      for (const c of ansiC) assertCommitAt(c, wt);
    });
  });
});

describe("#14909: fallback para o tokenizador", () => {
  const cases = [
    `cd ../wt && git commit -m a`,
    `echo "$(${C})"`,
    `bash <<'E'\n${C}\nE`,
    `sudo -u x ${C}`,
    `echo \${x:-"$(${C})"}`,
  ];

  it("sem parser (import que falhou), o resultado é o do tokenizador", () => {
    const withAst = cases.map((c) => [commandHasGitCommit(c), commitTargetDirs(c, base)]);
    const without = withParser(null, () => cases.map((c) => [commandHasGitCommit(c), commitTargetDirs(c, base)]));
    assert.deepEqual(without, withAst);
    // A forma da #14910 é a que o tokenizador sozinho não vê.
    withParser(null, () => assert.equal(commandHasGitCommit(`cat <<E\n$(${C})\nE`), false));
  });

  it("parser que lança ou que reporta erro: tokenizador, sem exceção", () => {
    const throwing = () => {
      throw new Error("boom");
    };
    const withErrors = () => ({ type: "Script", commands: [], errors: [{ message: "x", pos: 0 }] });
    const bogus = () => ({ type: "Script", commands: [{ type: "Desconhecido" }] });
    for (const p of [throwing, withErrors, bogus]) {
      withParser(p, () => {
        for (const c of cases) assert.equal(commandHasGitCommit(c), true, c);
        assert.deepEqual(commitTargetDirs(cases[0], base), wt);
        assert.equal(parserEntries(cases[0]), null);
      });
    }
  });

  it("parser que esconde o commit: o tokenizador ainda o vê", () => {
    const empty = () => ({ type: "Script", commands: [] });
    withParser(empty, () => {
      for (const c of cases) assert.equal(commandHasGitCommit(c), true, c);
    });
  });

  it("hook em processo próprio com o import desligado de propósito: sem aviso no stderr", () => {
    // A negação com o import desligado está no describe `#14909: hook`.
    const res = spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify({ tool_name: "Bash", tool_input: { command: "echo" }, session_id: "s", cwd: base }),
      encoding: "utf8",
      env: { ...process.env, DIARIA_ALIEN_COMMIT_NO_PARSER: "1" },
    });
    assert.equal(res.status, 0);
    assert.equal(res.stdout.trim(), "");
    assert.equal(res.stderr.trim(), "");
  });

  it("`setShellParserForTest` recusa o que não é função nem `null`", () => {
    assert.throws(() => setShellParserForTest({ parse: () => null }), TypeError);
    assert.throws(() => setShellParserForTest("x"), TypeError);
    assert.equal(shellParserLoaded(), true);
  });

  it("parser que lança (bug, não sintaxe) avisa no stderr uma vez, sem mudar o resultado", () => {
    // Em processo próprio, para ler o stderr: o aviso é uma vez por processo.
    const script = [
      `const m = await import(${JSON.stringify(pathToFileURL(HOOK).href)});`,
      `m.setShellParserForTest(() => { throw new Error("boom-14913"); });`,
      `const a = m.commandHasGitCommit("cd ../wt && git commit -m a");`,
      `const b = m.commandHasGitCommit("git commit -m b");`,
      `process.stdout.write(JSON.stringify([a, b]));`,
    ].join("\n");
    const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(JSON.parse(res.stdout), [true, true]);
    const warnings = res.stderr.split("\n").filter((l) => l.includes("boom-14913"));
    assert.equal(warnings.length, 1, res.stderr);
  });

  it("construção não modelada num statement não desliga a AST dos outros (#14913 A)", () => {
    const heredoc = `cat <<E\n$(${C})\nE`;
    for (const pre of ["echo ${a[$i]}", 'echo "${a[$i]}"', "echo ${x:-${a[$i]}}", "x[$i]=1", "x=$(echo ${y#)}x)", "echo ${a[$(true)]}"]) {
      const c = `${pre}; ${heredoc}`;
      assertCommitAt(c, wt);
      assertAstCommit(c);
    }
    // O statement não modelado fica com o tokenizador: o `cd` dele vale para
    // os statements seguintes, lidos pela AST.
    for (const c of ["cd ../wt && echo ${a[$(true)]}; git commit -m a", "echo ${a[$(true)]} && cd ../wt; git commit -m a"]) {
      assertCommitAt(c, wt);
      assertAstCommit(c);
    }
  });

  it("statement no tokenizador não lê o corpo do heredoc de um statement anterior (#14913, 2º review)", () => {
    // O corpo `cd b` é do `cat > s.sh <<'E'`, não do `x[$(…)]=1`: o bash
    // commita no diretório de partida.
    assertCommitAt("cat > s.sh <<'E'; x[$(echo 1)]=1\ncd b\nE\ngit commit -m x", [base]);
    assertNoCommit("cat > s.sh <<'E'; echo ${a[$(echo 1)]}\ngit commit -m x\nE");
    // O corpo do próprio statement segue com ele.
    assertCommitAt(`echo \${a[$(true)]} <<'E'; cat <<F\nq\nE\n$(${C})\nF`, wt);
  });

  it("recomeço da leitura nunca cai dentro de corpo de heredoc (#14913, 2º review)", () => {
    assertNoCommit("time -p -- case a in a) cat <<'E'\ncd b; git commit -m h\nE\n;; esac");
    // O statement seguinte ao trecho engolido segue pela AST (#14910).
    const c = `time -p -- case a in a) cat <<'E'\ncd b; git commit -m h\nE\n;; esac; cat <<F\n$(${C})\nF`;
    assertCommitAt(c, wt);
    assertAstCommit(c);
  });

  it("as duas leituras do mesmo comando parseiam uma vez só (memo, #14913 2º review)", () => {
    const real = setShellParserForTest(null) as (s: string) => unknown;
    setShellParserForTest(real);
    let calls = 0;
    const counting = (s: string) => {
      calls++;
      return real(s);
    };
    withParser(counting, () => {
      const c = `echo \${x:-$'\\''}; echo $(echo \${y#)}x) "${"a;".repeat(50)}"; ${C}`;
      assert.equal(commandHasGitCommit(c), true);
      const afterFirst = calls;
      assert.ok(afterFirst > 0);
      assert.deepEqual(commitTargetDirs(c, base), wt);
      assert.equal(calls, afterFirst, "commitTargetDirs parseou de novo");
    });
  });

  it("`<<` entre aspas, `<<<` e shift aritmético não contam no teto de heredocs (#14913 B)", () => {
    const heredoc = `cat <<E\n$(${C})\nE`;
    for (const pre of ["echo '" + '"<<"'.repeat(257) + "'", "echo " + "$((1<<2)) ".repeat(257), "cat " + "<<<x ".repeat(257)]) {
      const c = `${pre}; ${heredoc}`;
      assertCommitAt(c, wt);
      assertAstCommit(c);
    }
  });

  it("leitura errada do `unbash` sem erro reportado não muda o diretório", () => {
    // O `unbash` 4.0.3 fecha o `$(` no `)` de `${y#)}` e lê o commit fora da
    // substituição; a conferência do texto (ou o fim do statement num `)`
    // solto) manda o trecho para o tokenizador, só ele.
    assertCommitAt("x=$(cd ../wt; echo ${y#)}; git commit -m a)", wt);
    // `${` sem `}` engole o resto: o statement inteiro fica com o tokenizador.
    const unclosed = "echo ${x\ngit commit";
    assert.deepEqual(parserEntries(unclosed), shellEntries(unclosed));
  });

  it("milhares de `<<` ficam só com o tokenizador (o `unbash` é quadrático ali)", () => {
    assert.notEqual(parserEntries("bash " + "<<A ".repeat(2) + `\nx\nA\n${C}`), null);
    assert.equal(parserEntries("bash " + "<<A ".repeat(300) + `\nx\nA\n${C}`), null);
    assertCommitAt("bash " + "<<A ".repeat(2) + `\nx\nA\n${C}`, wt);
  });
});

describe("#14909: semântica da AST", () => {
  it("pipeline e background rodam em processo filho; corpo de função, no shell corrente", () => {
    // O diretório em que o bash roda o commit está entre os checados. O
    // tokenizador, que segue como segunda leitura, julga `cd X | …` e `X &`
    // de outro jeito (o pipeline não abre subshell para ele, e o `&` volta
    // ao diretório de partida); onde as leituras discordam, o hook checa as
    // duas.
    const includes = (c: string, dir: string) => {
      assert.equal(commandHasGitCommit(c), true, c);
      assert.ok(commitTargetDirs(c, base).includes(dir), `${c}: ${JSON.stringify(commitTargetDirs(c, base))}`);
    };
    includes("cd ../wt | true; git commit -m a", base);
    includes("cd ../wt; sleep 0 & git commit -m a", wt[0]);
    assertCommitAt("(cd ../wt &) ; git commit -m a", [base]);
    assertCommitAt("f() { git -C ../wt commit -m a; }", wt);
    assertAstCommit("f() { git -C ../wt commit -m a; }");
  });

  it("função chamada: o `cd` do corpo vale para o resto da cadeia (#14913 D)", () => {
    // `wt1` (o diretório antes da chamada) não entra: só o `wt2`, onde o bash
    // de fato commita.
    assertCommitAt("cd wt1; f() { cd ../wt2; }; f; git commit -m a", [resolve(base, "wt2")]);
    assertCommitAt("f() { cd ../wt; }; f; git commit -m a", wt);
    // Forma `function f { … }`: a AST vaza o `cd` (o bash commita em `wt`);
    // o tokenizador lê de outro jeito e a união checa os dois.
    includesDir("function f { cd ../wt; }; f; git commit -m a", wt[0]);
    // Limite aceito, igual ao tokenizador: função nunca chamada também vaza
    // o `cd` (saber se ela é chamada exigiria seguir o fluxo).
    assertCommitAt("f() { cd ../wt; }; git commit -m a", wt);
  });

  it("heredoc no corpo de comando composto alimentado a shell é script (#14913 C)", () => {
    for (const c of [
      `{ cat <<'E'\n${C}\nE\n} | bash`,
      `( cat <<'E'\n${C}\nE\n) | bash`,
      `if true; then cat <<'E'\n${C}\nE\nfi | bash`,
      `while true; do cat <<'E'\n${C}\nE\nbreak; done | sh`,
      `for i in 1; do cat <<'E'\n${C}\nE\ndone | bash`,
      `case x in x) cat <<'E'\n${C}\nE\n;; esac | bash`,
    ]) {
      assertCommitAt(c, wt);
      assertAstCommit(c);
    }
    // Sem shell no fim, o corpo com aspas é texto.
    assertNoCommit(`{ cat <<'E'\n${C}\nE\n} | cat`);
  });

  it("delimitador com aspas só em parte: o corpo é texto (#14913 E)", () => {
    for (const c of [
      `cat <<E'x'\n$(${C})\nEx`,
      `cat <<"E"x\n$(${C})\nEx`,
      `cat <<E"O"F\n$(${C})\nEOF`,
      `cat <<EO\\F\n$(${C})\nEOF`,
    ]) {
      assertNoCommit(c);
    }
    // Inteiro entre aspas, ou com `\` no início, segue pela AST.
    assert.notEqual(parserEntries(`cat <<'E'\n$(${C})\nE`), null);
    assert.notEqual(parserEntries(`cat <<\\E\n$(${C})\nE`), null);
  });

  it("here-string lido por shell é script", () => {
    assertCommitAt(`bash <<< "${C}"`, wt);
    assertAstCommit(`bash <<< "${C}"`);
    assertNoCommit(`cat <<< "${C}"`);
  });

  it("substituição em `[[ ]]`, `(( ))`, `for`, `case` e redirecionamento", () => {
    for (const c of [
      `[[ -n $(${C}) ]]`,
      `(( $(${C}) ))`,
      `for i in $(${C}); do :; done`,
      `case $(${C}) in *) :;; esac`,
      `echo > "$(${C})"`,
      `diff <(${C}) f`,
    ]) {
      assertCommitAt(c, wt);
      assertAstCommit(c);
    }
  });

  it("formas legítimas das rodadas: corpo com aspas é texto (#14913 H4)", () => {
    const body = "fix: `x` $(y) e cd ../wt && git -C ../wt commit -m z";
    assertCommitAt(`git commit -m "$(cat <<'EOF'\n${body}\nEOF\n)"`, [base]);
    assertNoCommit(`gh pr create --title t --body "$(cat <<'EOF'\n${body}\nEOF\n)"`);
    assertCommitAt(`git commit -F - <<'EOF'\n${body}\nEOF`, [base]);
  });
});

function includesDir(c: string, dir: string): void {
  assert.equal(commandHasGitCommit(c), true, c);
  assert.ok(commitTargetDirs(c, base).includes(dir), `${c}: ${JSON.stringify(commitTargetDirs(c, base))}`);
}

/** Gerador pseudoaleatório com seed fixa (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const COMMITS = ["git commit -m a", "git -C ../wt commit -m a", "cd ../wt && git commit -m a", "env -C ../wt git commit -m a"];
/** Formas pedidas na #14909: comando simples, `"$(…)"`, heredoc lido por
 * `bash`, `${x:-"…"}`, e as vizinhas (crase, heredoc sem aspas de `cat`). */
const WRAPS: ((x: string) => string)[] = [
  (x) => x,
  (x) => `echo "$(${x})"`,
  (x) => `echo $(${x})`,
  (x) => `echo "\`${x}\`"`,
  (x) => `bash <<'E'\n${x}\nE`,
  (x) => `bash <<E\n${x}\nE`,
  (x) => `cat <<E\n$(${x})\nE`,
  (x) => `echo \${x:-"$(${x})"}`,
  (x) => `echo \${x:-$(${x})}`,
  (x) => `echo "\${x:-"$(${x})"}"`,
  (x) => `(${x})`,
  (x) => `{ ${x}; }`,
  (x) => `if true; then ${x}; fi`,
  (x) => `true && ${x}`,
];
/** Ruído antes do comando: formas que já esconderam um commit do tokenizador. */
const NOISE = [
  "",
  "echo ')'; ",
  "echo ${z#)}; ",
  "echo ${z:-$'\\''}; ",
  "# c )\n",
  `echo "\${q:-"'"}"; `,
  "cat <<'X'\n$(y) ' )\nX\n",
  "echo $((1<<2)); ",
];

describe("#14909: oráculo bash", { skip: process.platform === "win32" }, () => {
  let root = "";
  let bin = "";
  let baseDir = "";
  let wtDir = "";
  let marker = "";
  before(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "alien-commit-14909-")));
    bin = join(root, "bin");
    baseDir = join(root, "base");
    wtDir = join(root, "wt");
    for (const d of [bin, baseDir, wtDir]) mkdirSync(d);
    // `cd b` dos casos do 2º review da #14913 precisa existir no bash.
    mkdirSync(join(baseDir, "b"));
    marker = join(root, "marker");
    // `git` falso: aplica os `-C` e grava o diretório em que o `commit` roda.
    writeFileSync(
      join(bin, "git"),
      [
        "#!/bin/bash",
        'while [ $# -gt 0 ]; do case "$1" in -C) cd "$2" || exit 0; shift 2;; -c) shift 2;; -*) shift;; *) break;; esac; done',
        `[ "$1" = commit ] && pwd >> '${marker}'`,
        "exit 0",
        "",
      ].join("\n"),
    );
    chmodSync(join(bin, "git"), 0o755);
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  /** Diretórios em que o bash rodou `git commit`, e se o bash recusou o
   * comando por erro de sintaxe. */
  function bashRun(c: string): { dirs: string[]; syntaxError: boolean } {
    writeFileSync(marker, "");
    const res = spawnSync("bash", ["-c", c], {
      cwd: baseDir,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      timeout: 5000,
      encoding: "utf8",
      stdio: ["ignore", "ignore", "pipe"],
    });
    const syntaxError = /syntax error|unexpected EOF/.test(res.stderr ?? "");
    return { dirs: readFileSync(marker, "utf8").split("\n").filter(Boolean), syntaxError };
  }

  /** Diretórios em que o bash rodou `git commit`. */
  function bashCommitDirs(c: string): string[] {
    return bashRun(c).dirs;
  }

  function assertSeesBash(c: string): void {
    const ran = bashCommitDirs(c);
    if (ran.length === 0) return;
    assert.equal(commandHasGitCommit(c), true, `bash roda commit, guard não vê: ${JSON.stringify(c)}`);
    const dirs = commitTargetDirs(c, baseDir);
    for (const d of ran) assert.ok(dirs.includes(d), `bash roda em ${d}, guard checa ${JSON.stringify(dirs)}: ${JSON.stringify(c)}`);
  }

  it("casos da #14910 e do ANSI-C rodam no bash e o guard os vê", () => {
    const cases = [
      `cat <<E\n$(${C})\nE`,
      `cat <<-E\n\t$(${C})\n\tE`,
      `cat <<E\n"\${y/'a'}"\n$(${C})\nE`,
      `cat <<E\n${B}\nE`,
      `echo \${x:-$'\\''} ; echo "\${y:-"'"}$(${C})'"`,
      `bash <<A <<A \nx\nA\n${C}`,
    ];
    for (const c of cases) {
      assert.deepEqual(bashCommitDirs(c), [wtDir], JSON.stringify(c));
      assertSeesBash(c);
    }
    // Controles: o bash não roda, e o guard também não vê.
    for (const c of [`cat <<'E'\n$(${C})\nE`, `cat <<A <<A \nx\nA\n${C}`]) {
      assert.deepEqual(bashCommitDirs(c), [], JSON.stringify(c));
      assert.equal(commandHasGitCommit(c), false, JSON.stringify(c));
    }
  });

  it("casos da #14913 rodam no bash como o guard lê", () => {
    const heredoc = `cat <<E\n$(${C})\nE`;
    const runsInWt = [
      // A: construção não modelada antes do heredoc da #14910.
      ...["echo ${a[$i]}", 'echo "${a[$i]}"', "echo ${x:-${a[$i]}}", "x[$i]=1", "x=$(echo ${y#)}x)"].map((p) => `${p}; ${heredoc}`),
      // B: `<<` que não é heredoc não conta no teto.
      `echo '${'"<<"'.repeat(257)}'; ${heredoc}`,
      `echo ${"$((1<<2)) ".repeat(257)}; ${heredoc}`,
      // C: heredoc no corpo de comando composto alimentado a shell.
      `{ cat <<'E'\n${C}\nE\n} | bash`,
      `( cat <<'E'\n${C}\nE\n) | bash`,
      `if true; then cat <<'E'\n${C}\nE\nfi | bash`,
      // D: função chamada.
      "f() { cd ../wt; }; f; git commit -m a",
      "function f { cd ../wt; }; f; git commit -m a",
      // 2º review: corpo do heredoc do próprio statement no tokenizador, e
      // statement depois de um trecho engolido.
      `echo \${a[$(true)]} <<'E'; cat <<F\nq\nE\n$(${C})\nF`,
      `time -p -- case a in a) cat <<'E'\ncd b; git commit -m h\nE\n;; esac; cat <<F\n$(${C})\nF`,
    ];
    for (const c of runsInWt) {
      assert.deepEqual(bashCommitDirs(c), [wtDir], JSON.stringify(c).slice(0, 120));
      assertSeesBash(c);
    }
    // E e H4: o bash não roda commit em `../wt`, e o guard não o checa.
    const body = "fix: `x` $(y) e cd ../wt && git -C ../wt commit -m z";
    const textOnly = [
      `cat <<E'x'\n$(${C})\nEx`,
      `cat <<"E"x\n$(${C})\nEx`,
      `cat <<E"O"F\n$(${C})\nEOF`,
      `cat <<EO\\F\n$(${C})\nEOF`,
      `{ cat <<'E'\n${C}\nE\n} | cat`,
      // A forma do `gh pr create --body "$(cat <<'EOF' …)"`, com `echo` no
      // lugar do CLI do GitHub (o bash roda o comando de verdade; o `$( … )`
      // roda igual).
      `echo pr create --title t --body "$(cat <<'EOF'\n${body}\nEOF\n)"`,
      // 2º review: corpo de heredoc de outro statement / recomeço dentro de
      // corpo de heredoc.
      "cat > s.sh <<'E'; echo ${a[$(echo 1)]}\ngit commit -m x\nE",
      "time -p -- case a in a) cat <<'E'\ncd b; git commit -m h\nE\n;; esac",
    ];
    for (const c of textOnly) {
      assert.deepEqual(bashCommitDirs(c), [], JSON.stringify(c));
      assert.equal(commandHasGitCommit(c), false, JSON.stringify(c));
    }
    for (const c of [
      `git commit -m "$(cat <<'EOF'\n${body}\nEOF\n)"`,
      `git commit -F - <<'EOF'\n${body}\nEOF`,
      "cat > s.sh <<'E'; x[$(echo 1)]=1\ncd b\nE\ngit commit -m x",
    ]) {
      assert.deepEqual(bashCommitDirs(c), [baseDir], JSON.stringify(c));
      assert.deepEqual(commitTargetDirs(c, baseDir), [baseDir], JSON.stringify(c));
    }
  });

  /** Fuzz com seed fixa: os casos gerados e o que o bash fez com cada um. */
  function fuzzCases(): { cmd: string; ran: string[]; syntaxError: boolean }[] {
    const next = rng(14909);
    const pick = <T>(xs: T[]): T => xs[Math.floor(next() * xs.length)];
    const out: { cmd: string; ran: string[]; syntaxError: boolean }[] = [];
    for (let k = 0; k < 160; k++) {
      let cmd = pick(COMMITS);
      const depth = 1 + Math.floor(next() * 2);
      for (let d = 0; d < depth; d++) cmd = pick(WRAPS)(cmd);
      cmd = pick(NOISE) + cmd;
      const { dirs, syntaxError } = bashRun(cmd);
      out.push({ cmd, ran: dirs, syntaxError });
    }
    return out;
  }

  it("fuzz diferencial (seed fixa): o guard checa onde o bash commita, e só ali", () => {
    const cases = fuzzCases();
    for (const { cmd } of cases) assertSeesBash(cmd);
    // O outro lado: nenhum diretório a mais contra o bash. As formas do fuzz
    // não têm pipeline nem `&` (onde as leituras discordam de propósito).
    // Exceções conhecidas, ambas do lado conservador: o tokenizador lê
    // `$((git commit …))` como substituição (o bash dá erro de aritmética), e
    // comando que o bash recusa por erro de sintaxe (heredoc aninhado com o
    // mesmo delimitador, `E)` no fim) não roda nada.
    let checked = 0;
    for (const { cmd, ran, syntaxError } of cases) {
      if (cmd.includes("$((") || syntaxError) continue;
      checked++;
      const dirs = commitTargetDirs(cmd, baseDir);
      const extra = dirs.filter((d) => !ran.includes(d));
      assert.deepEqual(extra, [], `guard checa a mais ${JSON.stringify(extra)} (bash: ${JSON.stringify(ran)}): ${JSON.stringify(cmd)}`);
    }
    // O fuzz só vale se boa parte dos casos de fato roda o commit no bash, e
    // se as exceções não tiram a maioria da conferência do outro lado.
    const ran = cases.filter((c) => c.ran.length > 0).length;
    assert.ok(ran > 80, `só ${ran} casos rodaram commit no bash`);
    assert.ok(checked > 100, `só ${checked} casos conferidos do outro lado`);
  });

  it("fuzz sem o parser: o tokenizador só perde as formas conhecidas", () => {
    const cases = fuzzCases();
    const misses: string[] = [];
    withParser(null, () => {
      for (const { cmd, ran } of cases) {
        if (ran.length === 0) continue;
        const dirs = commitTargetDirs(cmd, baseDir);
        if (!commandHasGitCommit(cmd) || ran.some((d) => !dirs.includes(d))) misses.push(cmd);
      }
    });
    // Exceções conhecidas, que só a AST vê:
    // - corpo de heredoc sem aspas de comando que não é shell
    //   (`cat <<E⏎$(…)⏎E`), a #14910;
    // - heredoc lido por `bash` depois de um ruído com aspa que o
    //   neutralizador de `<<` lê como aspa aberta (`"${q:-"'"}"`,
    //   `${z:-$'\''}`, comentário com `)`), o heredoc deixa de ser visto.
    const HEREDOC_NOISE = [`"\${q:-"'"}"`, "${z:-$'\\''}", "# c )"];
    const known = (c: string) => c.includes("cat <<E\n$(") || (c.includes("bash <<") && HEREDOC_NOISE.some((n) => c.includes(n)));
    const unknown = misses.filter((c) => !known(c));
    assert.deepEqual(unknown, [], "o tokenizador perdeu forma fora das exceções conhecidas");
    assert.ok(misses.some((c) => c.includes("cat <<E\n$(")), "o fuzz deveria ter casos da #14910");
  });
});

/**
 * Medição de custo robusta a carga do runner (#14948).
 *
 * O CI reprovou `echo '<<…'` com `0.5 ms -> 4.1 ms (x8.2)`: a forma leva
 * ~0,6 ms com N=1000 e ~1,4 ms com N=4000 (x2), e uma pausa (GC, vizinho no
 * shard) em rodadas de N=4000 virou a mediana. Duas mudanças, nenhuma
 * afrouxa o limite de x8:
 *
 * - `minMs` fica com a rodada MAIS RÁPIDA, não a mediana. Carga só soma
 *   tempo, nunca tira; a rodada mais rápida é a que mais se aproxima do custo
 *   do algoritmo.
 * - `growth` mede até `attempts` vezes e fica com a menor razão. Com 4× a
 *   entrada, linear dá ~x4 e quadrático ~x16. Para o quadrático cair abaixo
 *   de x8, as 5 rodadas de N=1000 de uma mesma tentativa teriam de sair TODAS
 *   infladas 2× ou mais; o ruído de uma rodada não basta. O preço das
 *   tentativas extras é esse escape raro (1/200 sementes no ruído duro
 *   abaixo), contra o falso vermelho que custava um ciclo de CI.
 *
 * O relógio é injetável (`now`) para "o próprio medidor" provar as duas
 * propriedades com custo e ruído determinísticos, sem virar outro teste de
 * tempo sujeito a carga.
 */
type Growth = { ratio: number; small: number; big: number };
type Clock = () => number;

/** Tempo (ms) de `run(c)` na rodada mais rápida de `k`, com texto diferente a
 * cada rodada (o memo de uma entrada não vale entre rodadas). */
function minMs(run: (c: string) => unknown, c: string, k = 5, now: Clock = () => performance.now()): number {
  let best = Infinity;
  for (let i = 0; i < k; i++) {
    const fresh = c + " ".repeat(i + 1);
    const t0 = now();
    run(fresh);
    best = Math.min(best, now() - t0);
  }
  return best;
}

/** Razão de custo de `make(nSmall)` para `make(nBig)`, a menor de até
 * `attempts` medições (para na 1ª abaixo de `limit`). `small` tem piso de
 * 0,5 ms: abaixo disso o relógio mede ruído, não o algoritmo. */
function growth(
  run: (c: string) => unknown,
  make: (n: number) => string,
  { nSmall = 1000, nBig = 4000, attempts = 3, limit = 8, now = (() => performance.now()) as Clock } = {},
): Growth {
  const smallInput = make(nSmall);
  const bigInput = make(nBig);
  run(smallInput); // aquece o JIT antes da 1ª medição
  let best: Growth = { ratio: Infinity, small: 0, big: 0 };
  for (let a = 0; a < attempts; a++) {
    const small = minMs(run, smallInput, 5, now);
    const big = minMs(run, bigInput, 5, now);
    const ratio = big / Math.max(small, 0.5);
    if (ratio < best.ratio) best = { ratio, small, big };
    if (best.ratio < limit) break;
  }
  return best;
}

describe("#14948: o próprio medidor de custo (relógio simulado)", () => {
  /** PRNG com semente (mulberry32): ruído reprodutível. */
  function rng(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /** Relógio simulado: cada chamada de `run` avança `cost(n)` mais o ruído
   * da vez (`noise`, sempre >= 0: carga só soma tempo). */
  function simulated(cost: (n: number) => number, noise: (n: number) => number) {
    let t = 0;
    const now: Clock = () => t;
    const run = (c: string): void => {
      t += cost(c.trimEnd().length) + noise(c.trimEnd().length);
    };
    return { now, run };
  }
  const make = (n: number) => "a".repeat(n);
  const fmt = (g: Growth) => `${g.small.toFixed(2)} ms -> ${g.big.toFixed(2)} ms (x${g.ratio.toFixed(1)})`;

  /** A mediana de 5 rodadas, o medidor de antes do #14948. */
  function oldMedianRatio(run: (c: string) => unknown, now: Clock): number {
    const median = (c: string) => {
      const times: number[] = [];
      for (let k = 0; k < 5; k++) {
        const t0 = now();
        run(c + " ".repeat(k + 1));
        times.push(now() - t0);
      }
      return times.sort((a, b) => a - b)[2];
    };
    run(make(1000));
    return median(make(4000)) / Math.max(median(make(1000)), 0.5);
  }

  it("o caso do CI: linear (0,6 ms -> 1,4 ms) com pausa em 3 de 5 rodadas grandes reprovava pela mediana e passa pelo mínimo", () => {
    // Pausa de 4 ms nas rodadas pares da entrada grande (3 de 5): a mediana
    // cai numa pausa.
    const mk = () => {
      let bigCalls = 0;
      return simulated(
        (n) => (n <= 1000 ? 0.6 : 1.4),
        (n) => (n > 1000 && bigCalls++ % 2 === 0 ? 4 : 0),
      );
    };
    const old = mk();
    assert.ok(oldMedianRatio(old.run, old.now) >= 8, "a mediana deveria reproduzir o flake do CI");
    const cur = mk();
    const g = growth(cur.run, make, { now: cur.now });
    assert.ok(g.ratio < 8, `linear com pausas reprovou: ${fmt(g)}`);
  });

  // Ruído duro de propósito: metade das rodadas leva uma pausa de até 5× o
  // custo de N=1000 (no teste de carga local, 8 laços ocupando os 8 núcleos,
  // as rodadas curtas chegaram a 4×).
  const harsh = (r: () => number) => () => (r() < 0.5 ? r() * 5 : 0);
  /** Quantas das 200 sementes reprovam (razão >= 8) com `cost` e o ruído duro. */
  function rejections(cost: (n: number) => number, measure: (run: (c: string) => unknown, now: Clock) => number): number {
    let rejected = 0;
    for (let seed = 1; seed <= 200; seed++) {
      const sim = simulated(cost, harsh(rng(seed)));
      if (measure(sim.run, sim.now) >= 8) rejected++;
    }
    return rejected;
  }
  const current = (run: (c: string) => unknown, now: Clock) => growth(run, make, { now }).ratio;

  it("linear com ruído duro: nenhuma reprovação em 200 sementes (a mediana de antes reprovava algumas)", () => {
    const linear = (n: number) => n / 1000;
    assert.equal(rejections(linear, current), 0);
    assert.ok(rejections(linear, oldMedianRatio) > 0, "a mediana deveria reprovar linear com esse ruído");
  });

  it("quadrático com ruído duro: reprovado em pelo menos 95% das 200 sementes", () => {
    // Escapa só quando as 5 rodadas de N=1000 de uma tentativa saem TODAS
    // infladas 2× ou mais (~1% por tentativa com este ruído): numa regressão
    // real o CI reprova em quase toda execução, não numa só.
    const rejected = rejections((n) => (n / 1000) ** 2, current);
    assert.ok(rejected >= 190, `quadrático reprovado em só ${rejected}/200 sementes`);
  });
});

describe("#14909: custo", () => {
  /** `commitTargetDirs`, o que o hook roda para achar o diretório. */
  const dirs = (c: string) => commitTargetDirs(c, base);
  /** `commandHasGitCommit` + `commitTargetDirs` (o par do hook). */
  const pair = (c: string) => {
    commandHasGitCommit(c);
    commitTargetDirs(c, base);
  };

  it("cresce linear com a AST e o tokenizador juntos (N=1000 vs N=4000, razão < 8)", () => {
    // `ast: true`: a forma tem de ser lida pela AST (sem isso o teste mediria
    // só o tokenizador e não pegaria uma AST quadrática).
    const shapes: { ast: boolean; shape: (n: number) => string }[] = [
      { ast: true, shape: (n) => "echo " + "$(echo a) ".repeat(n) + `; ${C}` },
      { ast: true, shape: (n) => "echo " + "$(".repeat(n) + "x" + ")".repeat(n) + `; ${C}` },
      { ast: true, shape: (n) => "echo " + '${x:-"$(echo a)"} '.repeat(n) + `; ${C}` },
      { ast: true, shape: (n) => "echo " + "`echo a` ".repeat(n) + `; ${C}` },
      // Acima do teto de `<<` (`MAX_AST_HEREDOCS`): só o tokenizador.
      { ast: false, shape: (n) => "cat " + "<<A ".repeat(n) + `\nx\nA\n${C}` },
      { ast: false, shape: (n) => "cat " + "<<E\n$(echo a)\nE\n".repeat(n) + C },
      // `<<` que não é heredoc não conta no teto (#14913 B): segue a AST.
      { ast: true, shape: (n) => "echo " + "$((1<<2)) ".repeat(n) + `; ${C}` },
      { ast: true, shape: (n) => "echo '" + "<<".repeat(n) + `'; ${C}` },
      // Sem fechar: erro de sintaxe para o `unbash`, só o tokenizador.
      { ast: false, shape: (n) => "echo " + '${x:-"${y:-"'.repeat(n) + `; ${C}` },
      { ast: false, shape: (n) => "echo " + '${x:-$(('.repeat(n) + `; ${C}` },
      // Fora daqui: o resíduo citado na #14909, `${x:-"$((` e `${x:-"$(` sem
      // fechar. O `unbash` recusa a forma (erro de sintaxe) em menos de 1 ms,
      // mas o tokenizador, que roda sempre como segunda leitura, segue acima
      // de linear (x8 a x9 para 4× a entrada, ~60 ms com 8000 repetições).
    ];
    // Leitura cortada pelo `unbash` (`${y#)}`) seguida de uma string longa
    // cheia de `;` (#14913, 2º review): os `;` entre aspas não são ponto de
    // recomeço, o reparo ANSI-C não repete as tentativas esgotadas e as duas
    // leituras usam o mesmo memo. Antes: 1 MB em 5,1 s.
    const resync = (n: number) => "echo ${x:-$'\\''}; echo $(echo ${y#)}x) \"" + "a;".repeat(n) + `"; ${C}`;
    assertCommitAt(resync(10), wt);
    const r = growth(pair, resync, { nSmall: 6750, nBig: 27000 });
    assert.ok(r.big < 300, `${resync(27000).length} bytes: ${r.big.toFixed(1)} ms`);
    assert.ok(r.ratio < 8, `recomeço: ${r.small.toFixed(1)} ms -> ${r.big.toFixed(1)} ms`);
    for (const { ast, shape } of shapes) {
      if (ast) assert.notEqual(parserEntries(shape(1000)), null, `AST descartada: ${shape(1).slice(0, 40)}`);
      const g = growth(dirs, shape);
      assert.ok(g.ratio < 8, `${shape(1).slice(0, 40)}: ${g.small.toFixed(1)} ms -> ${g.big.toFixed(1)} ms (x${g.ratio.toFixed(1)})`);
    }
  });
});

describe("#14909: hook", () => {
  it("as formas da #14910 e do ANSI-C com commit no worktree alheio são negadas", () => {
    const tmp = mkdtempSync(join(tmpdir(), "alien-commit-14909-hook-"));
    const git = (args: string[], cwd: string): string => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    try {
      const mainRepo = join(tmp, "main");
      const wtDir = join(tmp, "wt");
      mkdirSync(mainRepo, { recursive: true });
      git(["init", "-q"], mainRepo);
      git(["config", "user.email", "test@example.com"], mainRepo);
      git(["config", "user.name", "Test"], mainRepo);
      writeFileSync(join(mainRepo, "README.md"), "x");
      git(["add", "."], mainRepo);
      git(["commit", "-q", "-m", "init"], mainRepo);
      git(["branch", "develop/fix-14909"], mainRepo);
      git(["worktree", "add", "-q", wtDir, "develop/fix-14909"], mainRepo);
      const toplevel = resolve(git(["rev-parse", "--show-toplevel"], wtDir));
      claimWorktree(toplevel, "sessao-dona", mainRepo, "develop/fix-14909");
      const cmd = `git -C '${wtDir}' commit -m x`;
      const denyReason = (command: string, sessionId: string, env: NodeJS.ProcessEnv = process.env): string | undefined => {
        const res = spawnSync(process.execPath, [HOOK], {
          input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, session_id: sessionId, cwd: mainRepo }),
          encoding: "utf8",
          env,
        });
        const out = (res.stdout ?? "").trim();
        return out ? JSON.parse(out).hookSpecificOutput?.permissionDecisionReason : undefined;
      };
      for (const c of [
        `cat <<E\n$(${cmd})\nE`,
        `cat <<E\n\`${cmd}\`\nE`,
        `echo \${x:-$'\\''} ; echo "\${y:-"'"}$(${cmd})'"`,
        `echo \${a[$i]}; cat <<E\n$(${cmd})\nE`,
        `{ cat <<'E'\n${cmd}\nE\n} | bash`,
      ]) {
        assert.equal(denyReason(c, "outra-sessao"), BLOCK_REASON_CLAIM, c);
        assert.equal(denyReason(c, "sessao-dona"), undefined, c);
      }
      // Import do parser desligado (fallback no processo do hook): as formas
      // que o tokenizador vê seguem negadas para a outra sessão.
      const noParser = { ...process.env, DIARIA_ALIEN_COMMIT_NO_PARSER: "1" };
      for (const c of [cmd, `echo "$(${cmd})"`, `bash <<'E'\n${cmd}\nE`, `echo \${x:-$'\\''} ; echo "\${y:-"'"}$(${cmd})'"`]) {
        assert.equal(denyReason(c, "outra-sessao", noParser), BLOCK_REASON_CLAIM, c);
        assert.equal(denyReason(c, "sessao-dona", noParser), undefined, c);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
