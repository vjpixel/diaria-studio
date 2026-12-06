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
  shellParserLoaded: () => boolean;
  setShellParserForTest: (parse: unknown) => unknown;
  BLOCK_REASON_CLAIM: string;
} = await import(pathToFileURL(HOOK).href);
const { commandHasGitCommit, commitTargetDirs, parserEntries, shellParserLoaded, setShellParserForTest, BLOCK_REASON_CLAIM } =
  hookModule;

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
    assertCommitAt(`cat <<E\n$(${C})\nE`, wt);
    assertCommitAt(`cat <<-E\n\t$(${C})\n\tE`, wt);
    assertCommitAt(`cat <<E\n"\${y}"\n$(${C})\nE`, wt);
    assertCommitAt(`cat <<E\n"\${y/'a'}"\n$(${C})\nE`, wt);
    assertCommitAt(`cat <<E\n${B}\nE`, wt);
    assertCommitAt(`cat <<E\n\`echo a\` $(${C})\nE`, wt);
    // Dentro de `${ … }` do corpo e com texto em volta.
    assertCommitAt(`cat > f <<E\nmsg: \${x:-$(${C})}\nE`, wt);
    // O `cd` da substituição vale só para ela.
    assertCommitAt(`cat <<E\n$(cd ../wt; git commit -m a)\nE`, wt);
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
  it("`$'\\''` dentro de `${ … }` não esconde o commit de depois", () => {
    assertCommitAt(`echo \${x:-$'\\''} ; echo "\${y:-"'"}$(${C})'"`, wt);
    assertCommitAt(`echo \${x:-$'\\''} ; ${C}`, wt);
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

  it("hook em processo próprio, com o import desligado, segue negando", () => {
    const res = spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify({ tool_name: "Bash", tool_input: { command: "echo" }, session_id: "s", cwd: base }),
      encoding: "utf8",
      env: { ...process.env, DIARIA_ALIEN_COMMIT_NO_PARSER: "1" },
    });
    assert.equal(res.status, 0);
    assert.equal(res.stdout.trim(), "");
  });

  it("leitura errada do `unbash` sem erro reportado não muda o diretório", () => {
    // O `unbash` 4.0.3 fecha o `$(` no `)` de `${y#)}` e lê o commit fora da
    // substituição; a conferência do texto descarta essa AST.
    assert.equal(parserEntries("x=$(cd ../wt; echo ${y#)}; git commit -m a)"), null);
    assertCommitAt("x=$(cd ../wt; echo ${y#)}; git commit -m a)", wt);
    assert.equal(parserEntries("echo ${x\ngit commit"), null);
  });

  it("milhares de `<<` ficam só com o tokenizador (o `unbash` é quadrático ali)", () => {
    assert.notEqual(parserEntries("bash " + "<<A ".repeat(2) + `\nx\nA\n${C}`), null);
    assert.equal(parserEntries("bash " + "<<A ".repeat(300) + `\nx\nA\n${C}`), null);
    assertCommitAt("bash " + "<<A ".repeat(2) + `\nx\nA\n${C}`, wt);
  });
});

