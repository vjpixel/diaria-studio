/**
 * Raiz do checkout PRINCIPAL para scripts de estado de rodada (#15121).
 *
 * `data/` (run-log, `data/{overnight,develop}/{rodada}/plan.json`) só existe
 * no checkout principal: um worktree de agente (`.claude/worktrees/agent-*`)
 * não traz a junction. Com o cwd do coordenador preso num worktree (um `cd`
 * que persistiu entre chamadas Bash, rodada 261208b), os scripts que
 * resolviam `data/` contra `process.cwd()` criavam um `data/` solto dentro do
 * worktree e gravavam ali sem erro, e a limpeza do worktree apagaria o que
 * foi gravado.
 *
 * `git rev-parse --git-common-dir` aponta para o `.git` REAL, o mesmo de
 * qualquer worktree vinculado do repositório (mesmo mecanismo de
 * `resolveRepoRoot` em `scripts/lib/sessions/cli-support.ts`, #6372, e de
 * `resolveReportPathAgainstMainCheckout` em `scripts/run-merge-train.ts`,
 * #12458): o pai desse `.git` é a raiz do checkout principal.
 *
 * Diferente do `resolveRepoRoot` do session-registry, aqui o fallback é o
 * próprio cwd, sem recusa: estes scripts rodam também fora de qualquer repo
 * (testes num diretório temporário com `platform.config.json` próprio), e o
 * comportamento anterior nesse caso fica como estava. Só o caso do worktree
 * muda.
 */
import { spawnSync } from "node:child_process";
import { basename, dirname, isAbsolute, resolve } from "node:path";

/** `git rev-parse --path-format=absolute --git-common-dir` no `cwd`; `null` se falhar. */
export function readGitCommonDir(cwd: string): string | null {
  try {
    const r = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      cwd,
      encoding: "utf8",
      timeout: 10_000,
      windowsHide: true,
    });
    const out = typeof r.stdout === "string" ? r.stdout.trim() : "";
    return r.status === 0 && out ? out : null;
  } catch {
    return null;
  }
}

/**
 * Raiz do checkout principal vista de `cwd`. `.git` comum no formato
 * `<raiz>/.git` → `<raiz>` (igual ao cwd quando ele já é o checkout
 * principal); git indisponível, fora de repo ou `.git` fora desse formato
 * (repo bare, `GIT_DIR` custom) → o próprio `cwd`, como antes do #15121.
 */
export function resolveMainCheckoutRoot(
  cwd: string = process.cwd(),
  gitCommonDir: (cwd: string) => string | null = readGitCommonDir,
): string {
  const common = gitCommonDir(cwd);
  if (common && basename(common) === ".git") return dirname(resolve(common));
  if (common === null) {
    // #17878: de dentro de um worktree, o cwd aponta para o `data/` errado.
    process.stderr.write(
      `main-checkout-root: ATENÇÃO — git rev-parse falhou em "${resolve(cwd)}"; usando o próprio diretório ` +
        "como raiz do checkout principal.\n",
    );
  }
  return resolve(cwd);
}

/** Caminho relativo resolvido contra a raiz do checkout principal; absoluto fica como veio. */
export function resolveAgainstMainCheckout(
  raw: string,
  cwd: string = process.cwd(),
  gitCommonDir: (cwd: string) => string | null = readGitCommonDir,
): string {
  if (isAbsolute(raw)) return resolve(raw);
  return resolve(resolveMainCheckoutRoot(cwd, gitCommonDir), raw);
}
