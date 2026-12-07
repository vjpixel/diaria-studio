/**
 * #14674 — atribuição `NOME=valor` no meio das opções do `sudo`
 * (`.claude/hooks/block-worktree-alien-commit.mjs`, `LOCAL_GIT_WRAPPERS`).
 *
 * No laço do `parse_args.c` do sudo, palavra que o getopt não lê como opção,
 * não começa com `/` e contém `=` (`is_envar`) entra no ambiente, e a leitura
 * de opções continua. O hook parava no primeiro argumento que não era opção:
 * `sudo X=1 -c x git -C ../wt commit` e `sudo a-b=1 git -C ../wt commit`
 * saíam `commandHasGitCommit false` e o commit alheio passava.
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

const base = resolve(tmpdir(), "base-14674");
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

describe("#14674: sudo com NOME=valor antes das opções", () => {
  it("os dois casos da issue são commit no worktree", () => {
    for (const c of [
      "sudo X=1 -c x git -C ../wt commit -m x",
      "sudo a-b=1 git -C ../wt commit -m x",
    ]) {
      assert.equal(commandHasGitCommit(c), true, c);
      assert.deepEqual(commitTargetDirs(c, base), wt, c);
    }
  });

  it("variações: várias atribuições, intercaladas com opções, e `-D` depois delas", () => {
    for (const c of [
      "sudo X=1 Y=2 git -C ../wt commit -m x",
      "sudo -u root X=1 -c x git -C ../wt commit -m x",
      "sudo X=a=b -E git -C ../wt commit -m x",
      "sudo 1x=y git -C ../wt commit -m x",
      "sudo X=1 -D .. git -C wt commit -m x",
      "npx tsx scripts/x.ts -- sudo a-b=1 git -C ../wt commit -m x",
    ]) {
      assert.equal(commandHasGitCommit(c), true, c);
      assert.deepEqual(commitTargetDirs(c, base), wt, c);
    }
  });

  it("palavra com `/` inicial ou sem `=` é o comando, não ambiente", () => {
    // `/usr/bin/x=y` não é `is_envar`: vira o comando repassado e nenhum git roda.
    assert.equal(commandHasGitCommit("sudo /usr/bin/x=y git -C ../wt commit -m x"), false);
    assert.equal(commandHasGitCommit("sudo foo git -C ../wt commit -m x"), false);
  });

  it("depois de `--` acabou a leitura de ambiente (got_end_of_args)", () => {
    // `a-b=1` depois de `--` é o comando repassado; o git não roda.
    assert.equal(commandHasGitCommit("sudo -- a-b=1 git -C ../wt commit -m x"), false);
  });

  it("#14781: `NOME=valor` depois de `--` é o comando, não ambiente", () => {
    // Casos da issue: no sudo real `X=1` vira o executável e nenhum git roda.
    for (const c of [
      "sudo -- X=1 git -C ../wt commit -m x",
      "sudo -u root -- X=1 git commit -m x",
      "sudo -u root -- X=1 Y=2 git -C ../wt commit -m x",
      "npx tsx scripts/x.ts -- sudo -- X=1 git -C ../wt commit -m x",
    ]) {
      assert.equal(commandHasGitCommit(c), false, c);
      assert.deepEqual(commitTargetDirs(c, base), [], c);
    }
    // Controle: sem `--`, a atribuição entra no ambiente e o git roda (#14674).
    assert.equal(commandHasGitCommit("sudo X=1 git commit -m x"), true);
    assert.equal(commandHasGitCommit("sudo X=1 -- git -C ../wt commit -m x"), true);
    assert.deepEqual(commitTargetDirs("sudo X=1 -- git -C ../wt commit -m x", base), wt);
    // Controle: `--` seguido do git direto continua sendo commit.
    assert.equal(commandHasGitCommit("sudo -u root -- git -C ../wt commit -m x"), true);
  });

  it("`-h NOME=valor` não consome a atribuição como host, também com `-` no nome", () => {
    assert.equal(commandHasGitCommit("sudo -h a-b=1 git -C ../wt commit -m x"), true);
    assert.deepEqual(commitTargetDirs("sudo -h a-b=1 git -C ../wt commit -m x", base), wt);
  });

  it("wrapper sem `envAssignments` (doas, nohup) segue parando na 1ª palavra", () => {
    assert.equal(commandHasGitCommit("nohup a-b=1 git -C ../wt commit -m x"), false);
  });

  it("#14794: `NOME=valor` logo depois de um wrapper que é programa é o comando, nenhum git roda", () => {
    // Casos da issue e os demais wrappers locais: `nohup`/`timeout`/`nice`/
    // `stdbuf`/`setsid`/`doas` fazem execvp de `X=1`; o builtin `exec` sai
    // `exec: X=1: not found` (a atribuição só é lida antes do nome do comando).
    for (const c of [
      "nohup X=1 git commit -m x",
      "nohup X=1 git -C ../wt commit -m x",
      "timeout 5 X=1 git -C ../wt commit -m x",
      "timeout -s KILL 5 X=1 git commit -m x",
      "doas X=1 git -C ../wt commit -m x",
      "doas -u root X=1 git commit -m x",
      "nice X=1 git commit -m x",
      "nice -n 10 X=1 git commit -m x",
      "stdbuf -o0 X=1 git commit -m x",
      "setsid X=1 git commit -m x",
      "exec X=1 git commit -m x",
      "exec -a nome X=1 git commit -m x",
      "nohup X=1 Y=2 git commit -m x",
      "time nohup X=1 git commit -m x",
      "npx tsx scripts/x.ts -- nohup X=1 git -C ../wt commit -m x",
      "npx tsx scripts/x.ts -- timeout 5 X=1 git -C ../wt commit -m x",
    ]) {
      assert.equal(commandHasGitCommit(c), false, c);
      assert.deepEqual(commitTargetDirs(c, base), [], c);
    }
  });

  it("#14794 controles: atribuição de verdade (time, env, sudo, início da linha) e wrapper sem atribuição seguem commit", () => {
    for (const c of [
      // `time` é palavra reservada do bash: `X=1` é atribuição e o git roda.
      "time X=1 git -C ../wt commit -m x",
      "time -p X=1 git -C ../wt commit -m x",
      "time X=1 Y=2 git -C ../wt commit -m x",
      // `env` lê atribuições.
      "env X=1 git -C ../wt commit -m x",
      "nohup env X=1 git -C ../wt commit -m x",
      // `sudo` antes do `--` (#14674).
      "sudo X=1 git -C ../wt commit -m x",
      // Sem wrapper.
      "X=1 git -C ../wt commit -m x",
      "X=1 nohup git -C ../wt commit -m x",
      // Wrapper sem atribuição.
      "nohup git -C ../wt commit -m x",
      "timeout 5 git -C ../wt commit -m x",
      "doas git -C ../wt commit -m x",
      "nice -n 10 git -C ../wt commit -m x",
      "exec git -C ../wt commit -m x",
      "time git -C ../wt commit -m x",
    ]) {
      assert.equal(commandHasGitCommit(c), true, c);
      assert.deepEqual(commitTargetDirs(c, base), wt, c);
    }
  });

  it("#14798: `!` e `coproc` na posição de comando são palavras reservadas, o git roda", () => {
    // Conferido no bash do Git Bash: `! X=1 sh -c 'echo $X'` imprime 1,
    // `coproc X=2 sh -c 'echo $X'` imprime 2, `time ! true` sai 1.
    for (const c of [
      "! git commit -m x",
      "! nohup git commit -m x",
      "! X=1 git commit -m x",
      "! git -C ../wt commit -m x",
      "! nohup git -C ../wt commit -m x",
      "! X=1 git -C ../wt commit -m x",
      "! ! git -C ../wt commit -m x",
      "! { git -C ../wt commit -m x; }",
      "time ! git -C ../wt commit -m x",
      "time -p ! X=1 git -C ../wt commit -m x",
      "true && ! git -C ../wt commit -m x",
      "echo a | ! X=1 git -C ../wt commit -m x",
      "coproc git -C ../wt commit -m x",
      "coproc X=1 git -C ../wt commit -m x",
      "coproc nohup git -C ../wt commit -m x",
      "coproc NOME { git -C ../wt commit -m x; }",
      "coproc { git -C ../wt commit -m x; }",
      "coproc NOME ( git -C ../wt commit -m x )",
    ]) {
      assert.equal(commandHasGitCommit(c), true, c);
      // Os casos sem `-C` caem no próprio `base`; os com `-C ../wt`, no alvo.
      assert.deepEqual(commitTargetDirs(c, base), c.includes("../wt") ? wt : [base], c);
    }
  });

  it("#14798: `! cd <dir>` muda o diretório do resto da cadeia", () => {
    assert.deepEqual(commitTargetDirs("! cd ../wt; git commit -m x", base), wt);
    assert.deepEqual(commitTargetDirs("! cd ../wt; ! git commit -m x", base), wt);
  });

  it("#14798 controles: `!` fora da posição de comando não é reservada, e `!` em argumento não é commit", () => {
    for (const c of [
      // `X=1 !` executa o comando `!` (`!: command not found`).
      "X=1 ! git commit -m x",
      // Wrapper que é programa faz execvp de `!` (`nohup: failed to run command '!'`).
      "nohup ! git commit -m x",
      "timeout 5 ! git -C ../wt commit -m x",
      // Depois do `--` de um lançador não há shell: `!`/`coproc` são programas.
      "npx tsx scripts/x.ts -- ! git -C ../wt commit -m x",
      "npx tsx scripts/x.ts -- coproc git -C ../wt commit -m x",
      // `!` como argumento ou texto.
      "echo !",
      "echo ! git commit",
      "git log -m '!'",
      "printf '%s' '! git commit'",
      // `coproc` com comando que não é git.
      "coproc NOME { echo git commit; }",
      "coproc echo git commit",
    ]) {
      assert.equal(commandHasGitCommit(c), false, c);
      assert.deepEqual(commitTargetDirs(c, base), [], c);
    }
    // `!` dentro da mensagem do commit não muda nada: segue commit, no alvo certo.
    assert.equal(commandHasGitCommit('git -C ../wt commit -m "!"'), true);
    assert.deepEqual(commitTargetDirs('git -C ../wt commit -m "! fix"', base), wt);
  });

  it("hook: `! git -C <wt-alheio> commit` e `coproc X=1 git -C <wt-alheio> commit` são negados (#14798)", () => {
    const tmp = mkdtempSync(join(tmpdir(), "alien-commit-14798-"));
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
      git(["branch", "develop/fix-14798"], mainRepo);
      git(["worktree", "add", "-q", wtDir, "develop/fix-14798"], mainRepo);
      const toplevel = resolve(git(["rev-parse", "--show-toplevel"], wtDir));
      claimWorktree(toplevel, "sessao-dona", mainRepo, "develop/fix-14798");
      for (const c of [
        `! git -C "${wtDir}" commit -m x`,
        `! X=1 git -C "${wtDir}" commit -m x`,
        `! nohup git -C "${wtDir}" commit -m x`,
        `coproc X=1 git -C "${wtDir}" commit -m x`,
      ]) {
        assert.equal(denyReason(c, mainRepo, "outra-sessao"), BLOCK_REASON_CLAIM, c);
        assert.equal(denyReason(c, mainRepo, "sessao-dona"), undefined, c);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("#14801: `if`/`then`/`elif`/`else`/`while`/`until`/`do` na posição de comando, o git roda", () => {
    for (const c of [
      // Os três casos da issue.
      "if git commit -m x; then :; fi",
      "if ! git commit -m x; then :; fi",
      "while ! git commit -m x; do sleep 1; done",
      // Com o alvo `-C`.
      "if git -C ../wt commit -m x; then :; fi",
      "if ! git -C ../wt commit -m x; then :; fi",
      "if ! X=1 git -C ../wt commit -m x; then :; fi",
      "while ! git -C ../wt commit -m x; do sleep 1; done",
      "until git -C ../wt commit -m x; do sleep 1; done",
      "until nohup git -C ../wt commit -m x; do sleep 1; done",
      "if true; then git -C ../wt commit -m x; fi",
      "if false; then :; elif git -C ../wt commit -m x; then :; fi",
      "if false; then :; else X=1 git -C ../wt commit -m x; fi",
      "while true; do git -C ../wt commit -m x; done",
      "for i in 1 2; do git -C ../wt commit -m x; done",
      "for i in 1 2\ndo git -C ../wt commit -m x\ndone",
      // `for NOME do …` sem `in` é válido no bash.
      "for i do git -C ../wt commit -m x; done",
      "select i do git -C ../wt commit -m x; done",
      "for ((i=0;i<1;i++)); do git -C ../wt commit -m x; done",
      "case x in a) git -C ../wt commit -m x;; esac",
      // Encadeadas com `!`, `{`, `time` e entre si.
      "! if git -C ../wt commit -m x; then :; fi",
      "{ if git -C ../wt commit -m x; then :; fi; }",
      "time if git -C ../wt commit -m x; then :; fi",
      "if true; then if git -C ../wt commit -m x; then :; fi; fi",
      "true && if git -C ../wt commit -m x; then :; fi",
    ]) {
      assert.equal(commandHasGitCommit(c), true, JSON.stringify(c));
      assert.deepEqual(commitTargetDirs(c, base), c.includes("../wt") ? wt : [base], JSON.stringify(c));
    }
  });

  it("#14801: `cd` na condição de `if`/`while` vale para o corpo (sem subshell)", () => {
    assert.deepEqual(commitTargetDirs("if cd ../wt; then git commit -m x; fi", base), wt);
    assert.deepEqual(commitTargetDirs("while cd ../wt; do git commit -m x; done", base), wt);
    assert.deepEqual(commitTargetDirs("if true; then cd ../wt; git commit -m x; fi", base), wt);
    assert.deepEqual(commitTargetDirs("if ! cd ../wt; then exit 1; fi; git commit -m x", base), wt);
  });

  it("#14801 controles: palavra reservada fora da posição de comando, lista do `for`/`case` e texto não são commit", () => {
    for (const c of [
      // Fora da posição de comando são palavras comuns.
      "echo if git commit",
      "echo while git commit",
      // `X=1 if` executa o comando `if` (`if: command not found`).
      "X=1 if git commit -m x",
      "nohup if git commit -m x",
      // Depois do `--` de um lançador não há shell.
      "npx tsx scripts/x.ts -- if git -C ../wt commit -m x",
      // A lista do `for … in` e a palavra do `case` não executam nada.
      "for i in git commit; do echo $i; done",
      "select i in git commit; do echo $i; done",
      "case git in commit) echo x;; esac",
      // Corpo sem git.
      "if true; then echo git commit; fi",
      "while true; do echo git commit; done",
    ]) {
      assert.equal(commandHasGitCommit(c), false, JSON.stringify(c));
      assert.deepEqual(commitTargetDirs(c, base), [], JSON.stringify(c));
    }
    // Palavra reservada na mensagem do commit não muda nada.
    assert.equal(commandHasGitCommit('git -C ../wt commit -m "if"'), true);
    assert.deepEqual(commitTargetDirs('git -C ../wt commit -m "while do done"', base), wt);
  });

  it("hook: `if ! git -C <wt-alheio> commit` e `while`/`until`/`for` são negados (#14801)", () => {
    const tmp = mkdtempSync(join(tmpdir(), "alien-commit-14801-"));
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
      git(["branch", "develop/fix-14801"], mainRepo);
      git(["worktree", "add", "-q", wtDir, "develop/fix-14801"], mainRepo);
      const toplevel = resolve(git(["rev-parse", "--show-toplevel"], wtDir));
      claimWorktree(toplevel, "sessao-dona", mainRepo, "develop/fix-14801");
      for (const c of [
        `if git -C "${wtDir}" commit -m x; then :; fi`,
        `if ! git -C "${wtDir}" commit -m x; then :; fi`,
        `while ! git -C "${wtDir}" commit -m x; do sleep 1; done`,
        `until git -C "${wtDir}" commit -m x; do sleep 1; done`,
        `for i in 1; do git -C "${wtDir}" commit -m x; done`,
        `if cd "${wtDir}"; then git commit -m x; fi`,
      ]) {
        assert.equal(denyReason(c, mainRepo, "outra-sessao"), BLOCK_REASON_CLAIM, c);
        assert.equal(denyReason(c, mainRepo, "sessao-dona"), undefined, c);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("hook: `sudo X=1 -c x git -C <wt-alheio> commit` é negado", () => {
    const tmp = mkdtempSync(join(tmpdir(), "alien-commit-14674-"));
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
      git(["branch", "develop/fix-14674"], mainRepo);
      git(["worktree", "add", "-q", wtDir, "develop/fix-14674"], mainRepo);
      const toplevel = resolve(git(["rev-parse", "--show-toplevel"], wtDir));
      claimWorktree(toplevel, "sessao-dona", mainRepo, "develop/fix-14674");
      for (const c of [`sudo X=1 -c x git -C "${wtDir}" commit -m x`, `sudo a-b=1 git -C "${wtDir}" commit -m x`]) {
        assert.equal(denyReason(c, mainRepo, "outra-sessao"), BLOCK_REASON_CLAIM, c);
        assert.equal(denyReason(c, mainRepo, "sessao-dona"), undefined, c);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("#14804: o `)` do padrão de `case` não fecha a subshell, o `cd` vale para o ramo", () => {
    for (const c of [
      // O caso da issue.
      "(cd ../wt; case x in a) git commit -m x;; esac)",
      // Formas do padrão: alternativa, `(` opcional, curinga, extglob.
      "(cd ../wt; case x in a|b) git commit -m x;; esac)",
      "(cd ../wt; case x in (a) git commit -m x;; esac)",
      "(cd ../wt; case x in (a|b) git commit -m x;; esac)",
      "(cd ../wt; case x in *) git commit -m x;; esac)",
      "(cd ../wt; case x in @(a|b)) git commit -m x;; esac)",
      "(cd ../wt; case x in a) true;; b|c) false;; *) git commit -m x;; esac)",
      // `;&`, `;;&` e último ramo sem `;;`.
      "(cd ../wt; case x in a) true;& b) git commit -m x;;& esac)",
      "(cd ../wt; case x in a) git commit -m x; esac)",
      "(cd ../wt; case x in a) git commit -m x\nesac)",
      // Multilinha, com `in` em linha própria.
      "(cd ../wt\ncase x\nin\n  a)\n    git commit -m x\n    ;;\nesac\n)",
      // `case` aninhado em ramo, e git depois do `esac` interno.
      "(cd ../wt; case x in a) case y in b) git commit -m x;; esac;; esac)",
      "(cd ../wt; case x in a) case y in b) true;; esac; git commit -m x;; esac)",
      // `case` depois de palavra reservada e dentro de `$( )`.
      "(cd ../wt; if true; then case x in a) git commit -m x;; esac; fi)",
      "out=$(cd ../wt; case x in a) git commit -m x;; esac)",
      // Subshell dentro do ramo.
      "case x in a) (cd ../wt; git commit -m x);; esac",
      "case x in a) (cd ../wt && git commit -m x);; *) true;; esac",
    ]) {
      assert.equal(commandHasGitCommit(c), true, JSON.stringify(c));
      assert.deepEqual(commitTargetDirs(c, base), wt, JSON.stringify(c));
    }
  });

  it("#14804: `$( )` no padrão de `case` roda e é lido como comando", () => {
    // O bash expande o padrão (substituição de comando inclusive): o git roda.
    for (const c of [
      "case x in $(git commit -m x)) ;; esac",
      "case x in a$(git commit -m x)) ;; esac",
      "case x in a) ;; $(git commit -m x)) ;; esac",
      "case x in a|$(git commit -m x)b) ;; esac",
    ]) {
      assert.equal(commandHasGitCommit(c), true, JSON.stringify(c));
      assert.deepEqual(commitTargetDirs(c, base), [base], JSON.stringify(c));
    }
    for (const c of [
      "(cd ../wt; case x in $(git commit -m x)) ;; esac)",
      "(cd ../wt; case x in a$(git commit -m x)) ;; esac)",
      "(cd ../wt; case x in a) ;; $(git commit -m x)) ;; esac)",
      "case x in $(cd ../wt; git commit -m x)) ;; esac",
      // Depois da substituição o padrão segue: o `)` ainda abre o ramo.
      "(cd ../wt; case x in a$(true)b) git commit -m x;; esac)",
    ]) {
      assert.equal(commandHasGitCommit(c), true, JSON.stringify(c));
      assert.deepEqual(commitTargetDirs(c, base), wt, JSON.stringify(c));
    }
    // A substituição não vaza o `cd` dela para o ramo.
    assert.deepEqual(commitTargetDirs("case x in $(cd ../wt)) git commit -m x;; esac", base), [base]);
    // `$` escapado ou entre aspas no padrão é texto.
    for (const c of ["case x in \\$(git) echo commit;; esac", "case x in '$'(git) echo commit;; esac"]) {
      assert.equal(commandHasGitCommit(c), false, JSON.stringify(c));
    }
  });

  it("#14804 controles: subshell real ainda restaura o cwd, com e sem `case`", () => {
    for (const c of [
      "(cd ../wt && ls); git commit -m x",
      "(cd ../wt; case x in a) true;; esac); git commit -m x",
      "(cd ../wt; case x in a) true;; esac) ; git commit -m x",
      "(cd ../wt; case x in (a) true;; esac)\ngit commit -m x",
      "out=$(cd ../wt; case x in a) true;; esac); git commit -m x",
      // Subshell dentro do ramo: o `cd` dele não vaza para o ramo.
      "case x in a) (cd ../wt); git commit -m x;; esac",
      "cd ../wt; case x in a) (cd ..; true); git commit -m x;; esac",
      // `case` entre aspas é palavra comum: o `)` segue fechando a subshell.
      '(cd ../wt; echo "case" x in a); git commit -m x',
      "(cd ../wt; echo case x in a); git commit -m x",
    ]) {
      const expected = c.startsWith("cd ../wt;") ? wt : [base];
      assert.deepEqual(commitTargetDirs(c, base), expected, JSON.stringify(c));
    }
    // Padrão e palavra do `case` nunca viram comando.
    for (const c of ["case x in git|commit) echo;; esac", "case x in (git) echo commit;; esac", "case git in commit) echo x;; esac"]) {
      assert.equal(commandHasGitCommit(c), false, JSON.stringify(c));
    }
  });

  it("hook: `(cd <wt-alheio>; case x in a) git commit;; esac)` é negado (#14804)", () => {
    const tmp = mkdtempSync(join(tmpdir(), "alien-commit-14804-"));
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
      git(["branch", "develop/fix-14804"], mainRepo);
      git(["worktree", "add", "-q", wtDir, "develop/fix-14804"], mainRepo);
      const toplevel = resolve(git(["rev-parse", "--show-toplevel"], wtDir));
      claimWorktree(toplevel, "sessao-dona", mainRepo, "develop/fix-14804");
      for (const c of [
        `(cd "${wtDir}"; case x in a) git commit -m x;; esac)`,
        `(cd "${wtDir}"; case x in (a|b) git commit -m x;; *) true;; esac)`,
      ]) {
        assert.equal(denyReason(c, mainRepo, "outra-sessao"), BLOCK_REASON_CLAIM, c);
        assert.equal(denyReason(c, mainRepo, "sessao-dona"), undefined, c);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("#14807: git commit em crase e em `$( )` entre aspas duplas", () => {
  it("os casos da issue são commit, no diretório de partida", () => {
    for (const c of [
      "echo `git commit -m x`",
      "case `git commit` in a) ;; esac",
      'echo "$(git commit -m x)"',
      'x="$(git commit -m x)"',
      'echo "`git commit -m x`"',
    ]) {
      assert.equal(commandHasGitCommit(c), true, JSON.stringify(c));
      assert.deepEqual(commitTargetDirs(c, base), [base], JSON.stringify(c));
    }
  });

  it("o alvo do `-C` e o `cd` de fora valem dentro da substituição", () => {
    for (const c of [
      "echo `git -C ../wt commit -m x`",
      'x="$(git -C ../wt commit -m x)"',
      'echo "`git -C ../wt commit -m x`"',
      "case `git -C ../wt commit` in a) ;; esac",
      // `cd` de dentro vale para o commit de dentro.
      "echo `cd ../wt; git commit -m x`",
      'echo "$(cd ../wt && git commit -m x)"',
      // `cd` de fora, antes do segmento que contém a substituição.
      'cd ../wt && echo "$(git commit -m x)"',
      "cd ../wt; echo `git commit -m x`",
      // Aninhadas: crase em `$( )`, `$( )` em crase, crase escapada em crase.
      "echo $(echo `git -C ../wt commit -m x`)",
      'echo "$(echo `git -C ../wt commit -m x`)"',
      "echo `echo $(git -C ../wt commit -m x)`",
      "echo `echo \\`git -C ../wt commit -m x\\``",
      // Aspas próprias dentro do `$( )` entre aspas.
      'echo "$(printf "it\'s"; git -C ../wt commit -m x)"',
    ]) {
      assert.equal(commandHasGitCommit(c), true, JSON.stringify(c));
      assert.deepEqual(commitTargetDirs(c, base), wt, JSON.stringify(c));
    }
  });

  it("o `cd` de dentro da substituição não vaza para fora", () => {
    for (const c of [
      "echo `cd ../wt`; git commit -m x",
      'echo "$(cd ../wt)"; git commit -m x',
      'echo "`cd ../wt`" && git commit -m x',
      "x=`cd ../wt; pwd` && git commit -m x",
    ]) {
      assert.deepEqual(commitTargetDirs(c, base), [base], JSON.stringify(c));
    }
    assert.deepEqual(commitTargetDirs('echo "$(cd ../wt; git commit -m x)"; git commit -m y', base), [...wt, base]);
  });

  it("controles: aspas simples e escape não expandem", () => {
    for (const c of [
      "echo '$(git commit -m x)'",
      "'$(git commit)'",
      'echo "\\$(git commit -m x)"',
      "echo '`git commit -m x`'",
      "echo \\`git commit -m x\\`",
      'echo "\\`git commit -m x\\`"',
      "git log -m '`commit`'",
    ]) {
      assert.equal(commandHasGitCommit(c), false, JSON.stringify(c));
    }
  });

  it("hook: crase e `\"$( )\"` com commit no worktree alheio são negados", () => {
    const tmp = mkdtempSync(join(tmpdir(), "alien-commit-14807-"));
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
      git(["branch", "develop/fix-14807"], mainRepo);
      git(["worktree", "add", "-q", wtDir, "develop/fix-14807"], mainRepo);
      const toplevel = resolve(git(["rev-parse", "--show-toplevel"], wtDir));
      claimWorktree(toplevel, "sessao-dona", mainRepo, "develop/fix-14807");
      for (const c of [
        `echo \`git -C "${wtDir}" commit -m x\``,
        `echo "$(git -C '${wtDir}' commit -m x)"`,
        `x="$(cd '${wtDir}' && git commit -m x)"`,
      ]) {
        assert.equal(denyReason(c, mainRepo, "outra-sessao"), BLOCK_REASON_CLAIM, c);
        assert.equal(denyReason(c, mainRepo, "sessao-dona"), undefined, c);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
