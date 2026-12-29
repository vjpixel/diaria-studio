/**
 * #14876 — resíduos do tokenizador do guard de commit alheio
 * (`.claude/hooks/block-worktree-alien-commit.mjs`), anotados no self-review e
 * no review pré-merge da PR #14875 (#14870):
 *
 * 1. `<<` entre aspas (`echo "use <<\X here"`), de comentário, de `${ … }` ou
 *    escapado era lido como marcador de heredoc: com uma linha `X` mais
 *    adiante, tudo entre as duas sumia da checagem, inclusive um
 *    `git -C ../wt commit`;
 * 2. custo quadrático com milhares de marcadores na mesma linha
 *    (`keepShellHeredocBodies`, `insideArithmetic` por marcador,
 *    `splitHeredocCloseParen` por delimitador distinto): 4000 `<<A` levavam
 *    ~4 s, e o hook roda em todo comando Bash.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { claimWorktree } from "../scripts/lib/session-registry.ts";

const REPO = resolve(fileURLToPath(new URL("..", import.meta.url)));
const HOOK = join(REPO, ".claude", "hooks", "block-worktree-alien-commit.mjs");
// Import dinâmico por URL: o hook é `.mjs` sem declaração de tipos (TS7016).
const hookModule: {
  commandHasGitCommit: (command: string) => boolean;
  commitTargetDirs: (command: string, baseCwd: string, platform?: string) => string[];
  neutralizeQuotedHeredocMarkers: (command: string) => string;
  splitHeredocCloseParen: (command: string) => string;
  arithmeticProbe: (text: string) => (index: number) => boolean;
  insideArithmetic: (command: string, index: number) => boolean;
  BLOCK_REASON_CLAIM: string;
} = await import(pathToFileURL(HOOK).href);
const {
  commandHasGitCommit,
  commitTargetDirs,
  neutralizeQuotedHeredocMarkers,
  splitHeredocCloseParen,
  arithmeticProbe,
  insideArithmetic,
  BLOCK_REASON_CLAIM,
} = hookModule;

const base = resolve(tmpdir(), "base-14876");
const wt = [resolve(base, "../wt")];

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function denyReason(command: string, cwd: string, sessionId: string): string | undefined {
  const res = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, session_id: sessionId, cwd }),
    encoding: "utf8",
  });
  const out = (res.stdout ?? "").trim();
  return out ? JSON.parse(out).hookSpecificOutput?.permissionDecisionReason : undefined;
}

function assertCommitAt(c: string, dirs: string[]): void {
  assert.equal(commandHasGitCommit(c), true, JSON.stringify(c));
  assert.deepEqual(commitTargetDirs(c, base), dirs, JSON.stringify(c));
}

/** Os três marcadores da issue, com o delimitador que o bash leria. */
const MARKERS = ["X", "\\X", "'X'"];

