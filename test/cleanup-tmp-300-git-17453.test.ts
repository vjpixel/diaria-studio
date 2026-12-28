/**
 * test/cleanup-tmp-300-git-17453.test.ts (#17453) — um `.git` não preserva mais
 * a pasta `s/{número}` inteira: fica só o repositório com trabalho que não
 * existe em outro lugar. Repos git reais, em diretório sintético.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, lutimesSync, mkdirSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { collectStaleFallback, listShortDirs, pathsExcept, planShortDirs, removeDirs, repoHasLocalWork } from "../scripts/cleanup-tmp-300.ts";
import { tempDir } from "./_helpers/temp-dir.ts";

const git = (cwd: string, ...args: string[]): void => {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe" });
};

function age(path: string): void {
  if (lstatSync(path).isDirectory()) for (const n of readdirSync(path)) age(join(path, n));
  const t = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
  lutimesSync(path, t, t);
}

/** Raiz com um "remoto" e uma pasta `s/1/scratchpad` vazia. */
function setup(): { root: string; pad: string; clone: (name: string) => string } {
  const root = realpathSync.native(tempDir("cleanup-17453-"));
  const remote = join(root, "remoto");
  mkdirSync(remote);
  git(remote, "init", "-q");
  writeFileSync(join(remote, "a"), "1");
  git(remote, "add", ".");
  git(remote, "commit", "-qm", "a");
  const pad = join(root, "s", "100000000001", "scratchpad");
  mkdirSync(pad, { recursive: true });
  const clone = (name: string): string => {
    git(pad, "clone", "-q", remote, name);
    return join(pad, name);
  };
  return { root, pad, clone };
}

