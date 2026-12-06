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
  BLOCK_REASON_CLAIM: string;
} = await import(pathToFileURL(HOOK).href);
const { commandHasGitCommit, commitTargetDirs, neutralizeQuotedHeredocMarkers, splitHeredocCloseParen, BLOCK_REASON_CLAIM } =
  hookModule;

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
    const N = 4000;
    for (const c of [
      "cat " + "<<\\A ".repeat(N) + "\nx\nA\ngit -C ../wt commit -m a",
      "cat " + "<<A ".repeat(N) + "\nx\nA\ngit -C ../wt commit -m a",
      "cat " + Array.from({ length: N }, (_, i) => `<<A${i} `).join("") + "\nx\nA0\ngit -C ../wt commit -m a",
      "bash " + "<<A ".repeat(N) + "\nx\nA\ngit -C ../wt commit -m a",
      'echo "' + "<<\\A ".repeat(N) + '"\ngit -C ../wt commit -m a\nA',
      "echo " + "$((1<<2)) ".repeat(N) + "\ngit -C ../wt commit -m a",
    ]) {
      const t0 = performance.now();
      commitTargetDirs(c, base);
      const ms = performance.now() - t0;
      // ~20-40 ms locais; o teto folgado é contra o caminho quadrático (~4 s).
      assert.ok(ms < 500, `${ms.toFixed(0)} ms para ${JSON.stringify(c.slice(0, 30))}`);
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
