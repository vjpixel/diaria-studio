/**
 * #14907 — resíduos do tokenizador do guard de commit alheio
 * (`.claude/hooks/block-worktree-alien-commit.mjs`), achados no review da
 * PR #14906 (#14903). Os dois escondiam um `git commit` que o bash executa:
 *
 * 1. `$(( … ))` com `$( … )` dentro, em `${ … }`: `skipDoubleQuoted` e
 *    `skipParamExpansion` não reportavam o corpo da aritmética ao `onSubst`
 *    (`echo ${x:-"$(( $(git -C ../wt commit -m a) ))"}`). No nível de cima
 *    (`echo $(( $(git …) ))`) o guard já pegava.
 * 2. `${ … "…" }` aninhado entre aspas duplas: `skipDoubleQuoted` não
 *    acompanhava o `${`, o `"` de dentro fechava a string cedo e o `'`
 *    literal virava abertura de aspa simples
 *    (`echo ${x:-"${y:-"'"}$(git -C ../wt commit -m a)'"}`).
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

const base = resolve(tmpdir(), "base-14907");
const wt = [resolve(base, "../wt")];
const C = "git -C ../wt commit -m a";
const B = "`" + C + "`";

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

/** Menor tempo de `commandHasGitCommit(c)` em 7 rodadas, em ms (o mínimo
 * descarta pausa de GC, que numa base de ~2 ms vira razão falsa). */
function minMs(c: string): number {
  let best = Infinity;
  for (let k = 0; k < 7; k++) {
    // Texto diferente a cada rodada: o memo de uma entrada do hook (#14913)
    // não pode responder pela 2ª rodada.
    const fresh = c + " ".repeat(k + 1);
    const t0 = performance.now();
    commandHasGitCommit(fresh);
    best = Math.min(best, performance.now() - t0);
  }
  return best;
}

describe("#14907 (1): `$(( … ))` com `$( … )` dentro, em `${ … }`", () => {
  it("formas da issue: entre aspas e sem aspas", () => {
    assertCommitAt(`echo \${x:-"$(( $(${C}) ))"}`, wt);
    assertCommitAt(`echo \${x:-$(( $(${C}) ))}`, wt);
  });

  it("variantes com crase dentro da aritmética", () => {
    assertCommitAt(`echo \${x:-"$(( ${B} ))"}`, wt);
    assertCommitAt(`echo \${x:-$(( ${B} ))}`, wt);
  });

  it("variantes dentro de `\"…\"` e de `$( … )`", () => {
    assertCommitAt(`echo "\${x:-$(( $(${C}) ))}"`, wt);
    assertCommitAt(`echo "\${x:-"$(( $(${C}) ))"}"`, wt);
    assertCommitAt(`y=$(echo \${x:-"$(( $(${C}) ))"})`, wt);
    assertCommitAt(`echo \${x:-"a $(( 1 + $(${C}) )) b"}`, wt);
  });

  it("controles: aritmética sem substituição não vira commit", () => {
    for (const c of [
      `echo \${x:-"$(( 1+2 ))"}`,
      `echo \${x:-$(( 1+2 ))}`,
      `echo \${x:-"$((1<<2))"}`,
      `echo "\${x:-$((1<<2))}"`,
      `echo \${x:-"$(( commit ))"}`,
      `echo \${x:-'$(( $(${C}) ))'}`,
    ]) {
      assert.equal(commandHasGitCommit(c), false, JSON.stringify(c));
    }
  });

  it("o nível de cima segue igual", () => {
    assertCommitAt(`echo $(( $(${C}) ))`, wt);
    assertCommitAt(`echo \${x:-$((1<<2))}; ${C}`, wt);
  });
});