describe("#17453 — limpeza de clones descartáveis", () => {
  it("clone limpo não segura a pasta", () => {
    const { root, pad, clone } = setup();
    clone("review");
    writeFileSync(join(pad, "nota.md"), "x");
    age(join(root, "s"));
    const plan = planShortDirs(listShortDirs(root), new Set(), []);
    assert.deepEqual(plan.remove.map((e) => e.path), [join(root, "s", "100000000001")]);
    assert.deepEqual(plan.git, []);
  });

  it("fica só o repositório com trabalho local; o resto da pasta sai", () => {
    const { root, pad, clone } = setup();
    const limpo = clone("limpo");
    const sujo = clone("sujo");
    writeFileSync(join(sujo, "novo.txt"), "trabalho");
    mkdirSync(join(pad, "venv"));
    writeFileSync(join(pad, "venv", "grande"), "x");
    age(join(root, "s"));
    const plan = planShortDirs(listShortDirs(root), new Set(), []);
    assert.deepEqual(plan.remove, []);
    assert.deepEqual(plan.git.map((e) => e.keep), [[sujo]]);
    removeDirs(pathsExcept(plan.git[0].path, plan.git[0].keep), () => {});
    assert.equal(existsSync(join(sujo, "novo.txt")), true);
    assert.equal(existsSync(join(sujo, ".git")), true);
    assert.equal(existsSync(limpo), false);
    assert.equal(existsSync(join(pad, "venv")), false);
  });

  it("a própria pasta s/{número} sendo o repositório com trabalho: nada sai", () => {
    const { root } = setup();
    const dir = join(root, "s", "100000000001");
    git(dir, "init", "-q");
    writeFileSync(join(dir, "a"), "x");
    age(join(root, "s"));
    const plan = planShortDirs(listShortDirs(root), new Set(), []);
    assert.deepEqual(plan.git.map((e) => e.keep), [[dir]]);
    assert.deepEqual(pathsExcept(dir, plan.git[0].keep), []);
  });

  it("commit sem push, stash, branch local e git ilegível contam como trabalho", () => {
    const { pad, clone } = setup();
    assert.equal(repoHasLocalWork(clone("limpo")), false);

    const commit = clone("commit");
    writeFileSync(join(commit, "a"), "2");
    git(commit, "commit", "-qam", "local");
    assert.equal(repoHasLocalWork(commit), true);

    const stash = clone("stash");
    writeFileSync(join(stash, "a"), "2");
    git(stash, "stash");
    assert.equal(repoHasLocalWork(stash), true);

    const branch = clone("branch");
    git(branch, "checkout", "-qb", "outra");
    git(branch, "commit", "-q", "--allow-empty", "-m", "b");
    git(branch, "checkout", "-q", "-");
    assert.equal(repoHasLocalWork(branch), true);

    const semRemoto = join(pad, "sem-remoto");
    mkdirSync(semRemoto);
    git(semRemoto, "init", "-q");
    git(semRemoto, "commit", "-q", "--allow-empty", "-m", "x");
    assert.equal(repoHasLocalWork(semRemoto), true);

    const quebrado = join(pad, "quebrado");
    mkdirSync(join(quebrado, ".git"), { recursive: true });
    assert.equal(repoHasLocalWork(quebrado), true);
  });

  it("`.git` inválido dentro de um repo limpo não é julgado pelo repo de fora", () => {
    const { clone } = setup();
    const fora = clone("fora");
    writeFileSync(join(fora, ".git", "info", "exclude"), "dist/\n");
    mkdirSync(join(fora, "dist", ".git"), { recursive: true });
    assert.equal(repoHasLocalWork(fora), false);
    assert.equal(repoHasLocalWork(join(fora, "dist")), true);
  });

  it("arquivo escondido do status e ignorado que não se refaz contam; node_modules não", () => {
    const { clone } = setup();
    const escondido = clone("escondido");
    git(escondido, "update-index", "--assume-unchanged", "a");
    writeFileSync(join(escondido, "a"), "único");
    assert.equal(repoHasLocalWork(escondido), true);

    const ignorado = clone("ignorado");
    writeFileSync(join(ignorado, ".git", "info", "exclude"), "node_modules/\ndata/\n");
    mkdirSync(join(ignorado, "node_modules"));
    writeFileSync(join(ignorado, "node_modules", "x"), "x");
    assert.equal(repoHasLocalWork(ignorado), false);
    mkdirSync(join(ignorado, "data"));
    writeFileSync(join(ignorado, "data", "relatorio.md"), "x");
    assert.equal(repoHasLocalWork(ignorado), true);
  });

  const unusual: Record<string, (pad: string, clone: (n: string) => string) => void> = {
    "worktree ligado": (_pad, clone) => git(clone("main"), "worktree", "add", "-q", "--detach", "../wt"),
    "bare": (pad, clone) => git(pad, "clone", "-q", "--bare", clone("a"), "b.git"),
    "--separate-git-dir": (pad, clone) => git(pad, "clone", "-q", `--separate-git-dir=${join(pad, "gd")}`, clone("a"), "w"),
    "--shared": (pad, clone) => git(pad, "clone", "-q", "--shared", clone("a"), "w"),
    "submódulo": (_pad, clone) => {
      const sup = clone("sup");
      git(sup, "-c", "protocol.file.allow=always", "submodule", "add", "-q", clone("sub"), "sub");
    },
  };
  for (const [name, build] of Object.entries(unusual)) {
    it(`${name}: a pasta fica inteira, mesmo limpa`, () => {
      const { root, pad, clone } = setup();
      build(pad, clone);
      age(join(root, "s"));
      const dir = join(root, "s", "100000000001");
      const plan = planShortDirs(listShortDirs(root), new Set(), [], Date.now(), () => false);
      assert.deepEqual(plan.remove, []);
      assert.deepEqual(plan.git.map((e) => e.keep), [[dir]]);
      assert.deepEqual(pathsExcept(dir, plan.git[0].keep), []);
    });
  }

  it("--shared entre pastas: quem empresta os objetos também fica", () => {
    const { root, clone } = setup();
    const lender = clone("ref");
    const other = join(root, "s", "100000000002");
    mkdirSync(other);
    git(other, "clone", "-q", "--shared", lender, "w");
    age(join(root, "s"));
    const plan = planShortDirs(listShortDirs(root), new Set(), []);
    assert.deepEqual(plan.remove, []);
    assert.deepEqual(plan.git.map((e) => e.keep).sort(), [[join(root, "s", "100000000001")], [other]]);
  });

  it("reserva de TMPDIR: só sai o que está parado", () => {
    const dir = tempDir("cleanup-17453-reserva-");
    writeFileSync(join(dir, "velho.log"), "x");
    age(dir);
    writeFileSync(join(dir, "novo.log"), "x");
    assert.deepEqual(collectStaleFallback(dir, Date.now(), []), [join(dir, "velho.log")]);
    assert.deepEqual(collectStaleFallback(dir, Date.now(), [join(dir, "velho.log")]), []);
    assert.deepEqual(collectStaleFallback(dir, Date.now(), null), []);
    assert.deepEqual(collectStaleFallback(join(dir, "nao-existe"), Date.now(), []), []);
  });

  it("conferir não regrava o índice (a pasta não rejuvenesce)", () => {
    const { root, clone } = setup();
    const repo = clone("limpo");
    age(join(root, "s"));
    const before = statSync(join(repo, ".git", "index")).mtimeMs;
    assert.equal(repoHasLocalWork(repo), false);
    assert.equal(statSync(join(repo, ".git", "index")).mtimeMs, before);
  });
});
