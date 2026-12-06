/**
 * #14812 — resíduos do tokenizador do guard de commit alheio
 * (`.claude/hooks/block-worktree-alien-commit.mjs`), reproduzidos no review
 * consolidado de 05/12 com `commandHasGitCommit`/`commitTargetDirs`:
 *
 * 1. `case` dentro de `"$( … )"`: o `)` do padrão fechava a substituição
 *    cedo em `skipCommandSubst` (`false []`);
 * 2. `esac` colado ao `|`: o contexto de `case` era lido antes do `esac`
 *    fechar o `case`, e o pipe virava alternativa de padrão (`false []`);
 * 3. `case` aninhado fechado com `esac;;`: o `;;` do `case` de fora não era
 *    reconhecido, e o `)` do ramo seguinte fechava a subshell (o `cd` se
 *    perdia, `["/base"]`);
 * 4. `time -p case` e `coproc case`: fora de `CASE_PREFIX_WORDS`, o `)` do
 *    padrão fechava a subshell (`["/base"]`);
 * 5. `git -C $(pwd) commit` sem aspas: o `(` cortava o segmento e o commit
 *    não era visto. Agora é commit, e o alvo indeterminado volta ao
 *    diretório de partida, como `-C "$(pwd)"` e `-C "$VAR"` já faziam.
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
  BLOCK_REASON_CLAIM: string;
} = await import(pathToFileURL(HOOK).href);
const { commandHasGitCommit, commitTargetDirs, BLOCK_REASON_CLAIM } = hookModule;

const base = resolve(tmpdir(), "base-14812");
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

describe("#14812: resíduos do tokenizador", () => {
  it("1. `case` dentro de `\"$( … )\"` não fecha a substituição no `)` do padrão", () => {
    assertCommitAt('echo "$(case x in a) echo;; esac; git -C ../wt commit)"', wt);
    assertCommitAt('echo "$(case x in a) git -C ../wt commit;; esac)"', wt);
    assertCommitAt('echo "$(case x in (a) :;; b|c) git -C ../wt commit;; esac)"', wt);
    assertCommitAt('echo "$(case x in a) case y in b) :;; esac;; esac; git -C ../wt commit)"', wt);
    assertCommitAt('echo "$(time -p case x in a) :;; esac; git -C ../wt commit)"', wt);
    // `case`/`esac` como argumento não abre nem fecha `case`.
    assertCommitAt('echo "$(echo case; git -C ../wt commit)"', wt);
    assertCommitAt('echo "$(echo esac; git -C ../wt commit)"', wt);
    // `cd` de fora vale dentro.
    assertCommitAt('cd ../wt && echo "$(case x in a) git commit;; esac)"', wt);
  });

  it("2. `esac` colado ao `|` fecha o `case`, e o pipe é pipe", () => {
    assertCommitAt("case x in a) :;; esac|git -C ../wt commit", wt);
    assertCommitAt("case x in a) :;; esac||git -C ../wt commit", wt);
    assertCommitAt("case x in a) :;; esac&&git -C ../wt commit", wt);
    assertCommitAt("case x in a) :;; esac&git -C ../wt commit", wt);
    assertCommitAt("(cd ../wt; case x in a) :;; esac|git commit)", wt);
  });

  it("3. `case` aninhado fechado com `esac;;` mantém o `case` de fora no lugar", () => {
    assertCommitAt("(cd ../wt; case x in a) case y in b) :;; esac;; c) git commit;; esac)", wt);
    assertCommitAt("(cd ../wt; case x in a) case y in b) :;; esac;& c) git commit;; esac)", wt);
    assertCommitAt("(cd ../wt; case x in a) case y in b) :;; esac;;& c) git commit;; esac)", wt);
    // A subshell ainda fecha no fim, e o commit de fora volta ao de partida.
    assertCommitAt("(cd ../wt; case x in a) case y in b) :;; esac;; c) :;; esac); git commit", [base]);
  });

  it("4. `time -p` e `coproc` antes de `case` deixam o `case` na posição de comando", () => {
    assertCommitAt("(cd ../wt; time -p case x in a) git commit;; esac)", wt);
    assertCommitAt("(cd ../wt; time -p -- case x in a) git commit;; esac)", wt);
    assertCommitAt("(cd ../wt; coproc case x in a) git commit;; esac)", wt);
    assertCommitAt("(cd ../wt; ! time -p case x in a) git commit;; esac)", wt);
    // `coproc NOME case …`: o NOME antes do `case` (review da PR #14865).
    assertCommitAt("(cd ../wt; coproc C case x in a) git commit;; esac)", wt);
    assertCommitAt('(cd ../wt; echo "$(coproc C case x in a) :;; esac)"; git commit)', wt);
  });

  it("6. `$(` aninhado fundo não estoura a pilha e o commit de antes segue visto", () => {
    // Antes: ~4000 níveis davam `RangeError`, o `runHook` capturava e
    // PERMITIA o comando, com o `git -C ../wt commit` do início junto.
    for (const n of [4000, 5000]) {
      const nested = "$(".repeat(n) + "x" + ")".repeat(n);
      assertCommitAt(`git -C ../wt commit -m x; echo ${nested}`, wt);
      assertCommitAt(`git -C ../wt commit -m x; echo "${nested}"`, wt);
    }
    // Dentro do teto, o commit no fundo da substituição continua visto.
    assertCommitAt(`echo ${"$(".repeat(10)}git -C ../wt commit${")".repeat(10)}`, wt);
  });

  it("7. `$(` não fechado repetido não tem custo quadrático", () => {
    for (const c of ["git commit " + "$(a ".repeat(5000), 'git commit "' + "$(a ".repeat(5000)]) {
      const t0 = performance.now();
      assertCommitAt(c, [base]);
      const ms = performance.now() - t0;
      // Antes: ~4,3 s na branch da PR; 11 ms no master.
      assert.ok(ms < 200, `${ms.toFixed(0)} ms`);
    }
  });

  it("5. `git -C $(…) commit` sem aspas é commit, no diretório de partida", () => {
    assertCommitAt("git -C $(pwd) commit", [base]);
    assertCommitAt("git -C $(pwd) commit -m x", [base]);
    assertCommitAt("git -C $(git rev-parse --show-toplevel) commit -m x", [base]);
    // Igual à forma entre aspas, que já era lida assim.
    assertCommitAt('git -C "$(pwd)" commit', [base]);
    // O `cd` de dentro da substituição não vaza para o commit.
    assertCommitAt("git -C $(cd ../wt; pwd) commit", [base]);
    // O commit dentro da substituição sem aspas continua visto (#14807).
    assertCommitAt("echo $(git -C ../wt commit -m x)", wt);
    assertCommitAt("x=$(cd ../wt; git commit -m x)", wt);
  });

  it("controle: `(cd ../wt; case x in a) git commit;; esac)` segue no worktree", () => {
    assertCommitAt("(cd ../wt; case x in a) git commit;; esac)", wt);
  });

  it("controles: commits legítimos com substituição seguem no mesmo diretório", () => {
    assertCommitAt('git commit -m "$(cat msg)"', [base]);
    assertCommitAt("git commit -m $(cat msg)", [base]);
    assertCommitAt("x=$(git rev-parse HEAD) && git commit -m x", [base]);
    assertCommitAt("git commit -m \"$(printf 'fix (case a) esac')\"", [base]);
    assertCommitAt('git -C ../wt commit -m "$(echo a) b"', wt);
    assertCommitAt("git -C ../wt commit -m $(echo a)", wt);
    assertCommitAt("git commit -F - <<'EOF'\ncase x in a) b\nEOF", [base]);
    assertCommitAt('git commit -m "$(cat <<\'EOF\'\nfix: x (y)\nEOF\n)"', [base]);
  });

  it("controles: o que não é commit continua não sendo", () => {
    for (const c of [
      'echo "$(case x in a) echo commit;; esac)"',
      "case x in a) :;; esac|grep commit",
      "echo $(echo git commit)",
      "git -C $(pwd) status",
      "git -C $(pwd) log -m commit",
      "echo $((1 + 2)) commit",
      "echo '$(git commit)'",
    ]) {
      assert.equal(commandHasGitCommit(c), false, JSON.stringify(c));
    }
  });

  it("hook: as formas da issue com commit no worktree alheio são negadas", () => {
    const tmp = mkdtempSync(join(tmpdir(), "alien-commit-14812-"));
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
      git(["branch", "develop/fix-14812"], mainRepo);
      git(["worktree", "add", "-q", wtDir, "develop/fix-14812"], mainRepo);
      const toplevel = resolve(git(["rev-parse", "--show-toplevel"], wtDir));
      claimWorktree(toplevel, "sessao-dona", mainRepo, "develop/fix-14812");
      const cases: Array<[string, string]> = [
        [`echo "$(case x in a) echo;; esac; git -C '${wtDir}' commit -m x)"`, mainRepo],
        [`case x in a) :;; esac|git -C '${wtDir}' commit -m x`, mainRepo],
        [`(cd '${wtDir}'; case x in a) case y in b) :;; esac;; c) git commit -m x;; esac)`, mainRepo],
        [`(cd '${wtDir}'; time -p case x in a) git commit -m x;; esac)`, mainRepo],
        // 5: alvo indeterminado é julgado no diretório de partida, aqui o worktree.
        ["git -C $(pwd) commit -m x", wtDir],
      ];
      for (const [c, cwd] of cases) {
        assert.equal(denyReason(c, cwd, "outra-sessao"), BLOCK_REASON_CLAIM, c);
        assert.equal(denyReason(c, cwd, "sessao-dona"), undefined, c);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