describe("#14907 (2): `${ … \"…\" }` aninhado entre aspas duplas", () => {
  it("formas da issue: `$( … )` e crase", () => {
    assertCommitAt(`echo \${x:-"\${y:-"'"}$(${C})'"}`, wt);
    assertCommitAt(`echo \${x:-"\${y:-"'"}${B}'"}`, wt);
  });

  it("variantes: string de cima, `\"${…}\"` e `$( … )` de fora", () => {
    assertCommitAt(`echo "\${y:-"'"}$(${C})'"`, wt);
    assertCommitAt(`echo "\${y:-"'"}${B}'"`, wt);
    assertCommitAt(`echo "\${x:-"\${y:-"'"}$(${C})'"}"`, wt);
    assertCommitAt(`echo "$(echo \${x:-"\${y:-"'"}$(${C})'"})"`, wt);
    // `$( … )` dentro do `${` de dentro.
    assertCommitAt(`echo \${x:-"\${y:-"$(${C})"}"}`, wt);
    assertCommitAt(`echo "\${y:-"\${z:-"'"}"}$(${C})'"`, wt);
  });

  it("controles: `\\$(` e crase escapada não expandem, texto sem substituição", () => {
    for (const c of [
      `echo \${x:-"\${y:-"\\$(${C})"}"}`,
      `echo "\${y:-"'"}\\\`${C}\\\`'"`,
      `echo \${x:-"\${y:-"'"}\\$(${C})'"}`,
      `echo \${x:-"\${y:-"'"}git commit'"}`,
      `echo "\${y:-"'"}git commit'"`,
    ]) {
      assert.equal(commandHasGitCommit(c), false, JSON.stringify(c));
    }
  });

  it("controles: o diretório do commit de cima segue resolvido", () => {
    assertCommitAt('git commit -m "${x:-"$(date)"}"', [base]);
    assertCommitAt(`git commit -m "\${x:-"\${y:-"'"}"}"`, [base]);
    assertCommitAt(`echo "\${y:-"'"}"; ${C}`, wt);
  });

  it("o que as PRs anteriores cobrem segue igual", () => {
    // F1 da PR #14883: em `"${…}"` a substituição de dentro do `'…'` roda.
    assertCommitAt(`echo "\${x:-'$(${C})'}"`, wt);
    assertCommitAt(`echo "\${x:-'${B}'}"`, wt);
    // bash: o `'` de `don't` delimita e não fecha, erro de sintaxe e nada
    // roda (#14908 F2); o guard detecta assim mesmo (lado conservador).
    assertCommitAt(`echo "\${MSG:-don't}" ; ${C}`, wt);
    // #14870: `)` dentro de `${…}` é texto.
    assertCommitAt(`echo \${y#)}; ${C}`, wt);
    assertCommitAt(`echo "\${y#)}"; ${C}`, wt);
    // #14903.
    assertCommitAt(`echo \${x:-"$(${C})"}`, wt);
    assertCommitAt(`echo \${x:-"\`${C}\`"}`, wt);
  });
});

// Review pré-merge da PR #14908. Cada caso foi conferido no bash 5.3 real
// com um `git` falso no PATH: o commit roda em todos os positivos.
describe("#14908 F1: `${` sem `}` dentro de `\"…\"` não propaga -1", () => {
  // O `'` lido como literal deixava a crase de `'`'` sem par, o
  // `skipParamExpansion` devolvia -1 e o -1 subia pelo `skipDoubleQuoted`
  // até quem chamou sem callback (`scanCommandSubst`, `shellBodyText`).
  it("as 3 formas do review: `$( … )` de fora, heredoc de shell e `\"$( … )\"`", () => {
    assertCommitAt(`out="$(printf '%s' "\${msg//'\`'/}"; ${C})"`, wt);
    assertCommitAt(`bash <<'E'\necho "\${msg//'\`'/}"\n${C}\nE`, wt);
    assertCommitAt(`echo "$(echo "\${y/'\`'}"; ${C})"`, wt);
  });

  it("`${` que não fecha volta a ser texto, sem esconder o commit", () => {
    // bash: erro de sintaxe, nada roda; o guard detecta a mais (aceito).
    assertCommitAt(`echo "a \${b"; ${C}`, wt);
    assertCommitAt(`echo "$(echo "a \${b"; ${C})"`, wt);
  });
});

describe("#14908 F2: `'…'` de `\"${ … }\"` delimita como aspa", () => {
  it("formas do review: `\"` e `}` dentro do `'…'` não fecham nada", () => {
    assertCommitAt(`echo "\${x//'"'/}"; ${C}`, wt);
    assertCommitAt(`echo "\${x:-'a"b'}"; ${C}; echo '"'`, wt);
    assertCommitAt(`echo "\${x:-'}'}"; ${C}`, wt);
    // `)` dentro do `'…'` não fecha a `$( … )` de fora.
    assertCommitAt(`echo "$(echo "\${x:-'a)'}"; ${C})"`, wt);
    assertCommitAt(`echo "\${x:-'a)'}$(${C})"`, wt);
  });

  it("o `$( … )` e a crase de dentro do `'…'` seguem reportados", () => {
    assertCommitAt(`x=; echo "\${x:-'$(${C})'}"`, wt);
    assertCommitAt(`x=; echo "\${x:-'${B}'}"`, wt);
    // `)` entre aspas dentro da substituição de dentro do `'…'`.
    assertCommitAt(`x=; echo "\${x:-'$(echo ")" && ${C})'}"`, wt);
    // bash não roda o de `${x#'…'}` (padrão); o guard detecta a mais.
    assertCommitAt(`x=; echo "\${x#'$(${C})'}"`, wt);
  });

  it("controles: texto sem substituição dentro do `'…'` não vira commit", () => {
    for (const c of [
      `echo "\${x:-'git commit'}"`,
      `echo "\${x:-'\\$(${C})'}"`,
      `echo "\${x//'"'/}"`,
      `echo "\${msg//'\`'/}"`,
    ]) {
      assert.equal(commandHasGitCommit(c), false, JSON.stringify(c));
    }
    assertCommitAt('git commit -m "${x:-\'a"b\'}"', [base]);
  });
});

