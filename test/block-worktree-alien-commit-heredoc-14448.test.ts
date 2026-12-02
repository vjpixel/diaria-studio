/**
 * #14448 — `shellEntries` do guard `.claude/hooks/block-worktree-alien-commit.mjs`
 * não tratava heredoc:
 *
 * 1. um apóstrofo no corpo (`fix: don't break X`) abria uma aspa sem par que
 *    engolia o resto do comando, inclusive o `git commit -F` seguinte, e o
 *    commit alheio passava (`appliesTo` devolvia `false`);
 * 2. uma linha do corpo como `cd X` ou `git -C ../wt commit` era lida como
 *    comando e gerava alvo fantasma (deny falso possível).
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
  appliesTo: (payload: unknown) => boolean;
  splitHeredocCloseParen: (command: string) => string;
  BLOCK_REASON_CLAIM: string;
} = await import(pathToFileURL(HOOK).href);
const { commandHasGitCommit, commitTargetDirs, appliesTo, splitHeredocCloseParen, BLOCK_REASON_CLAIM } = hookModule;

const INCIDENT = "cat > /tmp/msg <<'EOF'\nfix: don't break X\nEOF\ngit commit -F /tmp/msg";

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function setup(): { tmp: string; mainRepo: string; wt: string; toplevel: string } {
  const tmp = mkdtempSync(join(tmpdir(), "alien-commit-14448-"));
  const mainRepo = join(tmp, "main");
  const wt = join(tmp, "wt");
  mkdirSync(mainRepo, { recursive: true });
  git(["init", "-q"], mainRepo);
  git(["config", "user.email", "test@example.com"], mainRepo);
  git(["config", "user.name", "Test"], mainRepo);
  writeFileSync(join(mainRepo, "README.md"), "x");
  git(["add", "."], mainRepo);
  git(["commit", "-q", "-m", "init"], mainRepo);
  git(["branch", "develop/fix-14448"], mainRepo);
  git(["worktree", "add", "-q", wt, "develop/fix-14448"], mainRepo);
  const toplevel = resolve(git(["rev-parse", "--show-toplevel"], wt));
  return { tmp, mainRepo, wt, toplevel };
}

function hook(command: string, cwd: string, sessionId: string): string {
  const res = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, session_id: sessionId, cwd }),
    encoding: "utf8",
  });
  return (res.stdout ?? "").trim();
}

function denyReason(out: string): string | undefined {
  return out ? JSON.parse(out).hookSpecificOutput?.permissionDecisionReason : undefined;
}

describe("#14448: corpo de heredoc não esconde o git commit seguinte", () => {
  it("apóstrofo no corpo não engole o git commit -F", () => {
    assert.equal(commandHasGitCommit(INCIDENT), true);
    assert.equal(appliesTo({ tool_name: "Bash", tool_input: { command: INCIDENT } }), true);
    // Variante <<- com corpo indentado e delimitador sem aspas.
    assert.equal(commandHasGitCommit("cat > m <<-EOF\n\tit's done\n\tEOF\ngit commit -F m"), true);
  });

  it("git commit -m \"$(cat <<'EOF' … don't … EOF )\" continua detectado (review)", () => {
    assert.equal(commandHasGitCommit("git commit -m \"$(cat <<'EOF'\nfix: don't break X\nEOF\n)\""), true);
  });

  it("fim do heredoc colado no ) da substituição (EOF)) não apaga o git commit seguinte (review)", () => {
    const base = resolve(tmpdir(), "base-14448");
    const cmd = "x=$(cat <<EOF\nbody don't\nEOF)\ngit -C ../wt commit -m x";
    assert.equal(commandHasGitCommit(cmd), true);
    assert.deepEqual(commitTargetDirs(cmd, base), [resolve(base, "../wt")]);
    // Variante <<- com o fim indentado.
    assert.equal(commandHasGitCommit("x=$(cat <<-EOF\n\tbody\n\tEOF)\ngit commit -m x"), true);
    // A linha EOF) separa só o fim: o corpo segue fora da leitura.
    assert.equal(splitHeredocCloseParen("x=$(cat <<EOF\nbody\nEOF)\nls"), "x=$(cat <<EOF\nbody\nEOF\n)\nls");
  });

  it("git commit só dentro do corpo de heredoc não é comando", () => {
    assert.equal(commandHasGitCommit("cat > notas.md <<'EOF'\ngit commit -m x\nEOF"), false);
  });

  it("hook: heredoc com apóstrofo + git commit -F num worktree de outra sessão é negado", () => {
    const { tmp, mainRepo, wt, toplevel } = setup();
    try {
      claimWorktree(toplevel, "sessao-dona", mainRepo, "develop/fix-14448");
      assert.equal(denyReason(hook(INCIDENT, wt, "outra-sessao")), BLOCK_REASON_CLAIM);
      assert.equal(hook(INCIDENT, wt, "sessao-dona"), "", "a dona commita");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("#14495: corpo de heredoc que alimenta um shell é comando", () => {
  const base = resolve(tmpdir(), "base-14495");

  it("os três casos da issue voltam a ser detectados, com o alvo certo", () => {
    const viaBash = "bash <<'EOF'\ngit -C ../wt commit -m x\nEOF";
    assert.equal(commandHasGitCommit(viaBash), true);
    assert.deepEqual(commitTargetDirs(viaBash, base), [resolve(base, "../wt")]);
    const viaSh = "sh <<EOF\ncd ../wt && git commit -am x\nEOF";
    assert.equal(commandHasGitCommit(viaSh), true);
    assert.deepEqual(commitTargetDirs(viaSh, base), [resolve(base, "../wt")]);
    assert.equal(commandHasGitCommit("ssh h bash <<EOF\ngit commit -m x\nEOF"), true);
  });

  it("outros consumidores shell: zsh, <<-, source, pipe para sh, sudo, caminho absoluto", () => {
    assert.equal(commandHasGitCommit("zsh <<'EOF'\ngit commit -m x\nEOF"), true);
    assert.equal(commandHasGitCommit("bash <<-EOF\n\tgit commit -m x\n\tEOF"), true);
    assert.equal(commandHasGitCommit("source /dev/stdin <<'EOF'\ngit commit -m x\nEOF"), true);
    assert.equal(commandHasGitCommit("cat <<'EOF' | sh\ngit commit -m x\nEOF"), true);
    assert.equal(commandHasGitCommit("sudo -u x bash <<'EOF'\ngit commit -m x\nEOF"), true);
    assert.equal(commandHasGitCommit("/usr/bin/bash <<'EOF'\ngit commit -m x\nEOF"), true);
    assert.equal(commandHasGitCommit("env FOO=1 bash.exe <<'EOF'\ngit commit -m x\nEOF"), true);
  });

  it("consumidores de dado seguem tirando o corpo (#14448 preservado)", () => {
    assert.equal(commandHasGitCommit("cat > F <<'EOF'\ngit commit -m x\nEOF"), false);
    assert.equal(commandHasGitCommit("cat > F <<EOF\ncd ../wt && git commit -am x\nEOF"), false);
    // Arquivo chamado `sh`/`bash` como alvo de redirecionamento não é shell.
    assert.equal(commandHasGitCommit("cat > /tmp/sh <<'EOF'\ngit commit -m x\nEOF"), false);
    assert.equal(commandHasGitCommit("sudo tee /tmp/bash <<'EOF'\ngit commit -m x\nEOF"), false);
    // Shell em outro comando da mesma linha, fora do pipeline do heredoc.
    assert.equal(commandHasGitCommit("cat > F <<'EOF'; bash -n x\ngit commit -m x\nEOF"), false);
    // `git commit -F -` com apóstrofo no corpo: o commit real é detectado uma vez,
    // o corpo não vira comando nem abre aspa sem par.
    const msg = "git commit -F - <<'EOF'\nfix: don't break X\ngit -C ../wt commit -m y\nEOF";
    assert.deepEqual(commitTargetDirs(msg, base), [base]);
  });

  it("review #14562 P2: cd no corpo roda num shell filho e não muda o alvo do commit de fora", () => {
    assert.deepEqual(commitTargetDirs("bash <<EOF\ncd ../wt\nEOF\ngit commit -m x", base), [base]);
    assert.deepEqual(commitTargetDirs("bash <<-'EOF'\n\tcd ../wt\n\tEOF\ngit commit -m x", base), [base]);
    assert.deepEqual(commitTargetDirs("cat <<EOF | sh\ncd ../wt\nEOF\ngit commit -m x", base), [base]);
    // Dentro do corpo, o cd vale para o commit do próprio corpo.
    assert.deepEqual(commitTargetDirs("bash <<EOF\ncd ../wt && git commit -m x\nEOF", base), [resolve(base, "../wt")]);
    assert.deepEqual(
      commitTargetDirs("bash <<EOF\ncd ../wt\ngit commit -m a\nEOF\ngit commit -m b", base),
      [resolve(base, "../wt"), base],
    );
    // Terminador colado no `)` de `$( … )`.
    assert.deepEqual(commitTargetDirs("x=$(bash <<EOF\ncd ../wt\nEOF)\ngit commit -m x", base), [base]);
  });

  it("review #14562 P3: apóstrofo em comentário do corpo não engole o git commit de depois", () => {
    const linha = "bash <<'EOF'\n# don't touch\necho ok\nEOF\ngit -C ../wt commit -m x";
    assert.equal(commandHasGitCommit(linha), true);
    assert.deepEqual(commitTargetDirs(linha, base), [resolve(base, "../wt")]);
    const fim = "bash <<'EOF'\necho ok # don't\nEOF\ngit -C ../wt commit -m x";
    assert.deepEqual(commitTargetDirs(fim, base), [resolve(base, "../wt")]);
    // `#` dentro de string não é cortado.
    const str = "bash <<'EOF'\ngit -C ../wt commit -m \"fix #1\"\nEOF";
    assert.deepEqual(commitTargetDirs(str, base), [resolve(base, "../wt")]);
  });

  it("review pré-merge #14562 P1: aspa sem par no corpo nunca esconde o commit de fora", () => {
    const wt = [resolve(base, "../wt")];
    const tail = "\nEOF\ngit -C ../wt commit -m y";
    for (const head of [
      "bash script.sh <<'EOF'\nanswer don't",
      "nohup sh run.sh <<'EOF'\ndata don't",
      "docker exec -i c sh -c 'cat > f' <<'EOF'\nI don't",
      "cat <<'EOF' | xargs echo bash\nI don't",
      "bash <<'EOF'\ncd \"$D\" # don't",
      "bash <<'EOF'\nx=$(pwd) # it's",
      "bash <<'EOF'\necho it's broken",
    ]) {
      assert.deepEqual(commitTargetDirs(head + tail, base), wt, head);
    }
  });

  it("review pré-merge #14562: shell com script em arquivo ou -c recebe dado, não script", () => {
    assert.equal(commandHasGitCommit("bash script.sh <<'EOF'\ngit -C ../wt commit -m x\nEOF"), false);
    assert.equal(commandHasGitCommit("sh -c 'cat > f' <<'EOF'\ngit commit -m x\nEOF"), false);
    assert.equal(commandHasGitCommit("cat <<'EOF' | xargs echo bash\ngit commit -m x\nEOF"), false);
    assert.equal(commandHasGitCommit("source ./x.sh <<'EOF'\ngit commit -m x\nEOF"), false);
    // stdin como script: sem operando, -s, - ou /dev/stdin.
    assert.equal(commandHasGitCommit("bash -s arg <<'EOF'\ngit commit -m x\nEOF"), true);
    assert.equal(commandHasGitCommit("bash -x <<'EOF'\ngit commit -m x\nEOF"), true);
    assert.equal(commandHasGitCommit("bash -o pipefail <<'EOF'\ngit commit -m x\nEOF"), true);
    assert.equal(commandHasGitCommit("bash /dev/stdin <<'EOF'\ngit commit -m x\nEOF"), true);
    assert.equal(commandHasGitCommit("env -u X bash <<'EOF'\ngit commit -m x\nEOF"), true);
    // `-o` agrupado (`-euo pipefail`) consome o nome da opção (re-review).
    const wt = [resolve(base, "../wt")];
    for (const flags of ["-euo pipefail", "-eo pipefail", "-o pipefail", "+o history"]) {
      assert.deepEqual(commitTargetDirs(`bash ${flags} <<'EOF'\ngit -C ../wt commit -m x\nEOF`, base), wt, flags);
    }
  });

  it("re-review #14562: aspas dentro de $( … ) numa string dupla não cortam o corpo", () => {
    const wt = [resolve(base, "../wt")];
    assert.deepEqual(commitTargetDirs("bash <<'EOF'\necho \"$(printf \"it's\")\"\ngit -C ../wt commit -m x\nEOF", base), wt);
    assert.deepEqual(
      commitTargetDirs("bash <<'EOF'\necho \"a $(echo \"$(printf 'b')\") c\"\ngit -C ../wt commit -m x\nEOF", base),
      wt,
    );
    // Aspa realmente aberta continua cortando, e o commit de fora segue visto.
    assert.deepEqual(commitTargetDirs("bash <<'EOF'\necho \"$(printf x\nEOF\ngit -C ../wt commit -m y", base), wt);
  });

  it("review pré-merge #14562 P3: dois heredocs na linha, o 1º de shell, o corpo dele é comando", () => {
    const cmd = "bash <<A; cat <<B\ngit -C ../wt commit -m x\nA\nfoo don't\nB\ngit commit -m z";
    assert.deepEqual(commitTargetDirs(cmd, base), [resolve(base, "../wt"), base]);
    // Heredoc de dado aninhado no corpo de shell segue sendo dado.
    const nested = "bash <<'EOF'\ngit commit -F - <<'MSG'\nfix: don't\nMSG\nEOF\ngit -C ../wt commit -m y";
    assert.deepEqual(commitTargetDirs(nested, base), [base, resolve(base, "../wt")]);
  });

  it("hook: bash <<EOF com git -C <wt> commit, rodado de fora, é negado para outra sessão", () => {
    const { tmp, mainRepo, wt, toplevel } = setup();
    try {
      claimWorktree(toplevel, "sessao-dona", mainRepo, "develop/fix-14448");
      const cmd = `bash <<'EOF'\ngit -C "${wt}" commit -m x\nEOF`;
      assert.equal(denyReason(hook(cmd, mainRepo, "outra-sessao")), BLOCK_REASON_CLAIM);
      assert.equal(hook(cmd, mainRepo, "sessao-dona"), "", "a dona commita");
      // O mesmo texto como dado (cat > F) continua liberado.
      const data = `cat > /tmp/notas <<'EOF'\ngit -C "${wt}" commit -m x\nEOF`;
      assert.equal(hook(data, mainRepo, "outra-sessao"), "");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("#14448: linha do corpo de heredoc não gera alvo fantasma", () => {
  it("cd X e git -C ../wt commit dentro do corpo não mudam o alvo", () => {
    const base = resolve(tmpdir(), "base-14448");
    const body = "cat > /tmp/msg <<'EOF'\ncd /outro/lugar\ngit -C ../wt commit -m y\nEOF\ngit commit -F /tmp/msg";
    assert.deepEqual(commitTargetDirs(body, base), [base]);
  });

  it("hook: corpo citando git -C <wt> commit, rodado do checkout principal, não é negado", () => {
    const { tmp, mainRepo, wt, toplevel } = setup();
    try {
      claimWorktree(toplevel, "sessao-dona", mainRepo, "develop/fix-14448");
      const cmd = `cat > /tmp/notas <<'EOF'\ncd "${wt}"\ngit -C "${wt}" commit -m y\nEOF\ngit commit -m z`;
      assert.equal(hook(cmd, mainRepo, "outra-sessao"), "");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("#14582: `--` seguido de shell depois de lançador (publica-phase.ts run, npx, tsx)", () => {
  const base = resolve(tmpdir(), "base-14582");
  const wt = [resolve(base, "../wt")];

  it("corpo de heredoc do `publica-phase.ts run … -- bash` é comando", () => {
    const viaRun = "npx tsx scripts/publica-phase.ts run 261201 --phase capa --part horizontal --background -- bash <<'EOF'\ngit -C ../wt commit -m x\nEOF";
    assert.equal(commandHasGitCommit(viaRun), true);
    assert.deepEqual(commitTargetDirs(viaRun, base), wt);
    for (const head of [
      "node scripts/publica-phase.ts run 261201 --phase capa --part horizontal -- sh <<'EOF'",
      "tsx scripts/publica-phase.ts run 261201 --phase capa --part horizontal -- /usr/bin/bash <<EOF",
      "npx tsx scripts/x.ts -- bash -s <<'EOF'",
      "npx -- bash <<'EOF'",
    ]) {
      assert.deepEqual(commitTargetDirs(`${head}\ngit -C ../wt commit -m x\nEOF`, base), wt, head);
    }
  });

  it("review PR #14592: env/nohup/timeout depois do `--` e `npx -- tsx … run … --`", () => {
    const run = "npx tsx scripts/publica-phase.ts run 261201 --phase capa --part horizontal --background --";
    for (const head of [
      `${run} env bash <<'EOF'`,
      `${run} nohup bash <<'EOF'`,
      `${run} timeout 300 bash <<'EOF'`,
      "npx -- tsx scripts/publica-phase.ts run 261201 --phase capa --part horizontal -- bash <<'EOF'",
    ]) {
      assert.deepEqual(commitTargetDirs(`${head}\ngit -C ../wt commit -m x\nEOF`, base), wt, head);
    }
    // Caminho fora dos bins do sistema logo depois do `--` segue sendo arquivo.
    assert.equal(commandHasGitCommit(`${run} /tmp/bash <<'EOF'\ngit commit -m x\nEOF`), false);
    assert.equal(commandHasGitCommit(`${run} env bash x.sh <<'EOF'\ngit commit -m x\nEOF`), false);
  });

  it("sem shell depois do `--`, ou shell com script/-c, o corpo segue dado", () => {
    const run = "npx tsx scripts/publica-phase.ts run 261201 --phase capa --part horizontal --";
    assert.equal(commandHasGitCommit(`${run} cat <<'EOF'\ngit commit -m x\nEOF`), false);
    assert.equal(commandHasGitCommit(`${run} bash script.sh <<'EOF'\ngit commit -m x\nEOF`), false);
    assert.equal(commandHasGitCommit(`${run} sh -c 'cat > f' <<'EOF'\ngit commit -m x\nEOF`), false);
    // `bash` antes do `--` é argumento, não o comando repassado.
    assert.equal(commandHasGitCommit("npx tsx scripts/y.ts bash -- cat <<'EOF'\ngit commit -m x\nEOF"), false);
    // Sem lançador conhecido, `-- bash` continua argumento comum.
    assert.equal(commandHasGitCommit("python x.py -- bash <<'EOF'\ngit commit -m x\nEOF"), false);
  });

  it("hook: commit no worktree alheio dentro do corpo do run é negado", () => {
    const { tmp, mainRepo, wt: wtDir, toplevel } = setup();
    try {
      claimWorktree(toplevel, "sessao-dona", mainRepo, "develop/fix-14448");
      const cmd = `npx tsx scripts/publica-phase.ts run 261201 --phase capa --part horizontal --background -- bash <<'EOF'\ngit -C "${wtDir}" commit -m x\nEOF`;
      assert.equal(denyReason(hook(cmd, mainRepo, "outra-sessao")), BLOCK_REASON_CLAIM);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("#14611: `git` direto depois de `--` de lançador (sem shell)", () => {
  const base = resolve(tmpdir(), "base-14611");
  const wt = [resolve(base, "../wt")];
  const run = "npx tsx scripts/publica-phase.ts run 261201 --phase capa --part horizontal --background --";

  it("`publica-phase.ts run … -- git -C ../wt commit` é commit no ../wt", () => {
    const cmd = `${run} git -C ../wt commit -m x`;
    assert.equal(commandHasGitCommit(cmd), true);
    assert.deepEqual(commitTargetDirs(cmd, base), wt);
    for (const c of [
      "npx tsx scripts/x.ts -- git -C ../wt commit -m x",
      "tsx scripts/x.ts -- /usr/bin/git -C ../wt commit -m x",
      "npx -- git -C ../wt commit -m x",
      "node scripts/publica-phase.ts run 261201 --phase capa -- git -C ../wt commit -m x",
      "npx -- tsx scripts/publica-phase.ts run 261201 --phase capa -- git -C ../wt commit -m x",
      `${run} env GIT_AUTHOR_NAME=x git -C ../wt commit -m x`,
    ]) {
      assert.deepEqual(commitTargetDirs(c, base), wt, c);
    }
    // O `-C` do `env` antes do lançador vale para o git filho.
    assert.deepEqual(commitTargetDirs("env -C .. npx tsx scripts/x.ts -- git -C wt commit -m x", base), wt);
  });

  it("casos legítimos seguem livres", () => {
    // Git que não é commit, depois do `--`.
    assert.equal(commandHasGitCommit(`${run} git status`), false);
    assert.equal(commandHasGitCommit(`${run} git commit-graph write`), false);
    // `git commit` como argumento de outro comando depois do `--`.
    assert.equal(commandHasGitCommit(`${run} echo git commit`), false);
    // Sem lançador conhecido, `-- git commit` é argumento.
    assert.equal(commandHasGitCommit("python x.py -- git commit -m x"), false);
    // `git` antes do `--` é argumento do script, não o comando repassado.
    assert.equal(commandHasGitCommit("npx tsx scripts/y.ts git commit -- status"), false);
    // Commit no próprio cwd, sem -C, continua julgado no cwd.
    assert.deepEqual(commitTargetDirs(`${run} git commit -m x`, base), [base]);
  });

  it("hook: commit no worktree alheio repassado pelo run é negado; pela dona, liberado", () => {
    const { tmp, mainRepo, wt: wtDir, toplevel } = setup();
    try {
      claimWorktree(toplevel, "sessao-dona", mainRepo, "develop/fix-14448");
      const cmd = `${run} git -C "${wtDir}" commit -m x`;
      assert.equal(denyReason(hook(cmd, mainRepo, "outra-sessao")), BLOCK_REASON_CLAIM);
      assert.equal(denyReason(hook(cmd, mainRepo, "sessao-dona")), undefined);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("#14626: releitura só do 1º `--` do lançador e wrappers locais antes do git", () => {
  const base = resolve(tmpdir(), "base-14626");
  const wt = [resolve(base, "../wt")];

  it("cadeia de 30 lançadores termina rápido (custo linear, não exponencial)", () => {
    const n = 30;
    for (const cmd of [
      "npx -- ".repeat(n) + "echo",
      "npx -- ".repeat(n) + "git -C ../wt commit -m x",
      "npx -- ".repeat(n) + "cat <<'EOF'\ngit commit -m x\nEOF",
      "npx -- ".repeat(n) + "bash <<'EOF'\ngit -C ../wt commit -m x\nEOF",
      "npx tsx -- s/x.ts -- -- ".repeat(n) + "git -C ../wt commit -m x",
    ]) {
      const t0 = performance.now();
      commandHasGitCommit(cmd);
      commitTargetDirs(cmd, base);
      const ms = performance.now() - t0;
      assert.ok(ms < 200, `${cmd.slice(-40)}: ${ms.toFixed(0)} ms`);
    }
    // A cadeia ainda chega ao git/shell do fim pela recursão.
    assert.deepEqual(commitTargetDirs("npx -- ".repeat(n) + "git -C ../wt commit -m x", base), wt);
    assert.deepEqual(commitTargetDirs("npx -- ".repeat(n) + "bash <<'EOF'\ngit -C ../wt commit -m x\nEOF", base), wt);
    assert.equal(commandHasGitCommit("npx -- ".repeat(n) + "cat <<'EOF'\ngit commit -m x\nEOF"), false);
  });

  it("`--` interno é argumento do comando repassado, não comando novo", () => {
    assert.equal(commandHasGitCommit("npx tsx scripts/x.ts -- echo -- git commit -m x"), false);
    assert.equal(commandHasGitCommit("npx tsx scripts/x.ts -- grep -- git commit"), false);
    assert.equal(commandHasGitCommit("npx tsx scripts/x.ts -- echo -- bash <<'EOF'\ngit commit -m x\nEOF"), false);
    // O 2º `--` de um lançador repassado segue alcançado pela recursão.
    assert.equal(commandHasGitCommit("npx -- tsx scripts/x.ts -- git commit -m x"), true);
  });

  it("`--` de opções do lançador e `--` consecutivos não escondem o git (review da PR #14628)", () => {
    for (const c of [
      "npx tsx -- scripts/x.ts -- git -C ../wt commit -m x",
      "tsx -- scripts/x.ts -- git -C ../wt commit -m x",
      "npx tsx scripts/x.ts -- -- git -C ../wt commit -m x",
      "npx tsx -- scripts/x.ts -- -- git -C ../wt commit -m x",
    ]) {
      assert.equal(commandHasGitCommit(c), true, c);
      assert.deepEqual(commitTargetDirs(c, base), wt, c);
    }
    assert.equal(commandHasGitCommit("npx tsx -- scripts/x.ts -- bash <<'EOF'\ngit -C ../wt commit -m x\nEOF"), true);
    assert.equal(commandHasGitCommit("npx tsx scripts/x.ts -- -- bash <<'EOF'\ngit -C ../wt commit -m x\nEOF"), true);
    // O `--` depois do script segue argumento do comando repassado.
    assert.equal(commandHasGitCommit("npx tsx -- scripts/x.ts -- echo -- git commit -m x"), false);
    // `-- /tmp/bash` segue arquivo, não shell.
    assert.equal(commandHasGitCommit("npx tsx scripts/x.ts -- /tmp/bash <<'EOF'\ngit commit -m x\nEOF"), false);
  });

  it("`doas -a style` consome o valor antes do git", () => {
    for (const c of ["doas -a x git -C ../wt commit -m x", "npx tsx scripts/x.ts -- doas -a x git -C ../wt commit -m x"]) {
      assert.equal(commandHasGitCommit(c), true, c);
      assert.deepEqual(commitTargetDirs(c, base), wt, c);
    }
  });

  it("wrapper local depois do `--` é pulado antes de procurar o git", () => {
    for (const c of [
      "npx tsx scripts/x.ts -- nohup git -C ../wt commit -m x",
      "npx tsx scripts/x.ts -- timeout 300 git -C ../wt commit -m x",
      "npx tsx scripts/x.ts -- timeout -s KILL -k 5 300 git -C ../wt commit -m x",
      "npx tsx scripts/x.ts -- timeout --signal=KILL 300 git -C ../wt commit -m x",
      "npx tsx scripts/x.ts -- sudo -u root git -C ../wt commit -m x",
      "npx tsx scripts/x.ts -- nice -n 10 nohup git -C ../wt commit -m x",
      "npx tsx scripts/x.ts -- stdbuf -oL git -C ../wt commit -m x",
      "npx tsx scripts/x.ts -- nohup env GIT_AUTHOR_NAME=x git -C ../wt commit -m x",
      "npx tsx scripts/x.ts -- nohup npx -- git -C ../wt commit -m x",
    ]) {
      assert.equal(commandHasGitCommit(c), true, c);
      assert.deepEqual(commitTargetDirs(c, base), wt, c);
    }
    // `sudo -D dir` troca o diretório do git filho.
    assert.deepEqual(commitTargetDirs("npx tsx scripts/x.ts -- sudo -D .. git -C wt commit -m x", base), wt);
    assert.deepEqual(commitTargetDirs("sudo --chdir=.. git -C wt commit -m x", base), wt);
  });

  it("#14674: sudo aceita atribuições antes das opções e nomes fora de ASSIGNMENT_RE", () => {
    for (const c of [
      "sudo X=1 -c x git -C ../wt commit -m x",
      "sudo a-b=1 git -C ../wt commit -m x",
      "sudo X=1 -D .. Y=2 git -C wt commit -m x",
      "sudo X=1 --login-class=x git -C ../wt commit -m x",
    ]) {
      assert.equal(commandHasGitCommit(c), true, c);
      assert.deepEqual(commitTargetDirs(c, base), wt, c);
    }
    assert.equal(commandHasGitCommit("sudo /a=b git -C ../wt commit -m x"), false);
    assert.equal(commandHasGitCommit("sudo X=1 -c x git status"), false);
    assert.equal(commandHasGitCommit("nohup a-b=1 git -C ../wt commit -m x"), false);
  });

  it("mesmo critério fora do `--`: wrapper local na frente do git é commit", () => {
    for (const c of ["nohup git -C ../wt commit -m x", "timeout 300 git -C ../wt commit -m x", "time git -C ../wt commit -m x"]) {
      assert.equal(commandHasGitCommit(c), true, c);
      assert.deepEqual(commitTargetDirs(c, base), wt, c);
    }
    // Remoto/contêiner e não-commit seguem fora.
    assert.equal(commandHasGitCommit("ssh host git commit -m x"), false);
    assert.equal(commandHasGitCommit("docker exec c git commit -m x"), false);
    assert.equal(commandHasGitCommit("timeout 300 git status"), false);
    assert.equal(commandHasGitCommit("nohup echo git commit"), false);
    // A duração do timeout é operando, não o comando.
    assert.equal(commandHasGitCommit("timeout git commit"), false);
  });

  it("hook: `-- nohup git -C <wt-alheio> commit` e `-- timeout 300 git …` negados", () => {
    const { tmp, mainRepo, wt: wtDir, toplevel } = setup();
    try {
      claimWorktree(toplevel, "sessao-dona", mainRepo, "develop/fix-14448");
      for (const c of [
        `npx tsx -- scripts/x.ts -- git -C "${wtDir}" commit -m x`,
        `npx tsx scripts/x.ts -- -- git -C "${wtDir}" commit -m x`,
        `doas -a x git -C "${wtDir}" commit -m x`,
        `sudo X=1 -c x git -C "${wtDir}" commit -m x`,
        `sudo a-b=1 git -C "${wtDir}" commit -m x`,
      ]) {
        assert.equal(denyReason(hook(c, mainRepo, "outra-sessao")), BLOCK_REASON_CLAIM, c);
        assert.equal(denyReason(hook(c, mainRepo, "sessao-dona")), undefined, c);
      }
      for (const wrap of ["nohup", "timeout 300"]) {
        const cmd = `npx tsx scripts/x.ts -- ${wrap} git -C "${wtDir}" commit -m x`;
        assert.equal(denyReason(hook(cmd, mainRepo, "outra-sessao")), BLOCK_REASON_CLAIM, wrap);
        assert.equal(denyReason(hook(cmd, mainRepo, "sessao-dona")), undefined, wrap);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