describe("#14876: `<<` que o bash não lê como heredoc", () => {
  it("1. entre aspas duplas: o commit entre a linha e o `X` é visto", () => {
    for (const mk of MARKERS) {
      assertCommitAt(`echo "use <<${mk} here"\ngit -C ../wt commit -m a\nX`, wt);
      assertCommitAt(`echo "use <<-${mk} here"\ngit -C ../wt commit -m a\n\tX`, wt);
    }
  });

  it("1. entre aspas simples, `$'…'`, `${ … }`, comentário e escapado", () => {
    for (const mk of MARKERS) {
      assertCommitAt(`echo 'use <<${mk} here'\ngit -C ../wt commit -m a\nX`, wt);
      assertCommitAt(`echo $'use <<${mk} here'\ngit -C ../wt commit -m a\nX`, wt);
      assertCommitAt(`echo \${y:-<<${mk}}\ngit -C ../wt commit -m a\nX`, wt);
      assertCommitAt(`echo a # use <<${mk}\ngit -C ../wt commit -m a\nX`, wt);
    }
    // `\<<X`: o 1º `<` é literal, `<X` é redireção.
    assertCommitAt("echo \\<<X\ngit -C ../wt commit -m a\nX", wt);
  });

  it("1. aspas dentro de `$( … )` dentro de aspas", () => {
    for (const mk of MARKERS) {
      assertCommitAt(`echo "$(echo "<<${mk}")"\ngit -C ../wt commit -m a\nX`, wt);
      assertCommitAt(`echo "$(echo '<<${mk}')"; git -C ../wt commit -m a\nX`, wt);
    }
  });

  it("1. marcador citado não esconde o commit nem tira o heredoc real de depois", () => {
    // O `<<Y` de verdade continua lido: o corpo dele é dado.
    const c = 'echo "<<X" && cat <<Y\ngit -C ../wt commit -m a\nY\ngit commit -m b\nX';
    assertCommitAt(c, [base]);
    // Dentro do corpo de heredoc de shell (que é comando), vale o mesmo.
    assertCommitAt('bash <<X\necho "<<Y"\ngit -C ../wt commit -m a\nY\nX', wt);
  });

  it("quebra só os `<<` citados, nunca o marcador real", () => {
    assert.equal(neutralizeQuotedHeredocMarkers('echo "<<X"'), 'echo "<\x01<X"');
    assert.equal(neutralizeQuotedHeredocMarkers("echo '<<<X'"), "echo '<\x01<\x01<X'");
    assert.equal(neutralizeQuotedHeredocMarkers("echo \\<<X"), "echo \\<\x01<X");
    for (const c of [
      "cat <<X\nbody\nX",
      "cat <<'X'\nit's \"<<Y\"\nX",
      'git commit -m "$(cat <<\'EOF\'\nmsg\nEOF\n)"',
      "echo $((1<<2))",
      "((a = 1 << 2))",
      "cat <<<x",
      "echo \\<<<X",
      // Aspa sem par: nada muda (na dúvida, o comportamento de antes).
      'echo "<<X',
      "echo '<<X",
    ]) {
      assert.equal(neutralizeQuotedHeredocMarkers(c), c, JSON.stringify(c));
    }
  });

  it("controles: heredoc de verdade segue funcionando", () => {
    // O padrão das rodadas: mensagem de commit por heredoc dentro de "$( … )".
    assertCommitAt("git -C ../wt commit -m \"$(cat <<'EOF'\nfix: don't break (x) <<Y \"q\"\nEOF\n)\"", wt);
    assertCommitAt('git -C ../wt commit -m "$(cat <<EOF\nmsg\nEOF\n)"', wt);
    assertCommitAt("git commit -m \"$(cat <<'EOF'\nfix: x\nEOF\n)\"", [base]);
    assertCommitAt("cat > /tmp/m <<'EOF'\nfix: don't\nEOF\ngit -C ../wt commit -F /tmp/m", wt);
    // Corpo de shell é comando; corpo de dado, não.
    assertCommitAt("bash <<X\ngit -C ../wt commit -m a\nX", wt);
    assert.equal(commandHasGitCommit("cat <<X\ngit -C ../wt commit -m a\nX"), false);
    assert.equal(commandHasGitCommit("cat <<'X'\necho \"<<Y\"\ngit commit\nX"), false);
    // `case` dentro de `$( … )` entre aspas, com heredoc de `)` no corpo.
    assertCommitAt('echo "$(case x in a) cat <<EOF\n)\nEOF\n;; esac)"; git -C ../wt commit -m a', wt);
    // Aritmética não é heredoc.
    assertCommitAt("echo $((1<<2))\ngit -C ../wt commit -m a", wt);
  });

  it("splitHeredocCloseParen: uma passada dá o mesmo resultado de antes", () => {
    assert.equal(splitHeredocCloseParen("x=$(cat <<EOF\nb\nEOF)\n"), "x=$(cat <<EOF\nb\nEOF\n)\n");
    assert.equal(splitHeredocCloseParen("x=$(cat <<-EOF\nb\n\tEOF )\n"), "x=$(cat <<-EOF\nb\n\tEOF\n)\n");
    // Sem `-`, fim recuado não é fim; palavra que não é delimitador fica.
    assert.equal(splitHeredocCloseParen("x=$(cat <<EOF\nb\n\tEOF)\n"), "x=$(cat <<EOF\nb\n\tEOF)\n");
    assert.equal(splitHeredocCloseParen("x=$(cat <<EOF\nEOFX)\n"), "x=$(cat <<EOF\nEOFX)\n");
  });

  it("2. custo linear com milhares de marcadores na mesma linha", () => {
    /** `[construtor por N, resultado esperado]`. */
    const cases: Array<[(n: number) => string, string[]]> = [
      [(n) => "cat " + "<<\\A ".repeat(n) + "\nx\nA\ngit -C ../wt commit -m a", wt],
      [(n) => "cat " + "<<A ".repeat(n) + "\nx\nA\ngit -C ../wt commit -m a", []],
      [(n) => "cat " + Array.from({ length: n }, (_, i) => `<<A${i} `).join("") + "\nx\nA0\ngit -C ../wt commit -m a", []],
      // #14909: com vários heredocs no stdin vale o ÚLTIMO, que aqui não tem
      // terminador e vai até o fim, e o bash executa `git -C ../wt commit -m
      // a` (conferido no bash 5.3 com um `git` falso no PATH). Com poucos
      // marcadores a AST lê isso (teste da #14909); com milhares, acima do
      // teto de `<<` da AST (`MAX_AST_HEREDOCS`, o `unbash` fica quadrático),
      // só o tokenizador lê, e ele não vê o commit, como antes.
      [(n) => "bash " + "<<A ".repeat(n) + "\nx\nA\ngit -C ../wt commit -m a", []],
      [(n) => 'echo "' + "<<\\A ".repeat(n) + '"\ngit -C ../wt commit -m a\nA', wt],
      [(n) => "echo " + "$((1<<2)) ".repeat(n) + "\ngit -C ../wt commit -m a", wt],
    ];
    /** Melhor de 3 (o 1º roda também aquece o JIT). */
    const time = (c: string): number => {
      let best = Infinity;
      for (let k = 0; k < 3; k++) {
        // Texto diferente a cada rodada: o memo de uma entrada do hook
        // (#14913) não pode responder pela 2ª rodada.
        const fresh = c + " ".repeat(k + 1);
        const t0 = performance.now();
        commitTargetDirs(fresh, base);
        best = Math.min(best, performance.now() - t0);
      }
      return best;
    };
    for (const [make, expected] of cases) {
      const small = make(1000);
      const big = make(4000);
      assert.deepEqual(commitTargetDirs(big, base), expected, JSON.stringify(big.slice(0, 30)));
      const tSmall = time(small);
      const tBig = time(big);
      // 4× a entrada: linear dá razão ~4, quadrático ~16 (4000 marcadores
      // levavam ~4 s). Abaixo de 1 s a razão é ruído: o linear chegou a ~250 ms
      // com a máquina ocupada, 4× menos que o piso e o quadrático (#17869).
      assert.ok(
        tBig < 1000 || tBig < 8 * tSmall,
        `${tSmall.toFixed(1)} ms (N=1000) → ${tBig.toFixed(1)} ms (N=4000) para ${JSON.stringify(big.slice(0, 30))}`,
      );
    }
  });

  it("corpo de heredoc real é pulado: o `'` dele não abre aspa", () => {
    const C = "git -C ../wt commit -m a";
    assertCommitAt(`cat <<E\nit's\nE\necho "<<X"\n${C}\nX`, wt);
    // `<<-`: o fim recuado por tab fecha.
    assertCommitAt(`cat <<-E\n\tit's\n\tE\necho "<<X"\n${C}\nX`, wt);
    // Dois heredocs na mesma linha: o corpo do 2º também é dado.
    assertCommitAt(`cat <<A <<B\nx\nA\nit's\nB\necho "<<X"\n${C}\nX`, wt);
    // `EOF)` colado no fecho de `"$( … )"`.
    assertCommitAt(`x="$(cat <<EOF\nit's\nEOF)"; echo "<<X"\n${C}\nX`, wt);
    // `#` no meio da palavra não abre comentário: o heredoc real segue lido.
    assertCommitAt(`echo a#b <<E\nit's\nE\necho "<<X"\n${C}\nX`, wt);
  });

  it("`$'…'` com `\\'` e `\\<<X` dentro de aspas duplas", () => {
    const C = "git -C ../wt commit -m a";
    assertCommitAt(`echo $'it\\'s <<X'\n${C}\nX`, wt);
    assertCommitAt(`echo "\\<<X"\n${C}\nX`, wt);
  });

  it("`case` dentro de `\"$( … )\"`: o `)` do padrão não fecha a substituição", () => {
    const C = "git -C ../wt commit -m a";
    // Com o `case` perdido, o `a)` fecharia a `$(`, o `'` viraria literal e
    // o `"` de dentro fecharia as aspas de fora.
    assertCommitAt(`x="$(true; case y in a) echo '"';; esac)"; echo "<<X"\n${C}\nX`, wt);
    assertCommitAt(`x="$(if true; then case y in a) echo '"';; esac; fi)"; echo "<<X"\n${C}\nX`, wt);
    assertCommitAt(`x="$(case y in (a) echo '"';; esac)"; echo "<<X"\n${C}\nX`, wt);
    // `case` fora da posição de comando é palavra comum.
    assertCommitAt(`x="$(echo case a; echo '"')"; echo "<<X"\n${C}\nX`, wt);
    // Crase no nível de comando.
    assertCommitAt("x=`echo ')'`; echo \"<<X\"\n" + C + "\nX", wt);
  });

  it("`<<` quebrado antes de uma aspa sem par continua quebrado", () => {
    const C = "git -C ../wt commit -m a";
    assertCommitAt(`echo "<<X"\n${C}\nX\necho 'oops`, wt);
    assertCommitAt(`echo "<<X"\n${C}\nX\necho "oops`, wt);
    assert.equal(neutralizeQuotedHeredocMarkers(`echo "<<X"; echo 'a`), `echo "<\x01<X"; echo 'a`);
    assert.equal(neutralizeQuotedHeredocMarkers(`echo "<<X"; echo "a <<Y`), `echo "<\x01<X"; echo "a <<Y`);
  });

  // Review da PR #14883, F1: o `'` de `"${ … }"` engolia o heredoc real
  // seguinte e o commit sumia. A premissa de lá ("o `'` é literal") estava
  // errada para a delimitação (#14908 F2): no bash 5.3 o `'…'` de dentro de
  // `"${ … }"` delimita como aspa, e as expectativas abaixo foram conferidas
  // no bash real com um `git` falso no PATH.
  it("F1: `'` dentro de `\"${ … }\"` não esconde o commit seguinte", () => {
    // bash: `'}'` é aspa, `s}` fecha o `${`; o heredoc e o commit rodam.
    assertCommitAt(`echo "\${MSG:-it'}'s}" ; cat > f <<'EOF'\nit's {fine} "ok"\nEOF\ngit -C ../wt commit -m y`, wt);
    // bash: o `'` de `don't` abre aspa que nunca fecha, erro de sintaxe e
    // nada roda. O guard detecta assim mesmo (lado conservador, aceito).
    assertCommitAt(`echo "\${MSG:-don't}" ; cat > f <<'EOF'\nit's {fine} "ok"\nEOF\ngit -C ../wt commit -m y`, wt);
    // bash: `'s}"; cat <<X\nit'` é a aspa; o commit roda.
    assertCommitAt(`echo "\${x:-it's}"; cat <<X\nit's}"\nX\ngit -C ../wt commit -m y`, wt);
    // Fora de aspas duplas o `'` de `${ … }` segue abrindo aspa.
    assertCommitAt(`echo \${x:-'a<<X'}\nX\ngit -C ../wt commit -m z`, wt);
  });

  // F2: `$'…'` só é ANSI-C com o `$` livre; `\$'` e `$$'` abrem aspa simples
  // comum, onde `\'` fecha.
  it("F2: `\\$'` e `$$'` não são ANSI-C", () => {
    assertCommitAt(`echo \\$'a\\'; cat <<X\nit's\nX\ngit -C ../wt commit -m y`, wt);
    assertCommitAt(`echo $$'a\\'; cat <<A\nit's\nA\ngit -C ../wt commit -m z # '`, wt);
    // ANSI-C de verdade: `\'` não fecha.
    assertCommitAt(`echo $'a\\'b' <<X\nX\ngit -C ../wt commit -m z`, wt);
    assertCommitAt(`echo $$$'use <<X here'\ngit -C ../wt commit -m a\nX`, wt);
  });

  it("`arithmeticProbe` responde igual a `insideArithmetic` em todo índice", () => {
    const strings = [
      "echo $((1<<2)) <<X\nX",
      "((a<<b)) ; cat <<A\n((x\ny))<<B))",
      "(((a<<1)))<<X (( ))<<Y\n)) ((<<Z",
      "a((b))c((d<<e\n<<f))g)))((((h",
      "\n\n((\n))\n(((\n)))",
      ")(()((()))(",
    ];
    // Entradas geradas (PRNG com semente fixa: falha reproduzível).
    let seed = 14883;
    const rand = (k: number): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      // Bits altos: os baixos de uma LCG módulo 2^31 têm período curto.
      return (seed >>> 16) % k;
    };
    const ALPHABET = ["(", ")", "((", "))", "\n", "<<", "a", " "];
    for (let s = 0; s < 300; s++) {
      strings.push(Array.from({ length: 1 + rand(24) }, () => ALPHABET[rand(ALPHABET.length)]).join(""));
    }
    for (const s of strings) {
      const probe = arithmeticProbe(s);
      for (let i = 0; i <= s.length; i++) {
        assert.equal(probe(i), insideArithmetic(s, i), `${JSON.stringify(s)} @ ${i}`);
      }
    }
  });

  it("hook: `<<` citado não esconde o commit no worktree alheio", () => {
    const tmp = mkdtempSync(join(tmpdir(), "alien-commit-14876-"));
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
      git(["branch", "develop/fix-14876"], mainRepo);
      git(["worktree", "add", "-q", wtDir, "develop/fix-14876"], mainRepo);
      const toplevel = resolve(git(["rev-parse", "--show-toplevel"], wtDir));
      claimWorktree(toplevel, "sessao-dona", mainRepo, "develop/fix-14876");
      for (const mk of MARKERS) {
        const c = `echo "use <<${mk} here"\ngit -C '${wtDir}' commit -m x\nX`;
        assert.equal(denyReason(c, mainRepo, "outra-sessao"), BLOCK_REASON_CLAIM, c);
        assert.equal(denyReason(c, mainRepo, "sessao-dona"), undefined, c);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