describe("#14907: custo", () => {
  it("cresce linear (N=1000 vs N=4000, razão < 8)", () => {
    const shapes: ((n: number) => string)[] = [
      (n) => "echo " + '${x:-"$(( $(a) ))"}'.repeat(n) + `; ${C}`,
      (n) => "echo " + `"\${y:-"'"}"`.repeat(n) + `; ${C}`,
      (n) => "echo " + '${x:-"${y:-"'.repeat(n) + `; ${C}`,
      (n) => "echo " + '"${x:-"'.repeat(n) + `; ${C}`,
      (n) => "echo " + '${x:-$(('.repeat(n) + `; ${C}`,
      // 2º review da #14908: `$(` não fechados dentro do `'…'` de
      // `"${ … }"` (`reportSubstsInSpan` sem `memo` era quadrático).
      (n) => "echo \"${x:-'" + '$("${x:-"'.repeat(n) + `'}"; ${C}`,
      // Fora daqui: `${x:-"$((` (e `${x:-"$(`) sem fechar já crescia acima de
      // linear no master, pelo `skipSubst` refeito a cada `$(` além do teto
      // de profundidade; não é deste fix.
    ];
    for (const shape of shapes) {
      // Aquecimento (JIT).
      minMs(shape(1000));
      // #15499: carga do runner infla uma medição isolada. Crescimento
      // quadrático dá razão ~16 em TODA tentativa; ruído passa em alguma.
      let best = Infinity;
      let msg = "";
      for (let attempt = 0; attempt < 4 && best >= 8; attempt++) {
        const small = minMs(shape(1000));
        const big = minMs(shape(4000));
        const ratio = big / Math.max(small, 0.5);
        if (ratio < best) {
          best = ratio;
          msg = `${shape(1).slice(0, 40)}: ${small.toFixed(1)} ms -> ${big.toFixed(1)} ms (x${ratio.toFixed(1)})`;
        }
      }
      assert.ok(best < 8, msg);
    }
  });

  it("aninhamento profundo não estoura a pilha", () => {
    for (const c of [
      "echo " + '"${x:-"'.repeat(5000) + '"}'.repeat(5000) + `; ${C}`,
      "echo " + '${x:-"${y:-"'.repeat(5000) + `; ${C}`,
    ]) {
      assert.doesNotThrow(() => commandHasGitCommit(c), JSON.stringify(c.slice(0, 40)));
    }
  });
});

describe("#14907: hook", () => {
  it("as formas da issue com commit no worktree alheio são negadas", () => {
    const tmp = mkdtempSync(join(tmpdir(), "alien-commit-14907-"));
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
      git(["branch", "develop/fix-14907"], mainRepo);
      git(["worktree", "add", "-q", wtDir, "develop/fix-14907"], mainRepo);
      const toplevel = resolve(git(["rev-parse", "--show-toplevel"], wtDir));
      claimWorktree(toplevel, "sessao-dona", mainRepo, "develop/fix-14907");
      // Barras normais: o caminho entra cru no comando, e no Windows `\` sem aspas é
      // escape do bash (`C:\Users\…` vira `C:Users…`), tanto no tokenizador do hook quanto
      // num bash real; o `-C` apontaria para um diretório inexistente (#15434).
      const cmd = `git -C ${wtDir.replace(/\\/g, "/")} commit -m x`;
      const cases = [
        `echo \${x:-"$(( $(${cmd}) ))"}`,
        `echo \${x:-$(( $(${cmd}) ))}`,
        `echo \${x:-"\${y:-"'"}$(${cmd})'"}`,
        `echo \${x:-"\${y:-"'"}\`${cmd}\`'"}`,
        // #14908 F1 e F2.
        `bash <<'E'\necho "\${msg//'\`'/}"\n${cmd}\nE`,
        `echo "\${x//'"'/}"; ${cmd}`,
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