describe("#14909: semântica da AST", () => {
  it("pipeline, background e função rodam em processo filho", () => {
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
    includes("f() { cd ../wt; }; git commit -m a", base);
    assertCommitAt("f() { git -C ../wt commit -m a; }", wt);
  });

  it("here-string lido por shell é script", () => {
    assertCommitAt(`bash <<< "${C}"`, wt);
    assertNoCommit(`cat <<< "${C}"`);
  });

  it("substituição em `[[ ]]`, `(( ))`, `for`, `case` e redirecionamento", () => {
    assertCommitAt(`[[ -n $(${C}) ]]`, wt);
    assertCommitAt(`(( $(${C}) ))`, wt);
    assertCommitAt(`for i in $(${C}); do :; done`, wt);
    assertCommitAt(`case $(${C}) in *) :;; esac`, wt);
    assertCommitAt(`echo > "$(${C})"`, wt);
    assertCommitAt(`diff <(${C}) f`, wt);
  });
});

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

  /** Diretórios em que o bash rodou `git commit`. */
  function bashCommitDirs(c: string): string[] {
    writeFileSync(marker, "");
    spawnSync("bash", ["-c", c], {
      cwd: baseDir,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      timeout: 5000,
      stdio: ["ignore", "ignore", "ignore"],
    });
    return readFileSync(marker, "utf8").split("\n").filter(Boolean);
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

  it("fuzz diferencial (seed fixa): todo commit que o bash executa é visto", () => {
    const next = rng(14909);
    const pick = <T>(xs: T[]): T => xs[Math.floor(next() * xs.length)];
    let ran = 0;
    for (let k = 0; k < 160; k++) {
      let cmd = pick(COMMITS);
      const depth = 1 + Math.floor(next() * 2);
      for (let d = 0; d < depth; d++) cmd = pick(WRAPS)(cmd);
      cmd = pick(NOISE) + cmd;
      if (bashCommitDirs(cmd).length > 0) ran++;
      assertSeesBash(cmd);
    }
    // O fuzz só vale se boa parte dos casos de fato roda o commit no bash.
    assert.ok(ran > 80, `só ${ran} casos rodaram commit no bash`);
  });
});

describe("#14909: custo", () => {
  /** Menor tempo de `commitTargetDirs(c)` em 5 rodadas, em ms. */
  function minMs(c: string): number {
    let best = Infinity;
    for (let k = 0; k < 5; k++) {
      const t0 = performance.now();
      commitTargetDirs(c, base);
      best = Math.min(best, performance.now() - t0);
    }
    return best;
  }

  it("cresce linear com a AST e o tokenizador juntos (N=1000 vs N=4000, razão < 8)", () => {
    const shapes: ((n: number) => string)[] = [
      (n) => "echo " + "$(echo a) ".repeat(n) + `; ${C}`,
      (n) => "echo " + "$(".repeat(n) + "x" + ")".repeat(n) + `; ${C}`,
      (n) => "echo " + '${x:-"$(echo a)"} '.repeat(n) + `; ${C}`,
      (n) => "echo " + "`echo a` ".repeat(n) + `; ${C}`,
      (n) => "cat " + "<<A ".repeat(n) + `\nx\nA\n${C}`,
      (n) => "cat " + "<<E\n$(echo a)\nE\n".repeat(n) + C,
      (n) => "echo " + '${x:-"${y:-"'.repeat(n) + `; ${C}`,
      (n) => "echo " + '${x:-$(('.repeat(n) + `; ${C}`,
      // Fora daqui: o resíduo citado na #14909, `${x:-"$((` e `${x:-"$(` sem
      // fechar. O `unbash` recusa a forma (erro de sintaxe) em menos de 1 ms,
      // mas o tokenizador, que roda sempre como segunda leitura, segue acima
      // de linear (x8 a x9 para 4× a entrada, ~60 ms com 8000 repetições).
    ];
    for (const shape of shapes) {
      minMs(shape(1000));
      const small = minMs(shape(1000));
      const big = minMs(shape(4000));
      const ratio = big / Math.max(small, 0.5);
      assert.ok(ratio < 8, `${shape(1).slice(0, 40)}: ${small.toFixed(1)} ms -> ${big.toFixed(1)} ms (x${ratio.toFixed(1)})`);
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
      const denyReason = (command: string, sessionId: string): string | undefined => {
        const res = spawnSync(process.execPath, [HOOK], {
          input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, session_id: sessionId, cwd: mainRepo }),
          encoding: "utf8",
        });
        const out = (res.stdout ?? "").trim();
        return out ? JSON.parse(out).hookSpecificOutput?.permissionDecisionReason : undefined;
      };
      for (const c of [`cat <<E\n$(${cmd})\nE`, `cat <<E\n\`${cmd}\`\nE`, `echo \${x:-$'\\''} ; echo "\${y:-"'"}$(${cmd})'"`]) {
        assert.equal(denyReason(c, "outra-sessao"), BLOCK_REASON_CLAIM, c);
        assert.equal(denyReason(c, "sessao-dona"), undefined, c);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
