/**
 * #14870 — resíduos do tokenizador do guard de commit alheio
 * (`.claude/hooks/block-worktree-alien-commit.mjs`) dentro de `$( … )`,
 * achados no self-review e no review pré-merge da PR #14865 (#14812):
 *
 * 1. heredoc com delimitador fora do formato que o regex compartilhado lê
 *    (`<<\EOF`, `<<EOF-1`, `<<"E O"`, `<<E'O'F`): o corpo não saía (ou o fim
 *    não era achado), e um `)` do corpo fechava a `"$( … )"` cedo;
 * 2. comentário `# … )`: o `)` do comentário fechava a substituição;
 * 3. expansão de parâmetro com `)` (`${x#)}`, `${x%)*}`, `${x#(}`): idem, e
 *    fora de substituição o `)` fechava a subshell de um `cd`.
 *
 * Em todos, o `git -C ../wt commit` de depois do trecho ficava fora da
 * checagem (`false []`) ou era julgado no diretório de partida.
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
  normalizeHeredocDelimiters: (command: string) => string;
  BLOCK_REASON_CLAIM: string;
} = await import(pathToFileURL(HOOK).href);
const { commandHasGitCommit, commitTargetDirs, normalizeHeredocDelimiters, BLOCK_REASON_CLAIM } = hookModule;

const base = resolve(tmpdir(), "base-14870");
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

describe("#14870: heredoc, comentário e `${…}` dentro de `$( … )`", () => {
  it("1. heredoc com `)` no corpo não fecha a substituição", () => {
    for (const marker of ["\\EOF", "EOF-1", '"E O"', "E'O'F", "'EOF'", "EOF"]) {
      const delim = marker === "EOF-1" ? "EOF-1" : marker === '"E O"' ? "E O" : "EOF";
      // Entre aspas (o caso da issue) e sem aspas.
      assertCommitAt(`echo "$(cat <<${marker}\nx)\n${delim}\ngit -C ../wt commit -m a)"`, wt);
      assertCommitAt(`x=$(cat <<${marker}\nx)\n${delim}\ngit -C ../wt commit -m a)`, wt);
    }
    // `<<-` com tab, e o fim colado no `)` da substituição.
    assertCommitAt('echo "$(cat <<-\\EOF\n\tx)\n\tEOF\ngit -C ../wt commit -m a)"', wt);
    assertCommitAt('echo "$(cat <<\\EOF\nx)\nEOF)"; git -C ../wt commit -m a', wt);
    // Dois heredocs na mesma linha: os corpos vêm em sequência.
    assertCommitAt('echo "$(cat <<\\A <<B-1\n)\nA\n)\nB-1\ngit -C ../wt commit -m a)"', wt);
  });

  it("1. delimitador fora do formato vira identificador sintético, marcador e fim", () => {
    assert.equal(normalizeHeredocDelimiters("cat <<\\EOF\nx\nEOF"), "cat <<__diaria_hd_14870_0__\nx\n__diaria_hd_14870_0__");
    assert.equal(normalizeHeredocDelimiters("cat <<-\"E O\"\n\tx\n\tE O"), "cat <<-__diaria_hd_14870_0__\n\tx\n\t__diaria_hd_14870_0__");
    // Formato que os helpers já leem fica como está.
    for (const c of ["cat <<EOF\nx\nEOF", "cat <<'EOF'\nx\nEOF", 'cat <<"EOF"\nx\nEOF', "echo $((1<<2))", "cat <<<x"]) {
      assert.equal(normalizeHeredocDelimiters(c), c);
    }
    // Sem fim achado: nada muda (o corpo vai até o fim, como nos helpers).
    assert.equal(normalizeHeredocDelimiters("cat <<\\EOF\nx"), "cat <<\\EOF\nx");
  });

  it("2. comentário com `)` não fecha a substituição", () => {
    assertCommitAt('echo "$(true # a)\n git -C ../wt commit -m a)"', wt);
    assertCommitAt("x=$(true # a)\n git -C ../wt commit -m a)", wt);
    assertCommitAt("echo \"$(echo a # don't )\ngit -C ../wt commit -m a)\"", wt);
    assertCommitAt('echo "$(cat <<EOF # )\nx\nEOF\ngit -C ../wt commit -m a)"', wt);
    assertCommitAt('echo "$(cat <<EOF\nx\nEOF\n# )\ngit -C ../wt commit -m a)"', wt);
    // Fora de substituição, o `)` do comentário não fecha a subshell do `cd`.
    assertCommitAt("(cd ../wt; echo a # )\ngit commit -m a)", wt);
  });

  it("3. expansão de parâmetro com `)` ou `(` não fecha nem abre nada", () => {
    for (const pe of ["${y#)}", "${y%)*}", "${y:-)}", "${y/)/a}", "${y#(}", '"${y:-)}"', "${y:-$(echo ))}"]) {
      assertCommitAt(`echo "$(echo ${pe}; git -C ../wt commit -m a)"`, wt);
      assertCommitAt(`x=$(echo ${pe}; git -C ../wt commit -m a)`, wt);
      assertCommitAt(`(cd ../wt; echo ${pe}; git commit -m a)`, wt);
    }
    // O `cd` de dentro da substituição vale para o commit de dentro.
    assertCommitAt("x=$(cd ../wt; echo ${y#)}; git commit -m a)", wt);
  });

  it("3. substituição dentro de `${…}` continua executada", () => {
    assertCommitAt("echo ${x:-$(git -C ../wt commit -m a)}", wt);
    assertCommitAt("echo ${x:-`git -C ../wt commit -m a`}", wt);
    assertCommitAt('echo "$(echo ${x:-$(git -C ../wt commit -m a)})"', wt);
  });

  it("controles: `#` e `${` que não abrem nada seguem como antes", () => {
    assertCommitAt("x=$(echo $#); git -C ../wt commit -m a", wt);
    assertCommitAt("x=$(echo ${#y}); git -C ../wt commit -m a", wt);
    assertCommitAt("x=$(echo a#b); git -C ../wt commit -m a", wt);
    assertCommitAt('echo "$(echo $(( 1<<2 )) ; git -C ../wt commit -m a)"', wt);
    // `${` sem `}` é erro de sintaxe no bash; o commit da linha seguinte segue visto.
    assertCommitAt("echo ${x\ngit -C ../wt commit -m a", wt);
  });

  it("controles: commits legítimos seguem no mesmo diretório", () => {
    assertCommitAt("git commit -m a", [base]);
    assertCommitAt('git commit -m "fix #1"', [base]);
    assertCommitAt("git commit -m fix #123", [base]);
    assertCommitAt("git commit -F - <<'MSG'\nfix: don't (x)\nMSG", [base]);
    assertCommitAt("git commit -F - <<\\MSG\nfix: don't (x)\nMSG", [base]);
    assertCommitAt('git commit -m "$(cat <<\\EOF\nfix: x (y)\nEOF\n)"', [base]);
    assertCommitAt("git commit -m ${MSG:-x}", [base]);
    // Heredoc que alimenta shell, com delimitador fora do formato: o corpo é comando.
    assertCommitAt("bash <<\\EOF\ngit -C ../wt commit -m a\nEOF", wt);
    assertCommitAt("bash <<\\EOF\ncd ../wt\nEOF\ngit commit -m a", [base]);
  });

  it("controles: o que não é commit continua não sendo", () => {
    for (const c of [
      "x=$(cat <<\\EOF\n)\nEOF\necho git commit)",
      "x=$(echo a # git commit )\n)",
      "# git commit",
      "echo a # ; git commit",
      "cat <<\\EOF\ngit -C ../wt commit\nEOF",
      "cat <<EOF-1\ngit commit\nEOF-1",
      "echo ${x#git commit}",
    ]) {
      assert.equal(commandHasGitCommit(c), false, JSON.stringify(c));
    }
  });

  it("custo linear: `${` sem fim repetido e muitos marcadores de heredoc", () => {
    for (const c of [
      "echo " + "${".repeat(20000) + "; git -C ../wt commit",
      'echo "$(' + "${".repeat(20000) + ' git commit)"',
      "cat " + "<<\\E".repeat(5000) + "\nx\n",
    ]) {
      const t0 = performance.now();
      commandHasGitCommit(c);
      const ms = performance.now() - t0;
      assert.ok(ms < 500, `${ms.toFixed(0)} ms`);
    }
  });

  it("hook: as formas da issue com commit no worktree alheio são negadas", () => {
    const tmp = mkdtempSync(join(tmpdir(), "alien-commit-14870-"));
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
      git(["branch", "develop/fix-14870"], mainRepo);
      git(["worktree", "add", "-q", wtDir, "develop/fix-14870"], mainRepo);
      const toplevel = resolve(git(["rev-parse", "--show-toplevel"], wtDir));
      claimWorktree(toplevel, "sessao-dona", mainRepo, "develop/fix-14870");
      const cases = [
        `echo "$(cat <<\\EOF\nx)\nEOF\ngit -C '${wtDir}' commit -m x)"`,
        `echo "$(true # a)\n git -C '${wtDir}' commit -m x)"`,
        `echo "$(echo \${y#)}; git -C '${wtDir}' commit -m x)"`,
        `(cd '${wtDir}'; echo \${y#)}; git commit -m x)`,
      ];
      for (const c of cases) {
        assert.equal(denyReason(c, mainRepo, "outra-sessao"), BLOCK_REASON_CLAIM, c);
        assert.equal(denyReason(c, mainRepo, "sessao-dona"), undefined, c);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
